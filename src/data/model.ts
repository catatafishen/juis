import {batch, computed, isTracking, misuse, readUntracked, type Signal, signal, untracked} from "../core/signals.ts";
import {
    type ListChanges, type ListRequest, type ModelField, type ModelInfo, needsOperation, NotFoundError, type Row, server,
} from "./adapter.ts";
import type {ListExtras, SaveExtras} from "./extras.ts";
import {loadFailed} from "./failures.ts";
import {type Filter, infoOf} from "./filter.ts";
import {Followed} from "./followed.ts";
import type {Json, JsonObject} from "./json.ts";
import {doneAgain, doneTo} from "./lists.ts";
import type {KeepingUp} from "./query.ts";

/**
 * What tells the entities of a model apart: the number of a row, or a text where the server has a key instead, as a
 * currency has its code.
 */
export type EntityId = number | string;
/** The type of the id of an entity of the type `T`. */
export type IdOf<T> = T extends { readonly id: infer Id extends EntityId } ? Id : number;

export type FieldKind = "string" | "number" | "boolean" | "date" | "timestamp" | "json";
/** What a field of a kind holds. */
export type ValueOfKind<Kind extends FieldKind> = {
    string: string; number: number; boolean: boolean; date: Date; timestamp: Date; json: unknown;
}[Kind];
/**
 * A plain value, or a relation to another model. An owned relation is saved together with its owner. A merged JSON
 * field holds an object that the server keeps key by key, at any depth: a save sends the keys that were changed, as a
 * JSON Merge Patch (RFC 7396), and the server leaves the others as they are. A key that was taken away is sent as null,
 * so null under a key says the same as no such key. A list under a key is sent and replaced as a whole.
 */
export type FieldSpec = FieldKind | { to: string; many?: true; owned?: true } | { json: "merged" };

/** The declaration of a field that is not set here at any time, by {@link readOnly} or {@link setOnCreate}. */
export interface LimitedSpec<Spec extends FieldSpec = FieldSpec> {
    readonly limit: "readOnly" | "setOnCreate";
    readonly of: Spec;
}

function limited<Spec extends FieldSpec>(limit: LimitedSpec["limit"], of: Spec): LimitedSpec<Spec> {
    if (typeof of === "object" && "owned" in of && of.owned) {
        throw new Error(`${limit}(...) is not for what an entity owns, as ${of.to}: it is saved with the entity. Declare the `
            + "fields of what is owned so, or do not declare it as owned");
    }
    return {limit, of};
}

/**
 * Declares a field of a {@link Model} that only the server sets, as the balance of an account: `balance:
 * readOnly("number")`. It is `readonly` in the interface, so setting it does not compile, and it is an error where the
 * compiler does not see it. When nothing of an entity is set here, it belongs to a {@link ReadOnlyModel}.
 */
export const readOnly = <const Spec extends FieldSpec>(spec: Spec): LimitedSpec<Spec> => limited("readOnly", spec);
/**
 * Declares a field of a {@link Model} that is given to `create` and is the same from then on, as what was ordered. It is
 * `readonly` in the interface.
 */
export const setOnCreate = <const Spec extends FieldSpec>(spec: Spec): LimitedSpec<Spec> => limited("setOnCreate", spec);

/** How a field gets at its value, when an entity does not hold it under the name of the field. */
interface Access {
    get(entity: unknown): unknown;

    set?(entity: unknown, value: unknown): void;

    /** What the server has for the value. Left out where the value is worked out from other values. */
    saved?(entity: unknown): unknown;

    /** The JSON field that the value is inside of. */
    readonly within?: Field;
}

/** How many saves the server has answered, which is the time that questions and saves are told apart by. */
let savesAnswered = 0;
/** While an answer to a question is taken in: how many saves had been answered when it was asked. */
let answerAskedAt: number | undefined;

/**
 * Takes in the answer to a question that was asked when `askedAt` saves were answered. An entity that was saved
 * after that keeps what the save answered: the answer may have been read before the save, and would undo it here.
 */
function takingIn<T>(askedAt: number, body: () => T): T {
    const outer = answerAskedAt;
    answerAskedAt = askedAt;
    try {
        return body();
    } finally {
        answerAskedAt = outer;
    }
}

/** The fields that are read while {@link readsUnsaved} looks at what something is worked out from. */
let fieldsRead: [EntityObject, Field][] | undefined;

/**
 * Whether the body reads a value that is not saved yet, of any entity: whether what it works out may be another
 * thing once everything is saved. In an effect, the effect runs again when one of those values changes.
 */
export function readsUnsaved(body: () => unknown): boolean {
    const outer = fieldsRead;
    const read: [EntityObject, Field][] = fieldsRead = [];
    try {
        body();
    } finally {
        fieldsRead = outer;
    }
    // What is worked out inside something that is worked out counts for both
    outer?.push(...read);
    return read.some(([entity, field]) => entity.$isChanged(field));
}

/** The day that it is for the user, without a time: `2026-12-31`. */
export function dayOf(date: Date): string {
    const pad = (part: number, length = 2) => String(part).padStart(length, "0");
    return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * A field of a model. It is the way to a value when the field is not known by name where the code is written:
 * `field.get(entity)` and `field.set(entity, value)`. Where it is, the entity has the value as a property.
 */
export class Field<Owner = unknown, Value = unknown> {
    declare readonly types: { owner: Owner; value: Value };
    /** The model whose entities have the field. */
    readonly model: Model;
    /** What the server calls the field, in a filter and in an order. A dotted path for one of {@link Model.fieldAt}. */
    readonly name: string;
    readonly spec: FieldSpec;
    /** Whether only the server sets it, or it is only set of a new entity. Undefined for one that is set at any time. */
    readonly limit: LimitedSpec["limit"] | undefined;
    readonly kind: FieldKind | "relation";
    /** What kind one value is, of a field at a path through many, which has a list of those. It is the kind of any other. */
    kindOfOne: FieldKind | "relation";
    readonly many: boolean;
    readonly owned: boolean;
    /**
     * Of a field at a path through references: the field at the end of the path and, for an entity, the one that has
     * that field. Such a field is shown as the one at the end is. `steps` are the reference that the path starts
     * with and the field that the rest of the path is, of what is referred to.
     */
    through?: { field: Field; holder: (entity: unknown) => unknown; steps: readonly [Field, Field] };
    /**
     * Of a field at a path: the names from the entity down to the value, which is how a save is told what to send.
     * They are the fields of the entities on the way and, last, the keys inside a merged JSON field.
     */
    readonly names: readonly string[];
    readonly access: Access | undefined;
    readonly #filled: Field<Owner>[] = [];

    constructor(model: Model, name: string, declared: FieldSpec | LimitedSpec, access?: Access, names: readonly string[] = [name]) {
        const isLimited = typeof declared === "object" && "limit" in declared;
        const spec = isLimited ? declared.of : declared;
        this.limit = isLimited ? declared.limit : undefined;
        this.model = model;
        this.name = name;
        this.spec = spec;
        const relation = typeof spec === "object" && "to" in spec ? spec : undefined;
        const plain = typeof spec === "string" ? spec : "json";
        this.kind = relation ? "relation" : plain;
        this.kindOfOne = this.kind;
        this.many = relation?.many === true;
        this.owned = relation?.owned === true;
        this.access = access;
        this.names = names;
    }

    get isRelation(): boolean {
        return this.kind === "relation";
    }

    /** Whether a save sends the changed keys of the field only. See {@link FieldSpec}. */
    get isMerged(): boolean {
        return typeof this.spec === "object" && "json" in this.spec;
    }

    /**
     * Whether the field can be set. One that is worked out from the entity cannot, and neither can one at a path
     * through a reference to an entity that this one does not own: that entity is saved on its own, not with this one.
     * One that is {@link setOnCreate} can, though not in every entity: see {@link isWritableIn}.
     */
    get isWritable(): boolean {
        return !this.model.isReadOnly && this.limit !== "readOnly" && (!this.access || !!this.access.set);
    }

    /** Whether the field can be set in the entity as it is now, which for one that is {@link setOnCreate} is while it is new. */
    isWritableIn(entity: Owner): boolean {
        if (!this.isWritable) {
            return false;
        }
        if (this.through) {
            const holder = this.through.holder(entity);
            return !holder || this.through.field.isWritableIn(holder);
        }
        const own = this.access ? this.model.fieldList.find(field => field.name === this.names[0]) : this;
        return own?.limit !== "setOnCreate" || (entity as EntityObject).isNew;
    }

    get target(): Model {
        return Model.named((this.spec as { to: string }).to);
    }

    /**
     * What a save of the field is of, as the names from the entity down: the field, and what it {@link fills} in
     * the entity that has it, which for a field at a path is the one at the end of the path.
     */
    get sentNames(): readonly (readonly string[])[] {
        const end = this.through?.field ?? this;
        const path = this.names.slice(0, this.names.length - end.names.length);
        return [this.names, ...end.#filled.map(field => [...path, ...field.names])];
    }

    /**
     * Whether the value is worked out from other values and so has no saved value of its own: a derived field, and
     * a path that has the value of each of many.
     */
    get isWorkedOut(): boolean {
        return this.through ? this.through.field.isWorkedOut : !!this.access && !this.access.saved;
    }

    /** The value of the field in the entity. Reading it in an effect runs the effect again when the entity changes. */
    get(entity: Owner): Value {
        return (this.access ? this.access.get(entity) : (entity as EntityObject).$read(this)) as Value;
    }

    set(entity: Owner, value: Value): void {
        if (!this.access) {
            (entity as EntityObject).$write(this, value);
        } else if (this.access.set) {
            this.access.set(entity, value);
        } else {
            throw new Error(`${this.model.name}.${this.name} cannot be set: it is worked out from the entity, it is inside a `
                + "field that only the server sets, or it is of an entity that this one refers to and does not own");
        }
    }

    /**
     * Says that setting this field fills in the others too, as choosing whom a bill is to fills in the address: a
     * form of this field need not have them. A save of this field is then of them as well, and they are reverted
     * with it, so that what was filled in is never left behind unsaved.
     */
    fills(...fields: Field<Owner>[]): this {
        this.#filled.push(...fields.filter(field => field !== this));
        return this;
    }

    /**
     * Drops what is not saved of the field in the entity, a chosen file too, and of the children in an owned field.
     * What the field {@link fills} is dropped with it.
     */
    revert(entity: Owner): void {
        batch(() => [this, ...this.#filled].forEach(field => field.#drop(entity)));
    }

    /**
     * The value that the server has for the field of the entity, whatever is changed here: the empty value for a new
     * entity. A field at a path through references answers for the entity at the end of the path as it is referred
     * to now, and what is referred to is the same object as ever. Reading it in an effect runs the effect again when
     * the entity is saved. A field that {@link isWorkedOut} has no saved value, and asking for it is an error.
     */
    savedValue(entity: Owner): Value {
        if (!this.access) {
            return (entity as EntityObject).$savedValue(this) as Value;
        }
        if (this.through) {
            const holder = this.through.holder(entity);
            return (holder ? this.through.field.savedValue(holder) : undefined) as Value;
        }
        if (!this.access.saved) {
            throw new Error(`${this.model.name}.${this.name} has no saved value: it is worked out from other values`);
        }
        return this.access.saved(entity) as Value;
    }

    /**
     * Whether the entity has a value for the field that is not saved yet. Reading it in an effect runs the effect
     * again when that changes. A field at a path through references answers for the entity at the end of the path,
     * and one inside a JSON field is compared with its saved value. A value that is worked out is unsaved when
     * something that it was worked out from is. A new entity has nothing saved, so every value of it is unsaved.
     */
    isDirty(entity: Owner): boolean {
        if (!this.access) {
            return (entity as EntityObject).$isChanged(this);
        }
        if (this.through) {
            const holder = this.through.holder(entity);
            return !!holder && this.through.field.isDirty(holder);
        }
        const live = entity as EntityObject;
        live.$track(this);
        if (this.name in live.$files) {
            return true;
        }
        if (!this.access.saved) {
            return readsUnsaved(() => this.get(entity));
        }
        const {within} = this.access;
        if (within && !live.isNew && !live.$isChanged(within)) {
            return false;
        }
        const value = this.get(entity);
        if (live.isNew || (within && !live.$isKnown(within))) {
            return value !== null && value !== undefined && !(Array.isArray(value) && value.length === 0);
        }
        return !sameValue(value, this.savedValue(entity), this.kind === "json");
    }

    /** `isWhole` says that what is owned is here with all of its fields, and not only with those that are in it. */
    fromJson(json: Json, isWhole = false): unknown {
        if (json === null || json === undefined) {
            return this.many ? [] : null;
        }
        if (this.isRelation) {
            const taken = (item: Json) => this.target.$take(item, isWhole && this.owned);
            return this.many ? (json as Json[]).map(taken) : taken(json);
        }
        if (this.kind === "date") {
            // A day has no time zone: read as UTC it would be the day before for a user west of Greenwich
            const [year, month, day] = (json as string).slice(0, 10).split("-").map(Number);
            const date = new Date(year!, month! - 1, day);
            if (year! < 100) {
                // Which is taken for one of the last century otherwise
                date.setFullYear(year!, month! - 1, day);
            }
            return date;
        }
        return this.kind === "timestamp" ? new Date(json as string) : json;
    }

    toJson(value: unknown): Json {
        if (value === null || value === undefined) {
            return null;
        }
        if (this.isRelation) {
            const idOf = (entity: EntityObject): EntityId => {
                if (entity.isNew) {
                    throw new Error(`${this.model.name}.${this.name} refers to ${entity.$model.name} ${entity.id}, which is new, so the `
                        + "server does not know it yet. Save it first");
                }
                return entity.id;
            };
            return this.many ? (value as EntityObject[]).map(idOf) : idOf(value as EntityObject);
        }
        if (this.kind === "date") {
            return dayOf(value as Date);
        }
        return this.kind === "timestamp" ? (value as Date).toISOString() : value as Json;
    }

    #drop(entity: Owner): void {
        const live = entity as EntityObject;
        if (!this.access) {
            live.$revert(this);
        } else if (this.through) {
            const holder = this.isWritable && this.through.holder(entity);
            if (holder) {
                this.through.field.revert(holder);
            }
        } else if (this.access.set && this.access.saved) {
            const {within} = this.access;
            batch(() => {
                live.$dropFile(this.name);
                if (!this.isDirty(entity)) {
                    return;
                }
                if (!within || live.isNew || live.$isKnown(within)) {
                    this.set(entity, this.savedValue(entity));
                } else if (within.isMerged) {
                    live.$putBack(within, this.names.slice(1), {isSet: false, value: undefined});
                } else {
                    live.$revert(within);
                }
            });
        }
    }
}

/**
 * A reference to an entity that may not have been loaded: the server sends an entity in full once and its id
 * afterwards. Every entity is its own reference, so nothing is wrapped.
 */
export interface Ref<T> {
    readonly id: IdOf<T>;
    /** Whether the entity is here, with all of its fields or with those that a list had. Asking does not fetch it. */
    readonly isLoaded: boolean;
    /**
     * The entity, or undefined until it is loaded: for an effect, a cell or another function that is read again,
     * which this has the entity fetched for and which runs again when it arrives. Anywhere else nothing would run
     * again, so reading it there while the entity is not loaded is an error: see {@link loadIfNeeded} and
     * {@link loadAndRead}.
     */
    readonly loaded: T | undefined;

    /** The entity once all of its fields are here. It is fetched only when they are not: see {@link reload}. */
    loadIfNeeded(): Promise<T>;

    /** Fetches the entity again, for what the server has changed about it. Changes that are not saved stay. */
    reload(): Promise<T>;
}

/**
 * An entity that is only read here: what the server works out, or what is changed by other means than saving it. It
 * belongs to a {@link ReadOnlyModel}, and every field of it is `readonly`. Its id is a number unless it says otherwise:
 * `interface ExchangeRate extends ReadOnlyEntity<string>`.
 */
export interface ReadOnlyEntity<Id extends EntityId = number> {
    readonly id: Id;
    readonly isLoaded: boolean;
    readonly loaded: this | undefined;
    /** Whether the server has it no longer: it was deleted here, or was not there when it was asked for. It keeps its values. */
    readonly isDeleted: boolean;

    loadIfNeeded(): Promise<this>;

    reload(): Promise<this>;
}

/**
 * An entity that can be created, changed and deleted here. Its id is a number unless it says otherwise:
 * `interface Currency extends Entity<string>`. One of its own, a negative number where ids are numbers, until the
 * entity is saved for the first time.
 */
export interface Entity<Id extends EntityId = number> extends ReadOnlyEntity<Id> {
    readonly isNew: boolean;
    readonly isDirty: boolean;

    save(options?: SaveOptions<this>): Promise<this>;

    /**
     * Makes a change and saves it, or takes it back: for what the user decides at once, with a button, a switch or by
     * dragging, `ticket.saveChange(it => it.status = done)`. What a form gathers is saved with {@link save}, which keeps
     * it when the server refuses, so that nobody has to type it again.
     *
     * The function sets fields of this entity and of what it owns, and changes its lists. It cannot be `async`. Exactly
     * what it sets is sent, whatever else is not saved, but of a list all that was done to it. It shows at once. When the
     * save fails, that alone is as it was before, unless it has been set again since, the entity is fetched again, as the
     * server may have saved it when no answer came, and the error is thrown.
     */
    saveChange(make: (entity: this) => void, options?: Omit<SaveOptions<this>, "only">): Promise<this>;

    /**
     * Chooses a file for a field that the server keeps a file in, and has the address of: it is sent after the
     * fields with the next save, and the field then has the address of the new file. Null drops the chosen file.
     */
    chooseFile(field: Field<this, string | null>, file: File | null): void;

    /** The file that {@link chooseFile} chose for the field and that is not saved yet. */
    chosenFile(field: Field<this, string | null>): File | undefined;

    delete(): Promise<void>;

    /** Drops the changes that have not been saved, chosen files too. */
    revert(): void;
}

/** An entity of any model, whatever its ids are: the bound of what shows any entity, `<T extends AnyEntity>`. */
export type AnyEntity = ReadOnlyEntity<EntityId>;

/**
 * A field together with something about one use of it, as how a screen shows it. It is not the field: there is one
 * object for a field, which is what fields are compared by, and this refers to it.
 */
export interface FieldWrapper<T = unknown> {
    readonly field: Field<T>;
}

export interface SaveOptions<T = unknown> extends SaveExtras {
    /**
     * The fields that the save is of, as those of a form: what else is changed in the entity is not sent and stays a
     * change. A field at a path through what the entity owns (`price.amount`) sends that field of the child, an
     * owned field (`billItems`) every change of its children, and a key of a merged JSON field
     * (`extraFields.color`) that key. Left out, every change is sent, as it is of a new entity whatever this says.
     * A form hands over its fields as it shows them, see {@link FieldWrapper}.
     */
    only?: readonly (Field<T> | FieldWrapper<T>)[];
    /**
     * The entity that owns this one, directly or through what it owns, when this one is saved with its owner and has
     * no address of its own: `item.save({throughOwner: bill})`. The request is the owner's, and of the owner and of what
     * else it owns nothing is sent. Of a list on the way all that was done to it is, though, so a row that is new in it
     * is made.
     */
    throughOwner?: Entity<EntityId>;
}

/** What a save is going to send of an entity, for {@link Model.beforeSave} to ask about and to change. */
export interface Saving<T = unknown> {
    /** Whether the field is sent: it has a value that is not saved, and the save is of it. */
    has(field: Field<T>): boolean;

    /** Makes the save send the fields too, for what the hook changes in fields that the save is not of. */
    add(...fields: Field<T>[]): void;

    /** Keeps the fields out of the save. What is changed in them stays a change that is not saved. */
    exclude(...fields: Field<T>[]): void;
}

/** How many entities have been made here, by which those are told apart that came after something. */
let entitiesMade = 0;

/** The changes that a save sends of each entity, to be settled when they are saved, and in `json` as they are sent. */
class Sent extends Map<EntityObject, Record<string, unknown>> {
    readonly json = new Map<EntityObject, JsonObject>();
    /** What was known when it was sent is not made by it. What came since may be, as a push is often faster than the answer. */
    readonly #known = entitiesMade;

    mayHaveMade(entity: EntityObject | undefined): boolean {
        return !entity || entity.$number > this.#known;
    }

    /** The models that there are other entities of when it is saved, as it has another list of what an entity owns. */
    otherLists(): Model[] {
        return [...this].flatMap(([entity, changes]) => entity.$model.$ownedFields.filter(({name}) => name in changes).map(({target}) => target));
    }

    /** The models of what `sender` owns that something is sent of. */
    changedIn(sender: EntityObject): Model[] {
        return [...this.json].filter(([entity, json]) => entity !== sender && Object.keys(json).length > 0).map(([entity]) => entity.$model);
    }
}

/** The keys from a JSON value down to one inside it. None for the value itself. */
type Keys = readonly string[];

/** What is changed of a field, or at one place in a merged JSON field: what it was set to, or that nothing was. */
interface State {
    readonly isSet: boolean;
    readonly value: unknown;
}

/** One value that {@link EntityObject.saveChange} sets, with what there was before it. */
interface Step {
    readonly entity: EntityObject;
    readonly field: Field;
    /** Where in a merged JSON field it is. */
    readonly keys: Keys;
    before: State;
    after: State;
}

/** A field that was set, as it was before. */
interface WasSet {
    readonly entity: EntityObject;
    readonly field: Field;
    readonly before: State;
}

/** Gives a function that says which fields of the entities have been set since now. */
function watched(entities: readonly EntityObject[]): () => WasSet[] {
    const all = entities.flatMap(entity => entity.$model.fieldList.map(field => ({entity, field, before: entity.$stateOf(field)})));
    return () => all.filter(({entity, field, before}) => {
        const now = entity.$stateOf(field);
        return now.isSet !== before.isSet || !Object.is(now.value, before.value);
    });
}

/** The fields that are set while the function of a {@link EntityObject.saveChange} runs, as they were before. */
let recorded: Map<EntityObject, Map<Field, State>> | undefined;

/** What one {@link EntityObject.saveChange} sets, to be sent and, if that fails, to be taken back. */
class Change {
    readonly #steps: Step[] = [];

    /** Runs the function, and notes what it sets. */
    static of(entity: EntityObject, make: (entity: never) => unknown): Change {
        const name = `${entity.$model.name}.saveChange(...)`;
        if (recorded) {
            throw new Error(`${name} was called inside the function of another one. Make the changes of both in one`);
        }
        const change = new Change();
        const owned = new Set(entity.$withOwned());
        const set = new Map<EntityObject, Map<Field, State>>();
        recorded = set;
        let failure: unknown;
        let isFailed = false;
        try {
            const result = batch(() => make(entity as never));
            if (result instanceof Promise) {
                result.catch(() => undefined);
                throw new Error(`The function given to ${name} is async, and what it sets after an await would not be saved. `
                    + "Wait for what is needed before the call");
            }
        } catch (error) {
            [isFailed, failure] = [true, error];
        } finally {
            recorded = undefined;
        }
        set.forEach((fields, changed) => fields.forEach((before, field) => change.#note(changed, field, before)));
        entity.$withOwned().forEach(one => owned.add(one));
        const other = [...set.keys()].find(one => !owned.has(one));
        if (other && !isFailed) {
            [isFailed, failure] = [true, new Error(`The function given to ${name} set a field of ${other.$model.name} ${other.id}, which `
                + `${entity.$model.name} ${entity.id} does not own, so it would not be saved with it. Save that one on its own`)];
        }
        if (isFailed) {
            change.takeBack();
            throw failure;
        }
        return change;
    }

    #note(entity: EntityObject, field: Field, before: State): void {
        const after = entity.$stateOf(field);
        const inside = field.isMerged && isJsonObject(after.value) && (isJsonObject(before.value) || before.value === null)
            ? changedPlaces(after.value, before.value ?? {}) : [];
        const places = inside.length > 0 ? inside : [[]];
        places.forEach(keys => {
            const step = {
                entity, field, keys, after: entity.$stateOf(field, keys),
                before: keys.length === 0 ? before
                    : {isSet: before.isSet && entity.$isSetAt(field, keys, before.value), value: valueAt(before.value, keys)},
            };
            this.#steps.push(step);
            (entity.$steps ??= []).push(step);
        });
    }

    /** What to send of `sender`, which is the entity or what owns it. */
    scopesFrom(sender: EntityObject): Map<EntityObject, Scope> {
        const scopes = new Map<EntityObject, Scope>();
        const visit = (entity: EntityObject): boolean => {
            const own = this.#steps.filter(step => step.entity === entity);
            if (entity.isNew) {
                return own.length > 0;
            }
            const scope = new Scope(false);
            own.forEach(({field, keys}) => scope.add([field.name, ...keys]));
            const owning = entity.$model.fieldList.filter(field => field.owned);
            owning.filter(field => entity.$ownedChildren(field).map(visit).includes(true)).forEach(field => scope.add([field.name]));
            // A list is sent with all that is new in it
            owning.filter(field => scope.of(field.name)).flatMap(field => entity.$ownedChildren(field))
                .filter(child => child.isNew).forEach(child => child.$scopes(new Scope(true), scopes));
            const isPart = own.length > 0 || owning.some(field => scope.of(field.name));
            if (isPart || entity === sender) {
                scopes.set(entity, scope);
            }
            return isPart;
        };
        visit(sender);
        return scopes;
    }

    /** Notes what a hook set itself, which belongs to the change: also another value for what was set before it. */
    addOwn(set: readonly WasSet[]): void {
        this.#steps.filter(step => set.some(({entity, field}) => step.entity === entity && step.field === field))
            .forEach(step => step.after = step.entity.$stateOf(step.field, step.keys));
        this.add(set);
    }

    /** Notes what was set while a hook waited and is saved too. Of what the change has already, the user may have set it again. */
    add(set: readonly WasSet[]): void {
        set.filter(({entity, field}) => !this.#steps.some(step => step.entity === entity && step.field === field))
            .forEach(({entity, field, before}) => this.#note(entity, field, before));
    }

    /**
     * The server has what was sent, which may have been set after this: a later change that was made on top of that leaves what
     * the server has when it is taken back.
     */
    settle(sent?: Sent): void {
        this.#end((next, {entity, field, keys}) => {
            const values = sent?.get(entity) ?? {};
            const there = valueAt(field.name in values ? values[field.name] : entity.$serverValue(field), keys);
            if (isSame(field, next.before.value ?? null, there ?? null)) {
                next.before = {isSet: false, value: undefined};
            }
        });
    }

    /** Puts back what is still as it was set here. */
    takeBack(): void {
        batch(() => this.#end((next, step) => {
            // Unless the user has set it in between: that is what the later one found
            if (isSame(step.field, next.before.value ?? null, step.after.value ?? null)) {
                next.before = step.before;
            }
        }, step => {
            if (sameValue(step.entity.$stateOf(step.field, step.keys).value, step.after.value, step.field.kind === "json")) {
                step.entity.$putBack(step.field, step.keys, step.before);
            }
        }));
    }

    /** A later change of the same value was made on top of this one, so what this one leaves is what that one found. */
    #end(before: (next: Step, step: Step) => void, last: (step: Step) => void = () => undefined): void {
        this.#steps.forEach(step => {
            const $steps = step.entity.$steps!;
            const index = $steps.indexOf(step);
            const next = $steps.slice(index + 1).find(({field, keys}) => field === step.field && sameValue(keys, step.keys, false));
            $steps.splice(index, 1);
            if (next) {
                before(next, step);
            } else {
                last(step);
            }
        });
        this.#steps.length = 0;
    }
}

/**
 * The fields that a save is of, as a tree: under a field are the fields of the children it owns, or the keys of its
 * JSON. `all` is in for everything under it but what is excluded.
 */
class Scope {
    readonly all: boolean;
    readonly #parts = new Map<string, Scope>();
    readonly #excluded = new Set<string>();

    constructor(all: boolean, fields: readonly Field[] = []) {
        this.all = all;
        fields.forEach(field => field.sentNames.forEach(names => this.add(names)));
    }

    /** What the save is of under the name, or undefined when it is not of it at all. */
    of(name: string): Scope | undefined {
        if (this.#excluded.has(name)) {
            return undefined;
        }
        let part = this.#parts.get(name);
        if (!part && this.all) {
            part = new Scope(true);
            this.#parts.set(name, part);
        }
        return part;
    }

    has([name = "", ...rest]: readonly string[]): boolean {
        const part = this.of(name);
        return !!part && (rest.length === 0 || part.has(rest));
    }

    add([name = "", ...rest]: readonly string[]): void {
        this.#excluded.delete(name);
        if (rest.length === 0) {
            this.#parts.set(name, new Scope(true));
            return;
        }
        let part = this.of(name);
        if (!part) {
            part = new Scope(false);
            this.#parts.set(name, part);
        }
        part.add(rest);
    }

    exclude([name = "", ...rest]: readonly string[]): void {
        if (rest.length === 0) {
            this.#excluded.add(name);
        } else {
            this.of(name)?.exclude(rest);
        }
    }

    /** Each child of an owned field has a scope of its own, as a hook of one says nothing about the others. */
    copy(): Scope {
        const copy = new Scope(this.all);
        this.#parts.forEach((part, name) => copy.#parts.set(name, part.copy()));
        this.#excluded.forEach(name => copy.#excluded.add(name));
        return copy;
    }
}

/** Made-up ids count down from here, far from those that a server may have itself. */
let lastTemporaryId = -(2 ** 52);

const isJsonObject = (value: unknown): value is JsonObject =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** What is under a key, and not what every object has, as its `constructor`. */
const under = (json: JsonObject, key: string): Json | undefined => Object.hasOwn(json, key) ? json[key] : undefined;

/**
 * Where a JSON object has another value than the base, as the keys down to it. It goes down into objects, also into one that
 * the base has nothing for: somebody else may have put other keys in such a one meanwhile. A key that is missing is the same
 * as one that is null, as the server may leave such a key out, and so is an object that has only such keys.
 */
function changedPlaces(value: JsonObject, base: JsonObject): Keys[] {
    return [...new Set([...Object.keys(value), ...Object.keys(base)])].flatMap(key => {
        const [one, other] = [under(value, key) ?? null, under(base, key) ?? null];
        if (isJsonObject(one) && (isJsonObject(other) || (other === null && Object.keys(one).length > 0))) {
            return changedPlaces(one, other ?? {}).map(keys => [key, ...keys]);
        }
        return isSameJson(one, other) || JSON.stringify(one) === JSON.stringify(other) ? [] : [[key]];
    });
}

/** Where there are values in a JSON object, as the keys down to each. */
const placesIn = (json: JsonObject): Keys[] => Object.entries(json).flatMap(([key, value]) =>
    isJsonObject(value) && Object.keys(value).length > 0 ? placesIn(value).map(keys => [key, ...keys]) : [[key]]);

const valueAt = (json: unknown, keys: Keys): Json | undefined =>
    keys.reduce<Json | undefined>((value, key) => isJsonObject(value) ? under(value, key) : undefined, json as Json | undefined);

/** A copy of a JSON object with the value at the keys, or without the last of them for undefined. */
function withValueAt(json: unknown, [key = "", ...rest]: Keys, value: Json | undefined): JsonObject {
    const object = isJsonObject(json) ? json : {};
    const {[key]: _old, ...others} = object;
    const old = under(object, key);
    // Nothing is put around what is taken away
    const inner = rest.length === 0 ? value : value === undefined && !isJsonObject(old) ? old : withValueAt(old, rest, value);
    return inner === undefined ? others : {...object, [key]: inner};
}

/** As {@link withValueAt} without a value, and without what there was around it alone that the base has nothing for. */
function withoutValueAt(json: unknown, keys: Keys, base: unknown): JsonObject | undefined {
    let rest: JsonObject | undefined = withValueAt(json, keys, undefined);
    for (let around = keys.slice(0, -1); ; around = around.slice(0, -1)) {
        const left = valueAt(rest, around);
        if (!isJsonObject(left) || Object.keys(left).length > 0 || isJsonObject(valueAt(base, around))) {
            return rest;
        }
        if (around.length === 0) {
            return undefined;
        }
        rest = withValueAt(rest, around, undefined);
    }
}

/** What is at the places of a JSON object and nothing else of it. What is not there is null. */
const only = (value: unknown, places: readonly Keys[]): JsonObject =>
    places.reduce<JsonObject>((part, keys) => withValueAt(part, keys, valueAt(value, keys) ?? null), {});

/** A JSON object once a JSON Merge Patch is applied to it, in which null takes a key away. */
function merged(json: unknown, patch: JsonObject): JsonObject {
    const result = {...isJsonObject(json) ? json : {}};
    Object.entries(patch).forEach(([key, value]) => {
        if (value === null) {
            delete result[key];
        } else {
            const inner = isJsonObject(value) ? merged(under(result, key), value) : value;
            // Also a key such as `__proto__` is no more than a key
            Object.defineProperty(result, key, {value: inner, configurable: true, enumerable: true, writable: true});
        }
    });
    return result;
}

/** Whether two values are written as the same JSON, without writing them. One that is not plainly so is not said to be. */
function isSameJson(one: unknown, other: unknown): boolean {
    if (one === other) {
        return true;
    }
    if (Array.isArray(one)) {
        return Array.isArray(other) && one.length === other.length
            // Also a place that nothing was put in, which every() passes over
            && one.findIndex((item, index) => !isSameJson(item, other[index])) < 0;
    }
    if (!isPlainObject(one) || !isPlainObject(other)) {
        return false;
    }
    const [keys, others] = [Object.keys(one), Object.keys(other)];
    return keys.length === others.length && keys.every((key, index) => key === others[index] && isSameJson(one[key], other[key]));
}

const isPlainObject = (value: unknown): value is JsonObject =>
    typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;

/** Whether two values of a field are the same to a reader: dates by their time, lists by their items. */
function sameValue(one: unknown, other: unknown, isJson: boolean): boolean {
    if (Object.is(one, other)) {
        return true;
    }
    if (one instanceof Date && other instanceof Date) {
        return one.getTime() === other.getTime();
    }
    if (isJson) {
        if (isSameJson(one, other)) {
            return true;
        }
        // The keys of an object may come in another order from the server than they were put in here
        return isJsonObject(one) && isJsonObject(other) ? changedPlaces(one, other).length === 0
            : JSON.stringify(one) === JSON.stringify(other);
    }
    return Array.isArray(one) && Array.isArray(other) && one.length === other.length
        && one.every((item, index) => Object.is(item, other[index]));
}

/** Whether there is nothing in a JSON value: in an object only keys that are null, which say the same as no such keys. */
const hasNothing = (json: unknown): boolean => json === null || json === undefined
    || (isJsonObject(json) && Object.keys(json).length > 0 && Object.values(json).every(hasNothing));

/** As {@link sameValue}, of a field. In a merged one an object with nothing in it says the same as no object. */
const isSame = (field: Field, one: unknown, other: unknown): boolean =>
    sameValue(one, other, field.kind === "json") || (field.isMerged && hasNothing(one) && hasNothing(other));

/** The entities that reading {@link Ref.loaded} has fetched while {@link loadAndRead} reads. */
let fetchesStarted: Map<EntityObject, Promise<void>> | undefined;

/**
 * What `read` gives once the entities that it goes through are here, for code that runs once, as a click does:
 * `await loadAndRead(() => ticket.customer?.loaded?.name)`. It reads, waits for what that had fetched and reads again,
 * until nothing more is fetched, so `read` may run several times and should only read. An entity that the server
 * does not have, or that could not be fetched, stays missing.
 */
export const loadAndRead = <T>(read: () => T): Promise<T> => readAfter(read, new Set());

async function readAfter<T>(read: () => T, waitedFor: ReadonlySet<EntityObject>): Promise<T> {
    const outer = fetchesStarted;
    const started = fetchesStarted = new Map<EntityObject, Promise<void>>();
    let value: T;
    try {
        // Inside a computed value the read is one that is read again, which is what `loaded` asks for
        value = computed(read).value;
    } finally {
        fetchesStarted = outer;
    }
    const fresh = [...started.keys()].filter(entity => !waitedFor.has(entity));
    if (fresh.length === 0) {
        return value;
    }
    await Promise.allSettled(started.values());
    return readAfter(read, new Set([...waitedFor, ...fresh]));
}

/**
 * The fields of an entity are accessors of its prototype, which `{...entity}`, `Object.assign` and `structuredClone`
 * leave out: the copy would have the type of the entity and none of its values. They read this property, so the
 * mistake fails where it is made.
 */
const NOT_COPIED: PropertyDescriptor = {
    enumerable: true,
    get(this: EntityObject) {
        throw new Error(`An entity cannot be spread or cloned: ${this.$model.name}.valuesOf(entity) has the values of `
            + "its fields, for making another one like it or for reading them as a plain object.");
    },
};

/** What an entity has for what it has none of, the same for all of them. */
const NOTHING: Record<string, never> = Object.freeze({});

/**
 * The one live object of an entity. It holds the values from the server and, on top, the changes made here that are
 * not saved yet. Fields are accessors on the prototype that {@link Model} makes for its entities.
 */
export class EntityObject implements Entity {
    declare readonly $model: Model;
    readonly $number = ++entitiesMade;
    $server: Record<string, unknown> = {};
    $changes: Record<string, unknown> = {};
    /** Made when a file is chosen, as {@link $unsent} and {@link $steps} are when they are needed: nearly no entity has any. */
    $files: Record<string, File> = NOTHING;
    /** What the fields read as that the server has not sent. It is not known of them that they are empty, unless {@link $isWhole}. */
    $unsent: Record<string, unknown> = NOTHING;
    /** What each {@link saveChange} set that is not answered yet, in the order they were made. */
    $steps: Step[] | undefined;
    /** What is on its way to the server. A change back to the value that is known is a change until that is answered. */
    $sending: Record<string, unknown> | undefined;
    /** The same as it was sent, which of a merged JSON field is a part. */
    $sendingJson: JsonObject | undefined;
    /** The merged JSON fields that were saved without being known here. An older answer does not have what was saved. */
    $savedUnseen: Set<string> | undefined;
    /** What owns it, once that is known. What is missing of this one comes with that, as the server may have no address for it. */
    $owner: EntityObject | undefined;
    $isLoaded = false;
    /**
     * Whether all of its fields are here. A row of a list, of a reference or in the answer to a write may leave fields out.
     * When `get` of the adapter does, the server has no more of it, and the field has no value.
     */
    $isWhole = false;
    /** The last save or delete of this entity or of its owner, while it is on its way. See {@link $inTurn}. */
    $writing: Promise<unknown> | undefined;
    /** Whether the id was made up here. A server may have any number, also one below zero. */
    $isTemporary = false;
    /** Set once it was deleted from here, after which there is nothing left to save. */
    $isDeleted = false;
    /** Whether the server had it no longer when it was asked, as a group that the user has left. It may send it again. */
    $isGone = false;
    /**
     * How many saves the server had answered when it answered the last one of this entity, or when it said that it has another
     * now. See {@link takingIn}.
     */
    $savedAt = 0;
    /** Counts every change, for what is about the entity as a whole: whether it is loaded, dirty or has a file. */
    readonly $version = signal(0);
    /** One count for each field that has been read, so that a change runs only the effects that read that field. */
    $fieldVersions: Map<string, Signal<number>> | undefined;

    constructor() {
        Object.defineProperty(this, "$copied", NOT_COPIED);
    }

    /** Typed as nearly every id is. It is a text where the model says so, and nothing here may count on a number. */
    get id(): number {
        this.$trackNew();
        return this.$server.id as number;
    }

    get isDeleted(): boolean {
        this.$version.track();
        return this.$isDeleted || this.$isGone;
    }

    get isLoaded(): boolean {
        if (this.$isLoaded && !this.isNew && isTracking()) {
            // It stays loaded, so whoever asks need not run again for every change of the entity, as each cell that
            // refers to it would. One that is new gets another id
            return true;
        }
        this.$version.track();
        return this.$isLoaded;
    }

    get loaded(): this | undefined {
        if (this.isLoaded) {
            return this;
        }
        if (!isTracking()) {
            throw new Error(`${this.$model.name} ${this.id} is not loaded, and "loaded" was read where nothing runs again `
                + "when it arrives, so it would be missing for good. Outside an effect, a cell or another function that "
                + "is read again, `await entity.loadIfNeeded()` gives the entity, `await loadAndRead(() => …)` reads "
                + "through several, and `isLoaded` says whether it is here.");
        }
        this.$fetch();
        return undefined;
    }

    /** Has it fetched for an effect, which runs again when it arrives. */
    $fetch(): void {
        const asked = this.$asked;
        const fetching = asked.$model.$fetchWithOthers(asked);
        fetchesStarted?.set(this, fetching);
        fetching.catch((error: unknown) => loadFailed(error, `${asked.$model.name} ${asked.$server.id}`));
    }

    /**
     * Sees to a field that is about to be read and that the server has not sent, as a list that leaves it out. It is no
     * empty field: whoever follows it has the entity fetched, as with {@link loaded}, and anybody else would take it for one.
     */
    $need({name}: Field): void {
        if (name in this.$server || this.$isWhole || this.$isTemporary || this.$isDeleted || this.$isGone) {
            return;
        }
        if (isTracking()) {
            this.$fetch();
        } else {
            misuse(new Error(`${this.$model.name}.${name} was read, and the server has not sent it for ${this.$server.id as EntityId}: a `
                + "list or a reference may leave fields out. It is not known whether it is empty. An effect, a cell or another function "
                + "that is read again has it fetched. Anywhere else, `await entity.loadIfNeeded()` comes before it."));
        }
    }

    get isNew(): boolean {
        this.$trackNew();
        return this.$isTemporary;
    }

    /** One that is new gets another id when it is saved, and keeps that one. */
    $trackNew(): void {
        if (isTracking() && this.$isTemporary) {
            this.$track(this.$model.id);
        }
    }

    get isDirty(): boolean {
        this.$version.track();
        return Object.keys(this.$changes).length > 0 || Object.keys(this.$files).length > 0
            || this.$ownedChildren().some(child => child.isNew || child.isDirty);
    }

    async loadIfNeeded(): Promise<this> {
        // A list may have left out fields of what it owns as well
        const isHere = (one: EntityObject) => one.$isWhole || one.$isTemporary;
        if (!isHere(this) || this.$withOwned().some(one => one.$isLoaded && !isHere(one))) {
            const asked = this.$asked;
            await asked.$model.$fetchWithOthers(asked);
        }
        return this;
    }

    /**
     * A save that is asked for while another is on its way waits for that one, so a new entity is not created twice,
     * and then sends what has been changed in the meantime, if anything. It is sent also when the one before it fails:
     * that failure is told to whoever asked for that save, and is not the answer to this one. It fails when the
     * entity has been deleted by then.
     */
    save(options: SaveOptions<this> = {}): Promise<this> {
        this.$refuseReadOnly("saved");
        // The request is that of the owner, so it is the owner's writes that this one waits for
        const sender = (options.throughOwner ?? this) as EntityObject;
        const hasExtras = Object.values(extrasOf(options)).some(extra => extra !== undefined);
        const hasMore = () => hasExtras || untracked(() => this.isDirty);
        const refuseDeleted = () => [sender, this].forEach(entity => {
            if (entity.$isDeleted) {
                throw new Error(`${entity.$model.name} ${entity.id} has been deleted, so it cannot be saved`);
            }
        });
        const send = async () => {
            refuseDeleted();
            await sender.$send(options, this);
            return this;
        };
        return sender.$inTurn(send, async () => {
            refuseDeleted();
            return hasMore() ? send() : this;
        });
    }

    async saveChange(make: (entity: this) => void, options: Omit<SaveOptions<this>, "only"> = {}): Promise<this> {
        this.$refuseReadOnly("changed");
        const sender = (options.throughOwner ?? this) as EntityObject;
        [sender, this].forEach(entity => {
            if (entity.isNew || entity.$isDeleted) {
                throw new Error(`${entity.$model.name} ${entity.id} ${entity.isNew
                    ? "is new, and saveChange(...) is for what the server has. Set its fields, or give them to create({…}), and call save()"
                    : "has been deleted, so it cannot be changed"}`);
            }
        });
        if (!sender.$withOwned().includes(this)) {
            throw new Error(`${this.$model.name} ${this.id} is not saved through ${sender.$model.name} ${sender.id}, which does not own it`);
        }
        const change = Change.of(this, make);
        // Taken back within its turn, so that the next one finds it so
        await sender.$inTurn(async () => {
            let isAsked = false;
            try {
                if (sender.$isDeleted || this.$isDeleted) {
                    throw new Error(`${this.$model.name} ${this.id} has been deleted, so it cannot be changed`);
                }
                await sender.$send(options, this, {change, asked: () => isAsked = true});
            } catch (error) {
                change.takeBack();
                if (isAsked) {
                    // The user is told of the error already, and may have no connection
                    sender.$model.$refresh(sender.id).catch(() => undefined);
                }
                throw error;
            }
        });
        return this;
    }

    $stateOf(field: Field, keys: Keys = []): State {
        const {name} = field;
        const isSet = name in this.$changes;
        const saved = this.$serverValue(field);
        const value = isSet ? this.$changes[name] : saved;
        if (keys.length === 0) {
            return {isSet, value};
        }
        return {isSet: isSet && this.$isSetAt(field, keys, value), value: valueAt(value, keys)};
    }

    /** Whether the JSON `whole` has another value at the keys than the server, or may have by the time that a save is answered. */
    $isSetAt(field: Field, keys: Keys, whole: unknown): boolean {
        return valueAt(this.$sendingJson?.[field.name], keys) !== undefined
            || !sameValue(valueAt(whole, keys) ?? null, valueAt(this.$serverValue(field), keys) ?? null, true);
    }

    /** Has a field, or a place in it, changed as it was, or not at all. */
    $putBack(field: Field, keys: Keys, {isSet, value}: State): void {
        const {name} = field;
        const saved = this.$serverValue(field);
        const now = this.$stateOf(field).value;
        const before = isSet ? value as Json | undefined : valueAt(saved, keys);
        const whole = keys.length === 0 ? isSet ? value : saved
            : before === undefined ? withoutValueAt(now, keys, saved) ?? saved : withValueAt(now, keys, before);
        if (isSame(field, whole, saved)) {
            delete this.$changes[name];
        } else {
            this.$changes[name] = whole;
        }
        this.$changed([name]);
    }

    /** What was sent is answered: a change to what the server has by now is none. */
    $sent(): void {
        const names = Object.keys(this.$sending ?? {});
        this.$sending = this.$sendingJson = undefined;
        const fields = this.$model.fields as Record<string, Field>;
        const same = names.filter(name => name in this.$changes
            && isSame(fields[name]!, this.$changes[name], this.$server[name]));
        same.forEach(name => delete this.$changes[name]);
        if (same.length > 0) {
            this.$changed(same);
        }
    }

    /** The types have none of what writes to such an entity, so this is for a cast that got past them. */
    $refuseReadOnly(what: string): void {
        if (this.$model.isReadOnly) {
            throw new Error(`${this.$model.name} is a ReadOnlyModel, so ${this.$model.name} ${this.id} cannot be ${what}. `
                + "Declare a Model of an Entity if the server takes changes of it, or an action of the model for what is "
                + "done to it.");
        }
    }

    $refuseLimited(field: Field): void {
        const path = `${this.$model.name}.${field.name}`;
        if (field.limit === "readOnly") {
            throw new Error(`${path} is declared with readOnly(...), so only the server sets it. If the user decides it, the `
                + "server has to take it and the field is declared without that. If it changes with something that is done to "
                + `the entity, that is an action: ${this.$model.name}.action("…")`);
        }
        if (field.limit === "setOnCreate" && !this.isNew) {
            throw new Error(`${path} is declared with setOnCreate(...), so it is given to ${this.$model.name}.create({…}) and `
                + `cannot be set in ${this.$model.name} ${this.id}, which the server has already`);
        }
    }

    /** Has the server do something to the entity that is no change of its fields. See {@link ReadOnlyModel.action}. */
    async $act(name: string, values: JsonObject, gives: Model | undefined): Promise<unknown> {
        const refuse = () => {
            if (this.isNew || this.$isDeleted) {
                throw new Error(`${this.$model.name} ${this.id} ${this.isNew ? "is new, so save it before" : "has been deleted, so there is nothing for"} `
                    + `the action ${name}`);
            }
        };
        refuse();
        return this.$inTurn(async () => {
            refuse();
            const {$info} = this.$model;
            const row = await server.act($info, this.id, {name, ...gives && {gives: gives.$info}}, values);
            const answered = gives ? gives.ingest(row!.id) as unknown as EntityObject : this;
            if (row) {
                answered.$model.$applySaved(answered, row);
            }
            if (answered !== this || !row) {
                const isThere = await this.$model.$refresh(this.id).catch((error: unknown) => {
                    loadFailed(error, `${this.$model.name} ${this.id}`);
                    return true;
                });
                if (!isThere) {
                    // Before the lists are fetched again, so that what shows it has gone from the page by then and asks
                    // for nothing that the server refuses now
                    this.$savedAt = ++savesAnswered;
                }
            }
            await this.$written([this.$model, ...gives ? [gives] : []]);
            return answered;
        });
    }

    /**
     * After the server has taken in a write: has what may be another now fetched again. Where the server tells what is,
     * the adapter says so instead. `lists` are the models that there are other entities of, and `owned` those of what the
     * entity owns that were changed with it. What fails here does not make the write a failed one, as in $applySaved:
     * whoever is told so does it again.
     */
    async $written(lists: readonly Model[], owned: readonly Model[] = []): Promise<void> {
        const {$model} = this;
        const written = new Set([$model, ...lists, ...owned]);
        const affectedLists = $model.affectsListsOf as readonly Model[];
        const others = new Set([...lists, ...affectedLists,
            ...[...written, ...affectedLists].flatMap(model => basedOnAny([model]))]);
        let affected: readonly (Ref<AnyEntity> | null | undefined)[] = [];
        try {
            if (!server.tellsChanges()) {
                batch(() => {
                    written.forEach(model => model.writes.update(count => count + 1));
                    others.forEach(model => model.revision.update(count => count + 1));
                });
            }
        } catch (error) {
            console.error(error);
        }
        try {
            affected = untracked(() => $model.affects?.(this) ?? []);
        } catch (error) {
            console.error(error);
        }
        await Promise.all((affected as readonly (EntityObject | null | undefined)[]).map(entity => entity?.reload().catch((error: unknown) => {
            // That there is none any more is an answer
            if (!(error instanceof NotFoundError)) {
                loadFailed(error, `${entity.$model.name} ${entity.id}`);
            }
        })));
    }

    /**
     * Saves and deletes of one entity reach the server one after another, in the order they were asked for: `write`
     * runs at once when no other is on its way, and `afterOthers` once those before it have been answered. A write
     * of an entity is one of everything it owns too, as its request has them in it: it waits for theirs, and theirs
     * wait for it.
     */
    $inTurn<Result>(write: () => Promise<Result>, afterOthers: () => Promise<Result> = write): Promise<Result> {
        if (recorded) {
            throw new Error("Something was saved, deleted or done inside the function given to saveChange(...), which only sets "
                + "fields: they are saved when it is done");
        }
        const written = this.$withOwned();
        const before = [...new Set(written.flatMap(entity => entity.$writing ?? []))];
        const writing: Promise<Result> = (before.length > 0 ? Promise.allSettled(before).then(afterOthers) : write())
            .finally(() => written.filter(entity => entity.$writing === writing)
                .forEach(entity => entity.$writing = undefined));
        written.forEach(entity => entity.$writing = writing);
        return writing;
    }

    /** Sends the save of `saved`, which is this entity or one that it owns. A new owner is sent whole. */
    async $send(options: SaveOptions, saved: EntityObject = this, only?: { change: Change; asked: () => void }): Promise<this> {
        const fields = options.only?.map(entry => entry instanceof Field ? entry : entry.field);
        const scopes = only ? only.change.scopesFrom(this) : this.isNew ? this.$scopes(new Scope(true)) : saved.$scopes(new Scope(!fields || saved.isNew, fields));
        if (!scopes.has(this) && !this.$leadTo(saved, scopes)) {
            throw new Error(`${saved.$model.name} ${saved.id} is not saved through ${this.$model.name} ${this.id}, `
                + "which does not own it");
        }
        // One after another, as a hook may wait for something
        const prepare = () => [...scopes]
            .filter(([entity]) => entity === this || entity.isNew || untracked(() => entity.isDirty))
            .reduce((previous, [entity]) => previous.then(() => entity.$prepare(scopes, only?.change)), Promise.resolve());
        await prepare();
        // What a list was set to says what is out of it only where it is known what was in it
        const isBlind = ([entity, scope]: [EntityObject, Scope]) => !entity.$isTemporary && entity.$model.fieldList
            .some(field => field.many && field.name in entity.$changes && scope.of(field.name) && !entity.$isKnown(field));
        if (!this.$isTemporary && [...scopes].some(isBlind)) {
            await this.$model.fetch(this.id);
        }
        const {$info} = this.$model;
        // What is changed while the request is on its way is not in it, and stays a change after it
        const sent = new Sent();
        const values = this.$patch(scopes, sent);
        if (only && Object.keys(values).length === 0 && !Object.values(extrasOf(options)).some(extra => extra !== undefined)) {
            // It was set to what the server has, or something else has been set and sent since
            only.change.settle();
            return this;
        }
        only?.asked();
        const files = only ? [] : [...sent.keys()].flatMap(entity => Object.entries(entity.$files)
            .filter(([name]) => scopes.get(entity)?.has(entity.$model.findField(name)?.names ?? [name]))
            .map(([name, file]) => ({entity, name, file})));
        const wasNew = this.isNew;
        sent.forEach((sending, entity) => {
            entity.$sending = sending;
            entity.$sendingJson = sent.json.get(entity);
        });
        try {
            const row = wasNew
                ? await server.create($info, values, extrasOf(options))
                : await server.change($info, this.id, values, extrasOf(options), () => this.$wholeWith(sent));
            this.$model.$applySaved(this, row, sent);
        } finally {
            batch(() => sent.forEach((_sending, entity) => entity.$sent()));
        }
        only?.change.settle(sent);
        try {
            // One after another, as the server saves the entity with each file
            await files.reduce((previous, {entity, name, file}) => previous
                .then(() => {
                    if (entity.isNew) {
                        throw new Error(`The file for ${entity.$model.name}.${name} was not sent: the answer to the save of `
                            + `${this.$model.name} ${this.id} does not say which ${entity.$model.name} is the one that it was chosen for`);
                    }
                    return server.upload(entity.$model.$info, entity.id, name, file);
                })
                .then(uploaded => {
                    // Another file that was chosen on the way stays chosen, for the next save
                    if (entity.$files[name] === file) {
                        delete entity.$files[name];
                    }
                    entity.$model.$applySaved(entity, uploaded);
                }), Promise.resolve());
        } finally {
            // The fields are saved, also when a file is not
            await this.$written([...wasNew ? [this.$model] : [], ...sent.otherLists()], sent.changedIn(this));
        }
        return this;
    }

    /** The scope of the entity and of each child that it owns and that the save is of, new children whole. */
    $scopes(scope: Scope, scopes = new Map<EntityObject, Scope>()): Map<EntityObject, Scope> {
        scopes.set(this, scope);
        this.$model.fieldList.filter(field => field.owned).forEach(field => {
            const part = scope.of(field.name);
            this.$ownedChildren(field).forEach(child => {
                if (child.isNew) {
                    child.$scopes(new Scope(true), scopes);
                } else if (part) {
                    child.$scopes(part.copy(), scopes);
                }
            });
        });
        return scopes;
    }

    /**
     * Gives this entity and those on the way down to one that it owns a scope of nothing but the field that leads on,
     * so that a save of the owned one goes through them and takes nothing of theirs along. False when it owns no such.
     */
    $leadTo(owned: EntityObject, scopes: Map<EntityObject, Scope>): boolean {
        if (this === owned) {
            return true;
        }
        const leading = this.$model.fieldList.find(field => field.owned
            && this.$ownedChildren(field).some(child => child.$leadTo(owned, scopes)));
        if (leading) {
            scopes.set(this, new Scope(false, [leading]));
        }
        return !!leading;
    }

    /**
     * Runs the hook of the model before a save. What the hook changes in a field that the save is not of has to be
     * added to the save or excluded from it there, so that it is never by mistake that a change stays unsaved. While
     * the hook waits for something, the user may go on typing, and nothing tells who has set what: from there on, only
     * what the save is of is taken for the hook's.
     */
    async $prepare(scopes: ReadonlyMap<EntityObject, Scope>, change?: Change): Promise<void> {
        const model = this.$model;
        if (!model.beforeSave) {
            return;
        }
        const scope = scopes.get(this)!;
        const excluded = new Set<string>();
        const wasSet = watched(change ? [...scopes.keys()] : [this]);
        let own: WasSet[] = [];
        try {
            let waiting: void | Promise<void>;
            try {
                waiting = model.beforeSave(this, {
                    has: field => scope.has(field.names) && untracked(() => field.isDirty(this)),
                    add: (...fields) => fields.forEach(field => scope.add(field.names)),
                    exclude: (...fields) => fields.forEach(field => {
                        scope.exclude(field.names);
                        excluded.add(field.names[0]!);
                    }),
                });
            } finally {
                own = wasSet();
                change?.addOwn(own);
            }
            await waiting;
        } finally {
            change?.add(wasSet().filter(({entity, field}) => scopes.get(entity)!.has([field.name])));
        }
        const unsaid = own.filter(({entity, field}) => entity === this && !scope.has([field.name]) && !excluded.has(field.name))
            .map(({field}) => field.name);
        if (unsaid.length > 0) {
            throw new Error(`${model.name}.beforeSave changed ${unsaid.join(", ")}, which the save is not of: `
                + "the hook has to add the field to the save or exclude it, with what it is given besides the entity");
        }
    }

    chooseFile(field: Field<this, string | null>, file: File | null): void {
        this.$refuseReadOnly("changed");
        this.$refuseLimited(field as unknown as Field);
        if (recorded) {
            throw new Error(`A file of ${this.$model.name} is chosen and then saved with save(), not in saveChange(...)`);
        }
        if (file) {
            needsOperation("upload", this.$model.$info);
            this.$files = {...this.$files, [field.name]: file};
            this.$changed([field.name]);
        } else {
            this.$dropFile(field.name);
        }
    }

    $dropFile(name: string): void {
        if (name in this.$files) {
            delete this.$files[name];
            this.$changed([name]);
        }
    }

    chosenFile(field: Field<this, string | null>): File | undefined {
        this.$version.track();
        return this.$files[field.name];
    }

    /**
     * Waits for a save that is on its way, so that an entity that is being created is deleted by the id it gets.
     * Deleting what is already deleted asks the server for nothing.
     */
    delete(): Promise<void> {
        this.$refuseReadOnly("deleted");
        return this.$inTurn(() => this.$delete());
    }

    async $delete(): Promise<void> {
        if (this.$isDeleted) {
            return;
        }
        if (this.isNew) {
            throw new Error(`${this.$model.name} ${this.id} is new, so the server has nothing to delete`);
        }
        const owned = this.$ownedChildren().flatMap(child => child.$withOwned()).map(child => child.$model);
        await server.delete(this.$model.$info, this.id);
        this.$isDeleted = true;
        this.$changed([]);
        await this.$written([this.$model, ...owned]);
    }

    async reload(): Promise<this> {
        await this.$model.fetch(this.id);
        return this;
    }

    revert(): void {
        batch(() => {
            const children = this.$ownedChildren();
            const reverted = [...Object.keys(this.$changes), ...Object.keys(this.$files)];
            this.$changes = {};
            this.$files = NOTHING;
            // Those that are back in a list too, which may have been changed before they were taken out of it
            new Set([...children, ...this.$ownedChildren()]).forEach(child => child.revert());
            this.$changed(reverted);
        });
    }

    $revert(field: Field): void {
        batch(() => {
            const children = this.$ownedChildren(field);
            delete this.$changes[field.name];
            delete this.$files[field.name];
            new Set([...children, ...this.$ownedChildren(field)]).forEach(child => child.revert());
            this.$changed([field.name]);
        });
    }

    /** Runs the effects again that read one of the fields, and those that read something about the whole entity. */
    $changed(fieldNames: readonly string[]): void {
        batch(() => {
            fieldNames.forEach(name => {
                const version = this.$fieldVersions?.get(name);
                if (version) {
                    version.update(count => count + 1);
                }
            });
            this.$version.update(count => count + 1);
        });
    }

    /**
     * Drops the changes that a save sent, unless they were changed again while it was on its way. `patch` is what was sent
     * of a merged JSON field, of which it may be some of the keys.
     */
    $settle(sent: Record<string, unknown>, patch: JsonObject): void {
        // It is there by now, and the server may write it in another way than it was sent
        this.$sendingJson = undefined;
        const fields = this.$model.fields as Record<string, Field>;
        const settled = Object.keys(sent).filter(name => name in this.$changes && Object.is(this.$changes[name], sent[name])
            && !(fields[name]?.isMerged && isJsonObject(sent[name])));
        settled.forEach(name => {
            // Until the answer says another thing, which it need not when it does not have all of the row
            this.$server[name] = this.$changes[name];
            delete this.$changes[name];
        });
        // What was done to a list since then was done to the one that was sent
        const lists = Object.keys(sent).filter(name => fields[name]?.many && name in this.$changes);
        lists.forEach(name => this.$server[name] = sent[name]);
        // Of a merged JSON field the keys that were sent are saved, and what was done to others since then is not
        const merging = Object.keys(sent).filter(name => name in this.$changes && fields[name]?.isMerged && isJsonObject(patch[name]));
        merging.forEach(name => {
            if (name in this.$server) {
                // What was set since then stays, also where that is what the server had before
                this.$server[name] = merged(this.$server[name], patch[name] as JsonObject);
                if (isSame(fields[name]!, this.$changes[name], this.$server[name])) {
                    delete this.$changes[name];
                }
            } else if (Object.is(this.$changes[name], sent[name])) {
                // The server may have other keys, which are fetched when it is read
                delete this.$changes[name];
                (this.$savedUnseen ??= new Set()).add(name);
            }
        });
        this.$changed([...settled, ...lists, ...merging]);
    }

    $withOwned(): EntityObject[] {
        return [this, ...this.$ownedChildren().flatMap(child => child.$withOwned())];
    }

    $read(field: Field): unknown {
        this.$track(field);
        fieldsRead?.push([this, field]);
        if (!this.$isWhole && !(field.name in this.$changes)) {
            this.$need(field);
        }
        return this.$valueOf(field);
    }

    $savedValue(field: Field): unknown {
        this.$track(field);
        this.$need(field);
        return this.$serverValue(field);
    }

    /** What is known of a field, for JuiS itself: nothing follows it and nothing is fetched for it. */
    $valueOf(field: Field): unknown {
        return field.name in this.$changes ? this.$changes[field.name] : this.$serverValue(field);
    }

    $track(field: Field): void {
        if (!isTracking()) {
            readUntracked(() => `${this.$model.name}.${field.name}`);
            return;
        }
        const versions = this.$fieldVersions ??= new Map();
        let version = versions.get(field.name);
        if (!version) {
            version = signal(0);
            versions.set(field.name, version);
        }
        version.track();
    }

    /** Whether the field has a change, a chosen file or, for what the entity owns, a child that is new or changed. */
    $isChanged(field: Field): boolean {
        this.$track(field);
        return field.name in this.$changes || field.name in this.$files
            || (field.owned && this.$ownedChildren(field).some(child => child.isNew || child.isDirty));
    }

    /** A field that the server has not sent reads as the field's empty value, as its type says: the same one each time. */
    $serverValue(field: Field): unknown {
        const {name} = field;
        if (name in this.$server) {
            return this.$server[name];
        }
        if (!(name in this.$unsent)) {
            if (this.$unsent === NOTHING) {
                this.$unsent = {};
            }
            this.$unsent[name] = field.fromJson(null);
        }
        return this.$unsent[name];
    }

    /** Whether it is known what the server has for a field, if only that it has nothing. */
    $isKnown({name}: Field): boolean {
        return name in this.$server || this.$isWhole;
    }

    /** Has what is in a field that owns it know that. */
    $own(value: unknown): void {
        if (Array.isArray(value)) {
            (value as EntityObject[]).forEach(child => child.$owner = this);
        } else if (value instanceof EntityObject) {
            value.$owner = this;
        }
    }

    /**
     * The one that is asked for to have what is missing of this one: what owns it, as that is what has an address and comes
     * with all that it owns. One of which there is only the id is asked for itself, as any reference.
     */
    get $asked(): EntityObject {
        let asked: EntityObject = this;
        while (asked.$isLoaded && asked.$owner && !asked.$owner.$isTemporary) {
            asked = asked.$owner;
        }
        return asked;
    }

    $serverObject(field: Field): JsonObject {
        const value = this.$serverValue(field);
        return isJsonObject(value) ? value : {};
    }

    $write(field: Field, value: unknown): void {
        this.$refuseReadOnly("changed");
        this.$refuseLimited(field);
        if (recorded) {
            const fields = recorded.get(this) ?? new Map<Field, State>();
            recorded.set(this, fields);
            if (!fields.has(field)) {
                fields.set(field, this.$stateOf(field));
            }
        }
        if (field.owned) {
            this.$own(value);
        }
        const isChange = field.name in this.$changes;
        // Emptying a field that the server has not sent is a change, as it may have a value there
        const isKnown = this.$isKnown(field);
        if ((isChange || isKnown) && isSame(field, value, this.$valueOf(field))) {
            return;
        }
        if (isKnown && isSame(field, value, this.$serverValue(field)) && !(field.name in (this.$sending ?? {}))) {
            delete this.$changes[field.name];
        } else {
            this.$changes[field.name] = value;
        }
        this.$changed([field.name]);
    }

    /**
     * Takes the values that the server sent, which are all that it has when `isWhole`. Nothing runs again for an answer
     * that says what was known already.
     */
    $apply(json: JsonObject, isWhole: boolean): void {
        // It may say what was before the save. What is not here at all is taken from it all the same, as nothing else has it
        const isOlder = this.$isOlder;
        if (isOlder && (this.$isWhole || this.$isGone)) {
            return;
        }
        const isBack = this.$isGone;
        this.$isGone = false;
        const changed: string[] = [];
        let [isMissing, isStale] = [false, false];
        for (const field of this.$model.fieldList) {
            const {name} = field;
            const isKnown = name in this.$server;
            if (isOlder && !isKnown && this.$savedUnseen?.has(name)) {
                // It was saved since, so whoever reads it has it asked for again
                isStale = true;
                changed.push(name);
                continue;
            }
            if (!(name in json)) {
                isMissing ||= !isKnown;
                if (isBack && !isKnown) {
                    changed.push(name);
                }
                continue;
            }
            if (isOlder && isKnown) {
                continue;
            }
            const value = field.fromJson(json[name]!, isWhole);
            if (field.owned) {
                this.$own(value);
            }
            const isSet = !isKnown && name in this.$changes;
            // Where it was set before it was known, a list stays what it was set to, and JSON goes on top of what came
            if (!isKnown && (field.many && isSet || !(name in this.$unsent || field.isMerged && isSet))) {
                // Nobody has read it yet, so there is nothing to keep the same
                this.$server[name] = value;
                if (isSet && field.many && !(name in (this.$sending ?? {})) && sameValue(this.$changes[name], value, false)) {
                    delete this.$changes[name];
                }
                if (value !== null && !(Array.isArray(value) && field.many && value.length === 0)) {
                    changed.push(name);
                }
                continue;
            }
            const known = this.$serverValue(field);
            if (sameValue(known, value, field.kind === "json")) {
                this.$server[name] = known;
                continue;
            }
            if (field.isMerged) {
                this.$rebase(field, value);
            } else if (field.many) {
                this.$rebaseList(field, known as EntityObject[], value as EntityObject[]);
            }
            this.$server[name] = value;
            changed.push(name);
        }
        this.$isWhole ||= !isStale && (isWhole || !isMissing);
        if (isStale) {
            this.$model.$askAgain(this.id);
        }
        if (changed.length > 0 || !this.$isLoaded || isBack) {
            this.$isLoaded = true;
            this.$changed(changed);
        }
    }

    /** Whether the answer that is taken in was asked for before the server had what it has of this one now. */
    get $isOlder(): boolean {
        return answerAskedAt !== undefined && this.$savedAt > answerAskedAt;
    }

    /** The server was asked for it and has none. */
    $leave(): void {
        if (!this.$isOlder && !this.$isGone && !this.$isDeleted && !this.$isTemporary) {
            this.$isGone = true;
            this.$changed([]);
        }
    }

    /**
     * Puts the change of a merged JSON field on top of a new value from the server: the keys that were changed here
     * stay changed, and the others are as the server has them now. So a save that sent some of the keys leaves the
     * rest a change, and what somebody else saved in another key is not taken back by the next save from here.
     */
    $rebase(field: Field, value: unknown): void {
        const {name} = field;
        const now = this.$changes[name];
        if (!isJsonObject(now)) {
            return;
        }
        const before = this.$serverObject(field);
        const sending = this.$sendingJson?.[name];
        // What is on its way stays as it is here, whether the value is from before or after the server took it
        const places = [...changedPlaces(now, before), ...isJsonObject(sending) ? placesIn(sending) : []];
        const rebased = places.reduce((whole, keys) => withValueAt(whole, keys, valueAt(now, keys)), isJsonObject(value) ? value : {});
        if (isSame(field, rebased, value) && !(name in (this.$sending ?? {}))) {
            delete this.$changes[name];
        } else {
            this.$changes[name] = rebased;
        }
    }

    /**
     * Does what was done to a list here to the list that the server has now, so that what somebody else added or took
     * away is shown, and is not taken back by the next save from here. What is on its way was done to it as well, and
     * so was what a {@link saveChange} may still take back.
     */
    $rebaseList({name}: Field, before: readonly EntityObject[], saved: readonly EntityObject[]): void {
        const {$changes, $sending = {}} = this;
        const again = (list: unknown) => doneAgain(before, list as EntityObject[], saved);
        const isAsSent = name in $changes && $changes[name] === $sending[name];
        if (name in $sending) {
            $sending[name] = again($sending[name]);
        }
        if (name in $changes) {
            $changes[name] = isAsSent ? $sending[name] : again($changes[name]);
            if (!(name in $sending) && sameValue($changes[name], saved, false)) {
                delete $changes[name];
            }
        }
        const state = ({isSet, value}: State): State => ({isSet, value: isSet ? again(value) : saved});
        this.$steps?.filter(step => step.field.name === name).forEach(step => {
            step.before = state(step.before);
            step.after = state(step.after);
        });
    }

    /**
     * What a save sends of the entity, within the scope that the save has for it: the changed fields, and the owned
     * children that are new or changed themselves. `sent` gets the changes that are in it, to be settled afterwards.
     */
    $patch(scopes: ReadonlyMap<EntityObject, Scope>, sent: Sent): JsonObject {
        const scope = scopes.get(this) ?? new Scope(this.isNew);
        const patch: JsonObject = {};
        const settling: Record<string, unknown> = {};
        sent.set(this, settling);
        for (const field of this.$model.fieldList) {
            const part = scope.of(field.name);
            const changed = this.$changes[field.name];
            if (!field.owned && changed instanceof EntityObject && changed.isNew && sent.has(changed) && !sent.json.has(changed)) {
                // It is sent inside of that one, which has no id yet: its place there says what it belongs to
                if (part?.all) {
                    settling[field.name] = changed;
                }
                continue;
            }
            const json = part && this.$sentOf(field, part, scopes, sent);
            if (json !== undefined) {
                patch[field.name] = json;
                if (field.name in this.$changes) {
                    settling[field.name] = this.$changes[field.name];
                }
            }
        }
        sent.json.set(this, patch);
        return patch;
    }

    /** As {@link $whole}, and first fetches what is not here of it. */
    async $wholeWith(sent: Sent): Promise<JsonObject> {
        if (!this.$withOwned().every(one => one.$isWhole || one.$isTemporary)) {
            await this.$model.fetch(this.id);
        }
        return this.$whole(sent);
    }

    /** All of the entity as it is once what was sent is saved, with all of what it owns. */
    $whole(sent: Sent): JsonObject {
        if (!this.$isTemporary && !this.$isWhole) {
            throw new Error(`Not all of ${this.$model.name} ${this.id} is here, and it is no part of what the server has of its `
                + "owner yet, so all of it cannot be sent. Load it before, with `await entity.loadIfNeeded()`");
        }
        const [settling, patch] = [sent.get(this) ?? {}, sent.json.get(this) ?? {}];
        const whole: JsonObject = this.isNew ? {} : {id: this.id};
        for (const field of this.$model.fieldList.slice(1).filter(one => one.limit !== "readOnly")) {
            const {name} = field;
            // Of a new one, all that it has is sent
            const saved = this.isNew ? undefined : this.$server[name];
            if (field.owned) {
                const value = name in settling ? settling[name] : name in patch ? this.$server[name] : saved;
                if (value !== undefined) {
                    whole[name] = Array.isArray(value) ? value.map((child: EntityObject) => child.$whole(sent))
                        : (value as EntityObject | null)?.$whole(sent) ?? null;
                }
            } else if (name in patch) {
                const part = patch[name]!;
                whole[name] = field.many ? field.toJson(settling[name])
                    : field.isMerged && isJsonObject(part) ? merged(saved, part) : part;
            } else if (saved !== undefined) {
                whole[name] = field.toJson(saved);
            }
        }
        return whole;
    }

    /** What a save sends of a field, of which `part` is what the save is of, or undefined when that is nothing. */
    $sentOf(field: Field, part: Scope, scopes: ReadonlyMap<EntityObject, Scope>,
            sent: Sent): Json | undefined {
        const isChange = field.name in this.$changes;
        const value = this.$valueOf(field);
        if (field.many && !this.$isTemporary) {
            return field.owned || part.all ? this.$sentOfList(field, value as EntityObject[], scopes, sent) : undefined;
        }
        if (field.owned) {
            const children = [value as EntityObject | EntityObject[] | null ?? []].flat()
                .map(child => child.$ownedJson(scopes, sent));
            if (!isChange && children.every(child => typeof child !== "object")) {
                return undefined;
            }
            return field.many ? children : children[0] ?? null;
        }
        if (!isChange) {
            return undefined;
        }
        if (field.isMerged && isJsonObject(value)) {
            const changed = changedPlaces(value, this.$serverObject(field));
            const places = changed.filter(keys => part.has(keys));
            // An object without keys is a change where there is none
            const isNewObject = changed.length === 0 && part.all && !isJsonObject(this.$serverValue(field));
            return places.length > 0 || isNewObject ? only(value, places) : undefined;
        }
        return part.all ? field.toJson(value) : undefined;
    }

    /** What was done to a list, and to what is owned in it, or undefined when that is nothing. See {@link ListChanges}. */
    $sentOfList(field: Field, now: readonly EntityObject[], scopes: ReadonlyMap<EntityObject, Scope>, sent: Sent): ListChanges | undefined {
        const isNew = (child: EntityObject) => child.$isTemporary;
        const patches = new Map(field.owned ? now.map(child => [child, child.$patch(scopes, sent)]) : []);
        const changed = now.filter(child => !isNew(child) && Object.keys(patches.get(child) ?? {}).length > 0)
            .map(child => ({id: child.id, ...patches.get(child)}));
        // One that an answer did not tell the id of is in the list and still to be made
        const {added, removed, isArranged} = doneTo((this.$serverValue(field) as EntityObject[]).filter(child => !isNew(child)), now);
        if (!(field.name in this.$changes) && added.length + changed.length === 0) {
            return undefined;
        }
        const places = new Map(added.map((child, index) => [child, {added: index}]));
        return {
            added: field.owned ? added.map(child => isNew(child) ? patches.get(child)! : child.id) : field.toJson(added) as EntityId[],
            changed,
            removed: removed.map(child => child.id),
            ...isArranged && {order: now.map(child => isNew(child) ? places.get(child)! : child.id)},
        };
    }

    /** What stands for a child in the save of its owner: what is sent of it with its id, or only the id. */
    $ownedJson(scopes: ReadonlyMap<EntityObject, Scope>, sent: Sent): Json {
        const patch = this.$patch(scopes, sent);
        if (this.isNew) {
            return patch;
        }
        return Object.keys(patch).length > 0 ? {id: this.id, ...patch} : this.id;
    }

    $ownedChildren(only?: Field): EntityObject[] {
        const {$ownedFields} = this.$model;
        return $ownedFields.length === 0 ? [] : $ownedFields
            .filter(field => !only || field === only)
            .flatMap(field => this.$valueOf(field) as EntityObject | EntityObject[] | null ?? []);
    }
}

/** One step of the order of a list: the field that the server sorts by and the direction. */
export interface Order<T = unknown> {
    readonly field: Field<T>;
    readonly descending: boolean;
}

type Sortable = string | number | boolean | Date | null | undefined;

/** Smallest first. A reference cannot be sorted by; sort by a field of what it refers to: `Ticket.fieldAt("status.ordinal")`. */
export const asc = <T>(field: Field<T, Sortable>): Order<T> => ({field, descending: false});
/** Largest first. */
export const desc = <T>(field: Field<T, Sortable>): Order<T> => ({field, descending: true});

export interface ListOptions<T = unknown> extends ListExtras {
    filter?: Filter;
    /** The first counts most. */
    orderBy?: readonly Order<T>[];
    /**
     * Leaves the rows that have the text in one of the fields. The server puts the rows that match best in `orderBy`
     * first. An empty text leaves every row.
     */
    search?: { text: string; fields: readonly Field<T>[]; orderBy?: readonly Field<T>[] };
    firstRow?: number;
    maxRows?: number;
    /** Worked out from every row that the filter and the search leave, whichever rows the page has. */
    aggregates?: readonly Aggregate<T>[];
}

export interface Page<T> {
    rows: T[];
    /** How many rows there are with those that are not on the page. Undefined where the server does not count them. */
    total: number | undefined;
    /**
     * Fetches the page after this one, of as many rows as this one was asked for unless another number is given. It is
     * not there when there are no more rows. A {@link Query} does it with `loadMore()`.
     */
    more?: (maxRows?: number) => Promise<Page<T>>;
    /** What the server worked out of the aggregates that were asked for. It leaves a sum out of a very long list. */
    aggregates: ReadonlyMap<Aggregate<T>, number>;
}

/** A number that the server works out from every row of a list: `sum(Bill.fields.totalVat)`. */
export interface Aggregate<T = unknown> {
    readonly kind: "sum" | "countDistinct";
    readonly field: Field<T>;
}

export const sum = <T>(field: Field<T, number | null | undefined>): Aggregate<T> => ({kind: "sum", field});
/** How many different values the field has among the rows. Of the id, that is how many rows there are. */
export const countDistinct = <T>(field: Field<T>): Aggregate<T> => ({kind: "countDistinct", field});

/** What the adapter is told of a field of a model. The model that it refers to may be declared later. */
function infoOfOwn(field: Field): ModelField {
    const {many, owned} = field;
    return {
        ...infoOf(field),
        ...field.isRelation && {
            reference: {
                get to() {
                    return field.target.$info;
                }, many, owned,
            },
        },
    };
}

/** What the application gives its adapter with a save, which is all but what every save has. */
function extrasOf({only: _only, throughOwner: _throughOwner, ...extras}: SaveOptions): SaveExtras {
    return extras;
}

type Values = Record<string, unknown>;

/** Finds the one of many that a name in a path stands for, if there is one now. They may be of any model, with any fields. */
type PickOne = (many: readonly (AnyEntity & Record<string, any>)[]) => AnyEntity | undefined;
let pickNamed = (_name: string): PickOne | undefined => undefined;

/**
 * Lets a name in a path that comes from the settings stand for one of many, beside a number, which is its place: as
 * `seats._window.price` for the one that is called "window". The function is given each name that follows a relation to
 * many and is no number. It gives what finds the one, or undefined for a name that is not such a one, as that of a field:
 *
 *     pickInPaths(name => name.startsWith("_") ? many => many.find(one => one.name === name.slice(1)) : undefined);
 *
 * It is set once, before any field is asked for. The adapter is told of such a path, see `pickedAt` of a {@link FieldInfo}.
 */
export function pickInPaths(pick: (name: string) => PickOne | undefined): void {
    pickNamed = pick;
}

/** What a step of a path after a relation to many takes out of them, or undefined when it is not for one of them. */
export const pickIn = (name: string): PickOne | undefined => /^\d+$/.test(name) ? many => many[Number(name)] : pickNamed(name);

/** A copy of a JSON object or list in which the value at the keys is another one. */
function withValue(json: unknown, [key = "", ...rest]: string[], value: Json): Json {
    const inner = rest.length > 0 ? withValue((json as JsonObject | null)?.[key], rest, value) : value;
    if (!Array.isArray(json)) {
        return {...(json as JsonObject | null), [key]: inner};
    }
    if (!/^\d+$/.test(key)) {
        throw new Error(`A list in JSON has its values by their place, as 0, and none at "${key}"`);
    }
    return Array.from({length: Math.max(json.length, Number(key) + 1)}, (_, place) => place === Number(key) ? inner : (json as Json[])[place] ?? null);
}

/** What a path finds behind a reference: one entity, each of many, or none. */
type Found = AnyEntity | AnyEntity[] | null;

/**
 * The access of a field at a path through a reference, to the inner field of what is referred to or to that itself.
 * It is set only through what the entity owns, which is saved with it.
 */
function behindReference(referred: (entity: unknown) => Found, inner: Field | undefined, isOwned: boolean): Access {
    const valueOf = (found: AnyEntity | null) => {
        if (!inner) {
            return found;
        }
        const loaded = found?.loaded;
        return loaded ? inner.get(loaded) : undefined;
    };
    return {
        get(entity) {
            const found = referred(entity);
            return Array.isArray(found) ? found.map(valueOf) : valueOf(found);
        },
        set: isOwned && inner?.isWritable ? (entity, value) => {
            const found = referred(entity);
            if (found && !Array.isArray(found)) {
                inner.set(found, value);
            }
        } : undefined,
    };
}

/** What a field at a path from `holder` is: what the rest of the path is, or else what the holder refers to or keeps. */
function specAtPath(holder: Field, inner: Field | undefined, kind: FieldKind, each: boolean): FieldSpec {
    const spec = inner?.spec ?? (holder.isRelation ? {to: holder.target.name} : kind);
    if (!each) {
        return spec;
    }
    return typeof spec === "object" && "to" in spec ? {to: spec.to, many: true} : "json";
}

/** What a field at a path through the reference `holder` has as its {@link Field.through}. */
function throughReference(holder: Field, inner: Field, referred: (entity: unknown) => AnyEntity | null): Field["through"] {
    const end = inner.through;
    return {
        field: end?.field ?? inner,
        steps: [holder, inner],
        holder: entity => {
            // Asking who holds the value does not fetch anybody: reading the value does
            const referredTo = referred(entity);
            const found = referredTo?.isLoaded ? referredTo : undefined;
            return end && found ? end.holder(found) : found;
        },
    };
}

/** The access of a field at the keys inside a JSON field. The field itself says how its value is written as JSON. */
function insideJson(holder: Field, keys: readonly string[], field: () => Field): Access {
    const within = (whole: unknown) => {
        const json = keys.reduce<unknown>((value, key) =>
            typeof value === "object" && value !== null && Object.hasOwn(value, key) ? (value as Values)[key] : undefined, whole);
        return field().fromJson((json ?? null) as Json);
    };
    return {
        within: holder,
        get: entity => within(holder.get(entity)),
        saved: entity => within(holder.savedValue(entity)),
        set: holder.isWritable ? (entity, value) =>
            holder.set(entity, withValue(holder.get(entity), [...keys], field().toJson(value))) : undefined,
    };
}

type Related = AnyEntity | Ref<AnyEntity>;
/** What a field is declared as when its values are of the type `Value`. A value of an unknown type may be anything. */
type SpecOf<Value> =
    unknown extends Value ? FieldSpec
        : [NonNullable<Value>] extends [Related] ? { to: string; owned?: true }
            : [NonNullable<Value>] extends [readonly Related[]] ? { to: string; many: true; owned?: true }
                : [NonNullable<Value>] extends [string] ? "string"
                    : [NonNullable<Value>] extends [number] ? "number"
                        : [NonNullable<Value>] extends [boolean] ? "boolean"
                            : [NonNullable<Value>] extends [Date] ? "date" | "timestamp"
                                : "json" | { json: "merged" };
type IdSpecOf<T> = IdOf<T> extends number ? { id?: "number" } : { id: "string" };
type PlainSpecsOf<T> = { [K in Exclude<FieldName<T>, "id">]: SpecOf<T[K]> } & IdSpecOf<T>;
/** What is owned is `readonly` in an interface when nothing else is put in its place. It is saved with its owner. */
type LimitedSpecOf<Value> = LimitedSpec<SpecOf<Value>>
    | ([NonNullable<Value>] extends [Related | readonly Related[]] ? SpecOf<Value> & { owned: true } : never);
/**
 * The declaration of every field of an entity of the type `T`. Every model has an id, which is declared only where it
 * is a text. A field that is `readonly` in the interface is declared with {@link readOnly} or {@link setOnCreate}.
 */
type SpecsOf<T> = { [K in Exclude<FieldName<T>, "id">]: K extends WritableName<T> ? SpecOf<T[K]> : LimitedSpecOf<T[K]> }
    & IdSpecOf<T>;

type Same<One, Other> = (<X>() => X extends One ? 1 : 2) extends (<X>() => X extends Other ? 1 : 2) ? true : false;
type WritableName<T> =
    { [K in FieldName<T>]: Same<Pick<T, K>, Readonly<Pick<T, K>>> extends true ? never : K }[FieldName<T>];
/** As {@link SpecsOf}, where a field that could be assigned gives an error that says what is wrong with it. */
type ReadOnlySpecsOf<T> = T extends { save: unknown } ? "a ReadOnlyModel has entities that extend ReadOnlyEntity"
    : PlainSpecsOf<T> & { [K in Exclude<WritableName<T>, "id">]: "this field has to be readonly in the interface" };

/** The names of the fields that an entity of the type `T` has. */
export type FieldName<T> = Exclude<keyof T, Exclude<keyof Entity, "id">> & string;
type FieldsOf<T> = { [K in FieldName<T>]: Field<T, T[K]> };

type Referred<Value> = NonNullable<Value> extends Ref<infer Target> ? Target : never;
type Reached<Value> = [Value] extends [never] ? never : Value | undefined;
type ReachedOfEach<Value> = [Value] extends [never] ? never : (Value | undefined)[];
/** What each one of a relation to many is. */
type EachOf<Many> = Many extends readonly (infer Each)[] ? Each extends Ref<infer Target> ? Target : never : never;
/**
 * The type of the value at a path through references: `status.type`. It is `never` for a path that does not exist.
 * A value behind a reference is undefined until what is referred to is loaded. Behind a relation to many, the value
 * is that of each of them: `ticketResources.resource` is the resources of a ticket.
 */
export type PathValue<T, Path extends string> =
    Path extends FieldName<T> ? T[Path]
        : Path extends `${infer Head}.${infer Rest}`
            ? Head extends FieldName<T>
                ? T[Head] extends readonly unknown[] ? ReachedOfEach<PathValue<EachOf<T[Head]>, Rest>>
                    : Reached<PathValue<Referred<T[Head]>, Rest>>
                : never
            : never;
/** Those of the paths that exist: each one is judged on its own, so one that exists does not carry another. */
type ExistingPath<T, Path extends string> =
    Path extends unknown ? [PathValue<T, Path>] extends [never] ? never : Path : never;

/** Every model by its name, which is how a relation says what it refers to. */
const models = new Map<string, Model>();

/**
 * Does something to an entity. See {@link ReadOnlyModel.action}. It is the type of a method, so that a model of bills is
 * still a model of any entity to the compiler.
 */
export type EntityAction<T, Values, Result> = {
    act(entity: T, ...values: [Values] extends [void] ? [] : [values: Values]): Promise<Result>;
}["act"];

/** The values of an action as they are sent: an entity is its id. */
function sentValue(value: unknown): Json {
    if (value instanceof EntityObject) {
        if (value.isNew) {
            throw new Error(`${value.$model.name} ${value.id} is new, so the server does not know it yet. Save it first`);
        }
        return value.id;
    }
    return value instanceof Date ? value.toISOString() : Array.isArray(value) ? value.map(sentValue)
        : typeof value === "object" && value !== null
            ? Object.fromEntries(Object.entries(value).filter(([, one]) => one !== undefined).map(([key, one]) => [key, sentValue(one)]))
            : value as Json;
}

/** An entity that the server has changed, made or deleted, for {@link ReadOnlyModel.changed}. */
export interface ChangedEntity {
    /** The name of its model. */
    readonly model: string;
    readonly id: EntityId;
}

/** What the server works out the entities of a model from. See {@link ReadOnlyModel.basedOn}. */
export type BasedOn = "anything" | readonly { readonly name: string; readonly revision: Signal<number> }[];

/** The models that are worked out from one of these, and those that are worked out from them in turn. */
function basedOnAny(changed: readonly Model[]): Model[] {
    const reached = new Set<unknown>(changed);
    const found: Model[] = [];
    let before: number;
    do {
        before = found.length;
        models.forEach(model => {
            const {basedOn} = model;
            if (!reached.has(model) && (basedOn === "anything" || basedOn.some(one => reached.has(one)))) {
                reached.add(model);
                found.push(model);
            }
        });
    } while (found.length > before);
    return found;
}

let reportUnknownField = (model: Model, name: string): void => console.warn(`${model.name} has no field ${name}`);

/**
 * Says what happens when the settings name a field that a model does not have, which {@link Model.findFields} leaves
 * out: a warning in the console unless something else is asked for here, as telling whoever sets the application up.
 */
export function onUnknownField(report: (model: Model, name: string) => void): void {
    reportUnknownField = report;
}

/**
 * One kind of entity that is only read here, which is anything that the server sends and that is told apart by an id,
 * stored or worked out: its fields, the path that the adapter finds it by and the identity map that makes sure an entity is one object
 * however many responses mention it. Its entities extend {@link ReadOnlyEntity}, so what would write to them does not
 * compile. What is created, changed and deleted here is a {@link Model}.
 */
export class ReadOnlyModel<T extends AnyEntity = ReadOnlyEntity> {
    readonly name: string;
    readonly path: string;
    readonly fields: FieldsOf<T>;
    readonly fieldList: readonly Field<T>[];
    /** Those of what an entity owns. */
    readonly $ownedFields: readonly Field<T>[];
    /** The field of the id, which every model has. */
    readonly id: Field<T, IdOf<T>>;
    /**
     * What has the lists of the model that are shown, and the entities that are followed, fetched again. It changes
     * when an entity is created or deleted here, when something that the model is based on is saved, and when the
     * application says that the server has others now: see {@link ReadOnlyModel.changed}.
     */
    readonly revision = signal(0);
    /**
     * Counts the saves and deletes of entities of the model, for what the server works out from all of them and is
     * fetched as one, as a document of settings. A list is fetched again on {@link revision}, not on this.
     */
    readonly writes = signal(0);
    /**
     * What the server works out the entities from: the models, or `"anything"` when nothing in particular decides it.
     * They are fetched again when one of those is saved or deleted here or has changed on the server, as they may be
     * others then. Nothing for what the server stores.
     */
    readonly basedOn: BasedOn;
    /**
     * The models that the server adds rows to, removes rows from or changes rows of when one of this model is saved
     * or deleted or has an {@link action} done to it, as what stocks have when stock is moved. Lists of them are fetched
     * again afterwards. It is for what {@link basedOn} of the other model cannot say: two models that change each other, a
     * model that is itself based on more than the other one is, and this model itself, whose lists are not fetched again
     * when an entity that exists is saved, as they have to be where a field decides which rows they have.
     */
    affectsListsOf: readonly { readonly revision: Signal<number> }[] = [];
    readonly #entities = new Map<EntityId, EntityObject>();
    readonly #paths = new Map<string, Field>();
    /** By kind and name: the kind of a value inside JSON is what the one who asks for the field says it is. */
    readonly #pathsInsideJson = new Map<string, Field>();
    readonly #Entity: new () => EntityObject;
    #loading: { ids: Set<EntityId>; done: Promise<void> } | undefined;
    #info: ModelInfo | undefined;
    readonly #asked = new Map<EntityId, Promise<void>>();
    /** What was asked for with {@link #fetch}, so that what is read meanwhile does not ask for the same again. */
    readonly #fetching = new Map<EntityId, Promise<unknown>>();
    /** Those that were asked for as references, and that the server did not have then. */
    readonly #missing = new Set<EntityId>();

    /**
     * The fields are those of the entity: one that is missing, unknown or of another kind than its type is a compile
     * error. What it is based on has no default, since a forgotten one would only show as a page that is out of date.
     */
    constructor(name: string, path: string, fields: ReadOnlySpecsOf<T>, {basedOn}: { basedOn: BasedOn }) {
        if (basedOn !== "anything" && basedOn.some(one => !(one instanceof ReadOnlyModel))) {
            throw new Error(`${name} is based on something that is no model yet: ${JSON.stringify(basedOn.map(one => one?.name))}. `
                + "Declare the models that it is worked out from before it.");
        }
        this.basedOn = basedOn;
        this.name = name;
        this.path = path;
        const model = this as unknown as Model;
        this.fieldList = Object.entries({id: "number", ...fields as object} as Record<string, FieldSpec | LimitedSpec>)
            .map(([fieldName, spec]) => new Field<T>(model, fieldName, spec));
        this.$ownedFields = this.fieldList.filter(field => field.owned);
        this.fields = Object.fromEntries(this.fieldList.map(field => [field.name, field])) as FieldsOf<T>;
        this.id = this.fieldList[0] as Field<T, IdOf<T>>;
        this.#Entity = class extends EntityObject {
        };
        Object.defineProperty(this.#Entity.prototype, "$model", {value: model});
        this.fieldList.filter(field => field.name !== "id").forEach(field =>
            Object.defineProperty(this.#Entity.prototype, field.name, {
                get(this: EntityObject) {
                    return this.$read(field);
                },
                set(this: EntityObject, value: unknown) {
                    this.$write(field, value);
                },
            }));
        models.set(name, model);
    }

    /** Whether the entities are only read. Those of a {@link Model} are not. */
    get isReadOnly(): boolean {
        return true;
    }

    /**
     * For an application that is told by the server what has changed there, by a push or a poll, or that has changed it
     * with a request of its own: has the lists of the models with these names fetched again where they are shown, and those
     * of what is {@link basedOn} them. After a write through a model that is done already. `"everything"` is for
     * when it cannot be known what has. A name without a model is of something that only the server knows, which may
     * still be what a model that is based on `"anything"` was worked out from.
     *
     * Where the server tells which entity it was, `{model: "Bill", id: 7}` says more than `"Bill"`: that one is fetched again
     * too if it is here, also when it is only reached through a reference and in no list. One that the server has no longer
     * {@link ReadOnlyEntity.isDeleted} from then on.
     */
    static changed(what: readonly (string | ChangedEntity)[] | "everything"): void {
        if (what.length === 0) {
            return;
        }
        const named = what === "everything" ? [...models.values()]
            : [...new Set(what.map(one => typeof one === "string" ? one : one.model))].flatMap(name => models.get(name) ?? []);
        const entities = what === "everything" ? [] : [...new Set(what.flatMap(one =>
            typeof one === "object" ? models.get(one.model)?.$outdate(one.id) ?? [] : []))];
        batch(() => [...named, ...basedOnAny(named)].forEach(model => {
            model.revision.update(count => count + 1);
            model.writes.update(count => count + 1);
        }));
        new Set(entities.map(entity => entity.$model)).forEach(model =>
            model.$refetch(entities.filter(entity => entity.$model === model).map(entity => entity.id)));
    }

    /**
     * The server has another one now. What is on its way may have been read before that, so it is taken for older than what is
     * asked for from here on. Gives the one to fetch for it, if it is here or somebody waits for it.
     */
    $outdate(id: EntityId): EntityObject | undefined {
        const isAsked = this.#asked.has(this.#checked(id)) || this.#fetching.has(id);
        const entity = this.#entities.get(id) ?? (isAsked ? this.#entity(id) : undefined);
        if (!entity || entity.$isDeleted || !(entity.$isLoaded || isAsked)) {
            return undefined;
        }
        const asked = entity.$asked;
        savesAnswered++;
        [entity, asked].forEach(one => one.$savedAt = savesAnswered);
        asked.$model.$askAgain(asked.id);
        return asked;
    }

    /** Has the entity asked for again by the next one who needs it, whatever was asked for before. */
    $askAgain(id: EntityId): void {
        this.#fetching.delete(id);
        // One that is to be asked for in this tick is not on its way yet
        if (!this.#loading?.ids.has(id)) {
            this.#asked.delete(id);
        }
    }

    /** Fetches the entities again, at once, but for those that have been asked for since. */
    $refetch(ids: readonly EntityId[]): void {
        const wanted = ids.filter(id => !this.#fetching.has(id) && !this.#loading?.ids.has(id)) as IdOf<T>[];
        if (wanted.length > 0) {
            this.#fetch(wanted).catch((error: unknown) => loadFailed(error, `${this.name} ${wanted.join(", ")}`));
        }
    }

    /** As {@link #get}, and what is read meanwhile does not ask for the same again. */
    async #fetch(ids: readonly IdOf<T>[]): Promise<T[]> {
        const fetching = this.#get(ids);
        ids.forEach(id => this.#fetching.set(id, fetching));
        return fetching.finally(() => ids.filter(id => this.#fetching.get(id) === fetching).forEach(id => this.#fetching.delete(id)));
    }

    /**
     * The entities that the server changes when one of this model is saved or deleted or has an {@link action} done to
     * it, as a bill when it is paid. They are fetched again before that is done.
     */
    affects?(entity: T): readonly (Ref<AnyEntity> | null | undefined)[];

    /**
     * Something that the server does to one entity and that is no change of its fields, as sending a bill or moving
     * something up in a queue. It is declared once, next to the model, and called with the entity:
     *
     *     export const sendBill = Bill.action<{ to: string }>("send");
     *     await sendBill(bill, {to: "jane@example.com"});
     *
     * The adapter is given the name. The answer is the entity as it is afterwards, or with `gives` one of another kind
     * or another one of the same, as the credit note of a bill. It takes its turn with the saves of the entity and does
     * not save what is changed in it, and the lists of the model are fetched again, as are those of the model that it
     * `gives`. What only sets what the user chose is a save, and what makes something is `create(…).save()`.
     */
    action<Values extends object | void = void>(name: string): EntityAction<T, Values, T>;
    action<Result extends AnyEntity, Values extends object | void = void>(name: string, options: { gives: ReadOnlyModel<Result> }):
        EntityAction<T, Values, Result>;
    action(name: string, {gives}: { gives?: unknown } = {}): (entity: T, values?: object) => Promise<never> {
        return (entity, values) => (entity as unknown as EntityObject)
            .$act(name, sentValue(values ?? {}) as JsonObject, gives as Model | undefined) as Promise<never>;
    }

    static named(name: string): Model {
        const model = models.get(name);
        if (!model) {
            throw new Error(`There is no model called ${name}`);
        }
        return model;
    }

    /**
     * The field at a path that is written in the code, through references: `status.type`, or through a relation to
     * many for the value of each (`ticketResources.resource`), which a filter compares with one. A path that does not
     * exist is a compile error. For a name that comes from the settings, see {@link findField}.
     */
    fieldAt<Path extends string>(path: Path & ExistingPath<T, Path>): Field<T, PathValue<T, Path>> {
        return this.#existing(path) as Field<T, PathValue<T, Path>>;
    }

    /**
     * As {@link fieldAt} for several fields, as those of a form: `Menu.fieldsAt("name", "text", "role")`. A name or a
     * path that does not exist is a compile error.
     */
    fieldsAt<Path extends string = never>(...paths: (FieldName<T> | (Path & ExistingPath<T, Path>))[]): Field<T>[] {
        return paths.map(path => this.#existing(path));
    }

    #existing(path: string): Field<T> {
        const field = this.findField(path);
        if (!field) {
            throw new Error(`${this.name} has no field ${path}`);
        }
        return field;
    }

    /**
     * The field of a name that is not known until the program runs, as the columns that a list is set up with, or
     * undefined when the model has no such field. Besides a field of the model it can be a dotted path: a value inside
     * a JSON field (`extraFields.color`, of the given kind) or a field of an entity that this one refers to
     * (`customer.name`). Where it refers to many, the field has the value of each (`children.title`), or of one that the
     * path says by its place (`children.0.customer`) or in a way of the application, see {@link pickInPaths}.
     *
     * A name gives the same field every time. Only a value inside JSON is of the kind that is asked for, as nothing
     * else says what it is, so there the same name and kind give the same field: one that asks for a text does not
     * decide what another that asks for a date gets.
     */
    findField(name: string, kind: FieldKind = "string"): Field<T> | undefined {
        const known = (this.fields as Record<string, Field | undefined>)[name] ?? this.#paths.get(name)
            ?? this.#pathsInsideJson.get(`${kind} ${name}`);
        return (known ?? this.#pathNamed(name, kind)) as Field<T> | undefined;
    }

    /**
     * As {@link findField} for several names that come from the settings. A name that the model has no field for is
     * left out, so that a list or a form which is set up wrong still has the rest, and told to {@link onUnknownField}.
     * Names that are written in the code go to {@link fieldsAt}, where a wrong one does not compile.
     */
    findFields(names: readonly string[]): Field<T>[] {
        return names.flatMap(name => {
            const field = this.findField(name);
            if (!field) {
                reportUnknownField(this as unknown as Model, name);
            }
            return field ?? [];
        });
    }

    /**
     * A field that the server does not have: what an entity has for it is worked out from the entity. The model has
     * it under its name, for {@link findField}.
     */
    derive<Value>(name: string, spec: FieldSpec, get: (entity: T) => Value): Field<T, Value> {
        const field = new Field<T, Value>(this as unknown as Model, name, spec, {get: get as (entity: unknown) => unknown});
        this.#paths.set(name, field);
        return field;
    }

    /**
     * A field that the server filters and sorts the rows by but does not send with them, such as the year of the
     * ticket that a row of a report comes from: `ge(Production.serverField("ticket.date", "date"), start)`. Its value
     * cannot be read from an entity.
     */
    serverField<Kind extends FieldKind>(name: string, kind: Kind): Field<T, ValueOfKind<Kind> | null> {
        const field = new Field<T, ValueOfKind<Kind> | null>(this as unknown as Model, name, kind, {
            get: () => {
                throw new Error(`${this.name}.${name} is only for filters and orders: the server does not send it`);
            },
        });
        this.#paths.set(name, field);
        return field;
    }

    /**
     * The values of the fields of an entity as a plain object, without its id and what only the server sets: for making another one like it
     * (`create({...valuesOf(entity), name})`) or for an object that has some of its values replaced.
     */
    valuesOf(entity: T): Partial<T> {
        return Object.fromEntries(this.fieldList.filter(field => field !== this.id && field.limit !== "readOnly")
            .map(field => [field.name, field.get(entity)])) as Partial<T>;
    }

    /**
     * Takes an entity as the server sent it, as a row or as an id, and returns its one object. What a row leaves out is not
     * known, and is fetched when it is read: a field without a value is null in it.
     */
    ingest(json: Json): T {
        return this.$take(json, false);
    }

    /** As {@link ingest}. What a row leaves out has no value when it is `isWhole`. */
    $take(json: Json, isWhole: boolean): T {
        if (typeof json === "number" || typeof json === "string") {
            return this.#entity(this.#checked(json)) as unknown as T;
        }
        const object = json as JsonObject;
        const {id} = object;
        if (this.isReadOnly && (id === null || id === undefined)) {
            throw new Error(`The server sent a ${this.name} without an id: ${JSON.stringify(json).slice(0, 200)}. Give it one `
                + "that is the same in the next answer, or do not make a model of it.");
        }
        const entity = id === null || id === undefined ? this.$newEntity() : this.#entity(this.#checked(id));
        if (this.#missing.size > 0 && this.#missing.delete(entity.$server.id as EntityId)) {
            // It is there by now, so what is missing of it can be asked for
            this.#asked.delete(entity.$server.id as EntityId);
        }
        entity.$apply(object, isWhole || entity.$isTemporary);
        return entity as unknown as T;
    }

    /** The entity with this id, if anything has mentioned it. */
    peek(id: IdOf<T>): T | undefined {
        return this.#entities.get(id) as T | undefined;
    }

    /**
     * The entity with the id that the function gives, kept up to date while the owner is shown: what a {@link Query} is
     * for a list. The function follows what it reads, and gives undefined while there is nothing to fetch yet.
     * `const nation = Nation.follow(() => id, page)`, and in a function `nation.value?.name`.
     */
    follow(id: () => IdOf<T> | undefined, owner: { effect(body: () => unknown): unknown }, keepingUp?: KeepingUp): Followed<T> {
        return new Followed(this, id, owner, keepingUp);
    }

    /** Asks the server for the entity once, also when it is loaded already. To keep it up to date, see {@link follow}. */
    async fetch(id: IdOf<T>): Promise<T> {
        if (!this.$isId(id)) {
            throw new Error(`${JSON.stringify(id)} (${typeof id}) is not the id of a ${this.name}, whose ids are `
                + `${this.#hasTextIds ? "texts" : "numbers"}. What stands in an address is always a text.`);
        }
        const [entity] = await this.#fetch([id]);
        if (!entity) {
            throw new NotFoundError(`There is no ${this.name} ${id}`);
        }
        return entity;
    }

    /** Fetches the entity, which may be gone. Whether the server has it. */
    async $refresh(id: EntityId): Promise<boolean> {
        return (await this.#get([id as IdOf<T>])).length > 0;
    }

    async #get(ids: readonly IdOf<T>[]): Promise<T[]> {
        const askedAt = savesAnswered;
        const rows = await server.get(this.$info, ids);
        return takingIn(askedAt, () => batch(() => {
            const entities = rows.map(row => this.$take(row, true));
            const there = new Set<EntityId>(rows.map(row => row.id));
            ids.filter(id => !there.has(id)).forEach(id => this.#entities.get(id)?.$leave());
            return entities;
        }));
    }

    /** Asks the server for a list once. To keep one up to date, see {@link Query}. */
    async list(options: ListOptions<T> = {}): Promise<Page<T>> {
        const {filter, firstRow, maxRows, aggregates = []} = options;
        if (filter?.isNone) {
            return {rows: [], total: 0, aggregates: new Map()};
        }
        const from = firstRow === undefined ? {} : {firstRow};
        return this.#page(this.$request(options), from, maxRows, aggregates);
    }

    /** What the adapter is asked for by the options, but for which part of the list it is. */
    $request({filter, orderBy = [], search, firstRow: _firstRow, maxRows: _maxRows, aggregates: _aggregates, ...extras}: ListOptions<T>):
        Omit<ListRequest, "aggregates"> {
        return {
            ...filter?.condition && {filter: filter.condition},
            orderBy: orderBy.map(({field, descending}) => ({field: infoOf(field), descending})),
            ...search?.text && {
                search: {text: search.text, fields: search.fields.map(infoOf), orderBy: (search.orderBy ?? []).map(infoOf)},
            },
            extras,
        };
    }

    /** The rows from a place in the list on. A server that gives fewer at once than are wanted is asked for the rest. */
    async #page(request: Omit<ListRequest, "aggregates">, from: Pick<ListRequest, "firstRow" | "after">, maxRows: number | undefined,
        aggregates: readonly Aggregate<T>[]): Promise<Page<T>> {
        const askedAt = savesAnswered;
        const answer = await server.list(this.$info, {
            ...request, ...from,
            ...maxRows !== undefined && {maxRows},
            aggregates: aggregates.map(({kind, field}) => ({kind, field: infoOf(field)})),
        });
        const listed = takingIn(askedAt, () => batch(() => answer.rows.map(row => this.ingest(row))));
        const rows = await this.#withoutMissing(listed);
        const {total, next} = answer;
        const reached = (from.firstRow ?? 0) + listed.length;
        // Where a list is only counted, an answer without rows is at its end, whatever the count says
        const following = next !== undefined ? {after: next}
            : !("next" in answer) && listed.length > 0 && reached < total! ? {firstRow: reached} : undefined;
        const page: Page<T> = {
            rows, total,
            aggregates: new Map(aggregates.flatMap((aggregate, index) => {
                const result = answer.aggregates?.[index];
                return result === undefined ? [] : [[aggregate, result] as const];
            })),
        };
        if (!following) {
            return page;
        }
        if (maxRows !== undefined && listed.length < maxRows) {
            const rest = await this.#page(request, following, maxRows - listed.length, []);
            // A row that moved down the list on the way is in both
            const more = rest.more;
            return {
                ...page, total: rest.total ?? total, rows: [...new Set([...rows, ...rest.rows])],
                ...more && {more: (wanted = maxRows) => more(wanted)},
            };
        }
        return {...page, more: (wanted = maxRows) => this.#page(request, following, wanted, [])};
    }

    /** Fetches the entities of a list that only their ids are known of, and leaves out those that the server does not have. */
    async #withoutMissing(listed: T[]): Promise<T[]> {
        const unknown = (listed as unknown as EntityObject[]).filter(entity => !entity.$isLoaded);
        if (unknown.length === 0) {
            return listed;
        }
        // The server has said once of some that there is none, and now that they are in the list
        const missing = unknown.filter(entity => this.#missing.has(entity.id));
        missing.forEach(entity => {
            this.#missing.delete(entity.id);
            this.#asked.delete(entity.id);
        });
        await Promise.all(unknown.map(entity => this.$fetchWithOthers(entity)));
        return listed.filter(entity => (entity as unknown as EntityObject).$isLoaded);
    }

    /** Fetches a referenced entity. The references asked for in the same tick are fetched in one request. */
    $fetchWithOthers(entity: EntityObject): Promise<void> {
        // One that is on its way is not asked for again, and neither is one that the server did not have
        const id = entity.$server.id as EntityId;
        const asked = this.#asked.get(id);
        if (asked) {
            return asked;
        }
        if (!this.#loading) {
            const ids = new Set<EntityId>();
            const done = Promise.resolve().then(async () => {
                this.#loading = undefined;
                const others = [...ids].filter(one => !this.#fetching.has(one)) as IdOf<T>[];
                try {
                    await Promise.all([others.length > 0 && this.#get(others), ...[...ids].map(one => this.#fetching.get(one))]);
                } catch (error) {
                    ids.forEach(id => this.#asked.delete(id));
                    throw error;
                }
                ids.forEach(id => this.#entities.get(id)?.$isLoaded ? this.#asked.delete(id) : this.#missing.add(id));
            });
            this.#loading = {ids, done};
        }
        this.#loading.ids.add(id);
        this.#asked.set(id, this.#loading.done);
        return this.#loading.done;
    }

    /** `sent` has the changes that the save sent, of the entity and of the children it owns. */
    $applySaved(entity: EntityObject, json: JsonObject, sent = new Sent()): void {
        try {
            batch(() => {
                this.#keep(entity, json, sent);
                savesAnswered++;
                [entity, ...sent.keys()].forEach(written => written.$savedAt = savesAnswered);
                // One that the answer does not tell the id of is as unsaved as before
                sent.forEach((changes, changed) => changed.isNew || changed.$settle(changes, sent.json.get(changed) ?? {}));
                entity.$apply(json, false);
            });
        } catch (error) {
            // The server has saved: an effect that fails on the saved values does not make the save a failed one
            console.error(error);
        }
    }

    /** Makes the field at a dotted path, and keeps it for the next one who asks. */
    #pathNamed(name: string, kind: FieldKind): Field | undefined {
        const fields = this.fields as Record<string, Field | undefined>;
        const [head = "", ...keys] = name.split(".");
        const holder = fields[head];
        if (!holder || keys.length === 0 || !(holder.isRelation || holder.kind === "json")) {
            return undefined;
        }
        const pick = holder.many && keys.length > 0 ? pickIn(keys[0]!) : undefined;
        if (pick) {
            keys.shift();
        }
        const rest = keys.join(".");
        const inner = holder.isRelation && rest ? holder.target.findField(rest, kind) : undefined;
        if (holder.isRelation && rest && !inner) {
            return undefined;
        }
        const each = holder.many && pick === undefined;
        const spec = specAtPath(holder, inner, kind, each);
        const referred = (entity: unknown): Found =>
            pick ? pick(holder.get(entity) as AnyEntity[]) ?? null : holder.get(entity) as Found;
        const field: Field = holder.isRelation
            ? new Field(this as unknown as Model, name, spec, behindReference(referred, inner, holder.owned && !each),
                [holder.name, ...inner?.names ?? []])
            : new Field(this as unknown as Model, name, spec, insideJson(holder, keys, () => field),
                holder.isMerged ? [holder.name, ...keys] : [holder.name]);
        if (inner) {
            field.kindOfOne = inner.kindOfOne;
        }
        if (inner && !each) {
            field.through = throughReference(holder, inner, referred as (entity: unknown) => AnyEntity | null);
        }
        const endsInsideJson = inner ? holder.target.#pathsInsideJson.get(`${kind} ${rest}`) === inner : !holder.isRelation;
        if (endsInsideJson) {
            this.#pathsInsideJson.set(`${kind} ${name}`, field);
        } else {
            this.#paths.set(name, field);
        }
        return field;
    }

    /**
     * Gives a saved entity the id of the server, and so the new children that were sent with it, at any depth: they
     * stay the objects that the page works with, and keep what was changed in them while the save was on its way.
     */
    #keep(entity: EntityObject, json: JsonObject, sent: Sent): void {
        if (json.id !== null && json.id !== undefined && json.id !== entity.id) {
            const id = this.#checked(json.id);
            this.#entities.delete(entity.id);
            entity.$server.id = id;
            entity.$isTemporary = false;
            // What the answer does not have of it may have been worked out by the server, but not what it was made with
            entity.$isWhole = false;
            this.fieldList.filter(field => field.isMerged && field.name in entity.$changes).forEach(field => entity.$server[field.name] = null);
            this.#entities.set(id, entity);
            entity.$changed(["id"]);
        }
        this.fieldList.filter(field => field.owned && field.name in json).forEach(field => {
            const target = field.target as Model;
            const rows = [json[field.name]].flat().filter((item): item is Row => isJsonObject(item)
                && ["number", "string"].includes(typeof item.id));
            // What was sent, as one may have been taken out of the list again since
            const list = sent.get(entity)?.[field.name] as EntityObject | EntityObject[] | null | undefined ?? entity.$ownedChildren(field);
            const children = [list].flat().filter(child => sent.has(child));
            const made = children.filter(child => child.$isTemporary);
            const arrived = target.#madeOf(made, rows.filter(row => sent.mayHaveMade(target.#entities.get(row.id))), sent);
            const known = new Map(rows.map(row => [row.id, row]));
            children.forEach(child => {
                const row = child.$isTemporary ? arrived.get(child) : known.get(child.id);
                if (row) {
                    target.#keep(child, row, sent);
                }
            });
        });
    }

    /**
     * Which row was made of which new entity, of the rows that were not known here when it was sent. The server makes them
     * in the order they were sent, so that is by rising id. Ids that are texts say nothing of an order, so there it is the order of
     * the answer. When there are more rows, somebody else has made some: each entity then has the row with the values
     * that were sent, and of several such the last, as what others made was there before. With fewer rows than entities
     * nothing says which one is missing.
     */
    #madeOf(entities: readonly EntityObject[], rows: readonly Row[], sent: Sent): Map<EntityObject, Row> {
        const sorted = [...rows].sort((one, other) => this.#hasTextIds ? 0 : Number(one.id) - Number(other.id));
        const made = new Map<EntityObject, Row>();
        if (sorted.length < entities.length) {
            return made;
        }
        let end = sorted.length;
        for (let index = entities.length - 1; index >= 0; index--) {
            const entity = entities[index]!;
            // As many rows as there are entities before this one are left to those
            const differences = sorted.slice(index, end).map(row => this.#differences(sent.json.get(entity)!, row));
            end = index + differences.lastIndexOf(Math.min(...differences));
            made.set(entity, sorted[end]!);
        }
        return made;
    }

    /** How many of the values that were sent the row has not. */
    #differences(values: JsonObject, row: Row): number {
        const idOf = (value: Json | undefined) => isJsonObject(value) ? value.id : value ?? null;
        return this.fieldList.filter(field => {
            if (!(field.name in values) || field.owned || field.many) {
                return false;
            }
            const [value, other] = [values[field.name]!, row[field.name] ?? null];
            return field.isRelation ? idOf(value) !== idOf(other)
                : !sameValue(field.fromJson(value), field.fromJson(other), field.kind === "json");
        }).length;
    }

    get #hasTextIds(): boolean {
        return this.id.kind === "string";
    }

    /** What the adapter is told of the model. */
    get $info(): ModelInfo {
        return this.#info ??= {name: this.name, path: this.path, fields: this.fieldList.map(infoOfOwn)};
    }

    /** Whether an entity can have this id. `Number("abc")` is no id, and neither is an empty text. */
    $isId(id: unknown): id is IdOf<T> {
        return this.#hasTextIds ? typeof id === "string" && id !== "" : typeof id === "number" && !Number.isNaN(id);
    }

    /** An id of the other kind would never be found again, and every answer would make another entity of it. */
    #checked(id: Json): EntityId {
        if (typeof id !== (this.#hasTextIds ? "string" : "number")) {
            throw new Error(`The server sent ${JSON.stringify(id)} as the id of a ${this.name}, whose ids are declared `
                + `as ${this.#hasTextIds ? "texts" : "numbers"}. A model has texts as ids when its entity extends `
                + "Entity<string> or ReadOnlyEntity<string> and its fields have `id: \"string\"`.");
        }
        return id as EntityId;
    }

    /** One that the server does not know yet, under an id that is made up here. */
    $newEntity(): EntityObject {
        const number = --lastTemporaryId;
        const entity = this.#entity(this.#hasTextIds ? `new:${number}` : number);
        entity.$isTemporary = true;
        entity.$isWhole = true;
        return entity;
    }

    #entity(id: EntityId): EntityObject {
        let entity = this.#entities.get(id);
        if (!entity) {
            entity = new this.#Entity();
            entity.$server.id = id;
            this.#entities.set(id, entity);
        }
        return entity;
    }
}

/**
 * One kind of entity that is created, changed and deleted here as well as read, whatever rules the server has for that
 * and whatever else changes with it. A field that only the server sets is declared with {@link readOnly}, and what is
 * done to an entity beside that is an {@link ReadOnlyModel.action}. What the server only works out is a
 * {@link ReadOnlyModel}.
 */
export class Model<T extends Entity<EntityId> = Entity> extends ReadOnlyModel<T> {
    /**
     * The fields are those of the entity: one that is missing, unknown or of another kind than its type is a compile error.
     * Most of what is written is only what is stored, and so based on nothing. {@link basedOn} is for one that has
     * something in it too that the server works out, as an account that has settings and a balance.
     */
    constructor(name: string, path: string, fields: SpecsOf<T>, {basedOn = []}: { basedOn?: BasedOn } = {}) {
        super(name, path, fields as never, {basedOn});
    }

    override get isReadOnly(): boolean {
        return false;
    }

    /**
     * Runs before an entity of this model is saved, on its own or with its owner, for putting its values in order.
     * A save may be of some fields only: the hook asks `saving` whether a field is sent, and has to add a field that
     * it changes and that the save is not of, or exclude it. Changing such a field without saying so is an error. After
     * the hook has waited for something it is not noticed, as the user may have changed the field meanwhile.
     */
    beforeSave?(entity: T, saving: Saving<T>): void | Promise<void>;

    /**
     * A new entity that the server does not know yet. Its relations to many are empty lists, as their type has no
     * room for a missing one, and a list that stays empty is not sent when the entity is saved.
     */
    create(values: Partial<T> = {}): T {
        const entity = this.$newEntity();
        entity.$isLoaded = true;
        this.fieldList.filter(field => field.many).forEach(field => entity.$server[field.name] = []);
        Object.assign(entity, values);
        return entity as unknown as T;
    }

    /**
     * A new entity with the values of another one, but for what only the server sets and the fields that are named, which
     * are left out of what it owns as well: `Bill.copy(bill, ["number"])`. What the entity owns is copied in the same way, as nothing has two
     * owners, and what it refers to is the same for both.
     */
    copy(entity: T, except: readonly string[] = []): T {
        const copied = (field: Field, value: unknown): unknown => {
            if (!field.owned || value === null || value === undefined) {
                return value;
            }
            const copyOf = (owned: Entity) => field.target.copy(owned, except);
            return Array.isArray(value) ? value.map(copyOf) : copyOf(value as Entity);
        };
        return this.create(Object.fromEntries(this.fieldList
            .filter(field => field !== this.id && field.limit !== "readOnly" && !except.includes(field.name))
            .map(field => [field.name, copied(field, field.get(entity))])) as Partial<T>);
    }
}
