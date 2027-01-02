import {untracked} from "../core/signals.ts";
import type {ListExtras, SaveExtras} from "./extras.ts";
import type {Json, JsonObject} from "./json.ts";
import type {EntityId, FieldKind} from "./model.ts";

/** A field as the adapter is told of it. */
export interface FieldInfo {
    /** The name of the field, or the path to it through references: `customer.name`. */
    readonly name: string;
    /** How its values are written, see {@link Row}. */
    readonly kind: FieldKind | "relation";
    /**
     * Where the path goes through what there are many of, or ends there: `["items"]` for `items.price`. A condition then
     * asks whether one of them fits. Left out where there is one value.
     */
    readonly manyAt?: readonly string[];
    /**
     * Where the path takes one of many, by its place or by a name that the application has given a meaning with `pickInPaths`:
     * `["items.0"]` for `items.0.price`. It comes from the settings of an application. A server that does not know such a path
     * is not to be asked with it.
     */
    readonly pickedAt?: readonly string[];
}

/** A field of a model itself, which may refer to entities of a model. */
export interface ModelField extends FieldInfo {
    readonly reference?: {
        /** The model of what is referred to. */
        readonly to: ModelInfo;
        readonly many: boolean;
        /** Whether that is saved with this entity and has no other owner. */
        readonly owned: boolean;
    };
}

/** What the adapter is told of the model that something is asked of. */
export interface ModelInfo {
    readonly name: string;
    /** What the model was declared with. JuiS makes nothing of it: it is for the adapter to find the entities by. */
    readonly path: string;
    /** Its own fields, of which the first is the id. */
    readonly fields: readonly ModelField[];
}

/**
 * An entity as the adapter gives it: its id and its fields by their names. What it means that a field is left out is
 * for the adapter to say, see {@link Adapter.absentFields}. JuiS and the adapter write values in one way, in both directions:
 *
 * - `date`: `"2026-12-31"`, a day without a time;
 * - `timestamp`: ISO 8601, `"2026-12-31T20:00:00.000Z"`;
 * - `relation`: the id of what is referred to, or it as a row, and a list of those where there are many;
 * - `string`, `number`, `boolean` and `json`: as they are;
 * - no value: `null`.
 *
 * An adapter whose server writes them in another way converts them, by the kinds of the fields.
 */
export type Row = JsonObject & { id: EntityId };

/**
 * What a save changes in a list, of what an entity owns or refers to. It is in `changes` in the place of the list, and has
 * nothing of what was not changed: others may have added to the list, or moved or removed what is in it. It is plain JSON,
 * so a server may be sent it as it is, and an adapter reads it with `changes.items as ListChanges`.
 */
export type ListChanges = {
    /**
     * What is in the list from now on, in this order. What is owned and new is an object of its values without an id, as
     * in `create`, and its own lists are lists there. What the server has already is its id alone, as in a list of what the
     * entity refers to, and an owned one that was in the list of another entity.
     */
    added: (JsonObject | EntityId)[];
    /** The id of each owned one that was changed, and its changes, as in `changes`. Empty for what is referred to. */
    changed: Row[];
    /** What is in the list no longer. What is owned has no other place, so it is deleted. One that is gone already is no error. */
    removed: EntityId[];
    /**
     * Every one that the user sees in the list, in their order, and `{added: 0}` for the first of `added` where it has no id.
     * It is there when one was moved, or added in another place than last. Without it, those that are in the list stay as
     * they are and the added ones come last. One that is missing from it was added by somebody else. JuiS shows such a one
     * after the one that it came after, until the answer says where it is.
     */
    order?: (EntityId | { added: number })[];
};

/** A value that a field is compared with, written as in a {@link Row}. */
export type ConditionValue = string | number | boolean | null;
export type Comparison = "=" | "!=" | "<" | "<=" | ">" | ">=";

/**
 * Which rows are asked for. What is compared with a reference is the id of what it refers to: the field is then
 * `customer.id`. Whether there is a reference at all is a comparison of `customer` with null. A field with many values
 * fits when one of them does.
 *
 * What has no value fits no comparison but the one with null, not even `!=`, as in SQL: books that are not by Jane are
 * by somebody.
 */
export type Condition =
    /** The rows that fit all of the conditions, of which there are two or more. */
    | { readonly kind: "every"; readonly of: readonly Condition[] }
    /** The rows that fit at least one of the conditions, of which there are two or more. */
    | { readonly kind: "some"; readonly of: readonly Condition[] }
    /** With null, only `=` and `!=`: whether there is a value. */
    | { readonly kind: "compare"; readonly field: FieldInfo; readonly operator: Comparison; readonly value: ConditionValue }
    | { readonly kind: "compareFields"; readonly field: FieldInfo; readonly operator: Comparison; readonly other: FieldInfo }
    /** Equal to one of the values, of which there is at least one. Null among them is for having no value. */
    | { readonly kind: "in"; readonly field: FieldInfo; readonly values: readonly ConditionValue[] }
    /** Has the text in it, in capitals or not. */
    | { readonly kind: "contains"; readonly field: FieldInfo; readonly value: string | number }
    /** A date in that month of any year, where January is 1. */
    | { readonly kind: "month"; readonly field: FieldInfo; readonly value: number }
    /** A date on that day of any month. */
    | { readonly kind: "day"; readonly field: FieldInfo; readonly value: number }
    /**
     * One of the many that the field has fits all of `of`, whose fields are those of that one: `price` and not `items.price`.
     * Two comparisons of `items.price` and `items.text` in an `every` may be fitted by two of them.
     */
    | { readonly kind: "any"; readonly field: FieldInfo; readonly of: Condition };

export interface ListRequest {
    /** Left out for every row. */
    readonly filter?: Condition;
    /** The first counts most. Empty for the order that the server likes. */
    readonly orderBy: readonly { readonly field: FieldInfo; readonly descending: boolean }[];
    /** The rows that have the text in one of the fields, first those that match best in the fields of `orderBy`. */
    readonly search?: { readonly text: string; readonly fields: readonly FieldInfo[]; readonly orderBy: readonly FieldInfo[] };
    /** How many rows to leave out at the start. */
    readonly firstRow?: number;
    /** For the rows that follow an answer, what that answer had in `next`. All else is as it was for that answer. */
    readonly after?: string;
    /** Left out for as many as the server gives at once. An answer may have fewer than that: the rest is asked for then. */
    readonly maxRows?: number;
    /**
     * Worked out from every row that the filter and the search leave, whichever rows are asked for. `countDistinct` is how
     * many different values the field has among them.
     */
    readonly aggregates: readonly { readonly kind: "sum" | "countDistinct"; readonly field: FieldInfo }[];
    /** What the application added to {@link ListExtras}. */
    readonly extras: ListExtras;
}

/** What a list says of the rows that are not in it: how many there are of all, or where the next ones are, or both. */
export type ListAnswer = ListedRows & (
    { total: number; next?: string | undefined } | { total?: undefined; next: string | undefined });

interface ListedRows {
    /**
     * In the place of a row there may be its id alone, which says that the entity is in the list and nothing else of it.
     * An entity that is here, or that is a whole row elsewhere in the answer, is then shown as it is known. JuiS asks
     * `get` for the others, and leaves out those that do not exist.
     */
    rows: readonly (Row | EntityId)[];
    /** How many rows the filter and the search leave, also those that are not in `rows`. Not every server counts them. */
    total?: number | undefined;
    /**
     * Where the rows after these are, as a cursor or an address: only the adapter reads it, and gets it back in `after`.
     * Undefined when there are no more. An adapter that never gives it is asked for them by `firstRow`, up to `total`.
     */
    next?: string | undefined;
    /** One for each that was asked for, in that order, and undefined for one that the server did not work out. */
    aggregates?: readonly (number | undefined)[];
}

/**
 * Everything between the application and its server: where it is, how it is asked, and what its answers mean. The
 * application gives one with {@link connect}. JuiS makes no request itself.
 *
 * What fails is thrown as an `Error` whose message can be shown to the user. Trying again is for the adapter to
 * decide, and what writes must not be sent twice unless the server takes it so. Nothing follows the signals that an
 * adapter reads.
 */
export interface Adapter {
    /**
     * What it says that a row has no value for a field of its model. `"empty"` is for a server that leaves out what has no
     * value: the field is then empty, whatever was known. `"unsent"` is for one that writes null for that, and leaves
     * out what it did not send: the field stays as it is. With the wrong one, a value that was cleared on the server
     * would still be shown, or one that is there would not. It holds for the row and what it owns, not for a row in the
     * place of a reference, of which often only some fields are given.
     *
     * JuiS remembers which fields have not come, and asks `get` for the entity when one of them is read. So a list may
     * leave out what only the page of an entity shows.
     */
    readonly absentFields: "empty" | "unsent";

    /** All of the request holds for the answer. What the server cannot do is an error, never left out in silence. */
    list(model: ModelInfo, request: ListRequest): Promise<ListAnswer>;

    /**
     * The entities with the ids, of which there is at least one and none is there twice. They come in any order, and
     * one that does not exist is left out: that is no error. A row has all that the server has of it, so a field that is
     * missing in it has no value and is not asked for again.
     */
    get(model: ModelInfo, ids: readonly EntityId[]): Promise<readonly Row[]>;

    /**
     * Makes an entity of the values, which are all that are set, and gives it as the server has it, with its id. What
     * it owns is in it as objects without an id. A list that is empty is not in it.
     */
    create?(model: ModelInfo, values: JsonObject, extras: SaveExtras): Promise<Row>;

    /**
     * Changes what is in `changes` and nothing else, and gives the entity as the server has it afterwards. Of a list, it
     * has what was done to it, as {@link ListChanges}. Of the only one of its kind that it owns, it has the id with the
     * changes, an object without an id for a new one, the id alone for another one that is there already, or null. Of a merged
     * JSON field it has a JSON Merge Patch (RFC 7396): the keys that changed, at any depth, with null for one that was taken
     * away. It is empty when the application saves for the sake of the extras.
     *
     * The new ones in a list are known again in the answer by their order: by rising id where ids are numbers, and
     * otherwise as they are listed. Where the answer has one that somebody else added too, they are known by their values.
     *
     * `await whole()` gives all of the entity as it is to be, for a server that puts one in the place of another, or that takes
     * a list only as a whole, as JSON Merge Patch does: each field, with what this save changes in it, and everything that it
     * owns as an object with all of its fields. What is not here of it is fetched before. What is changed and not in this save
     * is not in it. What others added to a list in the meantime is not in it either, and such a server then deletes it.
     */
    change?(model: ModelInfo, id: EntityId, changes: JsonObject, extras: SaveExtras, whole: () => Promise<JsonObject>): Promise<Row>;

    /** Done when the entity is gone, also if it was gone already. */
    delete?(model: ModelInfo, id: EntityId): Promise<void>;

    /** Keeps the file in the field, after the fields are saved, and gives the entity as the server has it afterwards. */
    upload?(model: ModelInfo, id: EntityId, field: string, file: File): Promise<Row>;

    /**
     * Has the server do what was declared with `Model.action(name)` to the entity, with the values that it was called
     * with, and gives the entity as it is afterwards. When the server does not say, it is undefined and the entity is
     * fetched. Where the action `gives` something of a model, that is the answer instead, and it has to be there.
     */
    act?(model: ModelInfo, id: EntityId, action: { readonly name: string; readonly gives?: ModelInfo }, values: JsonObject):
        Promise<Row | undefined>;

    /**
     * For a server that tells with its answer to a write what has changed by it. It is called when the answer to a
     * create, a change, a delete or an action has been taken in, and calls `Model.changed` with the names. JuiS then
     * does not work out by itself which lists may be others, with `basedOn` and `affectsListsOf`. Without it, it does.
     */
    afterWrite?(): void;
}

let connected: Adapter | undefined;

/** Gives JuiS the way to the server. The application does so once, before it shows anything. */
export function connect(adapter: Adapter): void {
    if (adapter.absentFields !== "empty" && adapter.absentFields !== "unsent") {
        throw new Error("The adapter does not say in `absentFields` what it means that a row lacks a field: \"empty\" if the "
            + "server leaves out what has no value, \"unsent\" if it writes null for that");
    }
    if (connected) {
        throw new Error("connect(...) was called a second time. There is one adapter for the whole application. Where "
            + "models are on several servers, that adapter chooses by the model that it is given.");
    }
    connected = adapter;
}

/** What `Model.fetch(id)` fails with when the adapter gives no entity with the id. */
export class NotFoundError extends Error {
    override readonly name = "NotFoundError";
}

type Operation = Exclude<keyof Adapter, "absentFields" | "afterWrite">;

function operation<Name extends Operation>(name: Name, model: ModelInfo): NonNullable<Adapter[Name]> {
    if (!connected) {
        throw new Error(`${model.name} was asked for before there was a way to the server. Call connect(adapter) once, `
            + "before anything is shown: see the examples of JuiS for an adapter.");
    }
    if (!connected[name]) {
        throw new Error(`The adapter has no ${name}, which ${model.name} needs. Add it to the adapter, or declare a `
            + "ReadOnlyModel if nothing of it is saved from here.");
    }
    return (connected[name] as (...args: never[]) => unknown).bind(connected) as NonNullable<Adapter[Name]>;
}

/** Fails for what the adapter has not. */
export const needsOperation = (name: Operation, model: ModelInfo): void => void operation(name, model);

const shown = (value: unknown): string => (JSON.stringify(value) ?? "undefined").slice(0, 200);

function checkedRow(name: Operation, model: ModelInfo, row: Json | undefined): Row {
    const id = typeof row === "object" && row !== null && !Array.isArray(row) ? row.id : undefined;
    const kind = model.fields[0]!.kind;
    if (typeof id !== kind) {
        throw new Error(`${name} of the adapter gave ${shown(row)} for ${model.name}, where a row has an id that is `
            + `a ${kind}. Give each row an id that is the same in the next answer. A model has texts as ids when its `
            + "entity extends Entity<string> or ReadOnlyEntity<string> and its fields have `id: \"string\"`.");
    }
    return connected!.absentFields === "empty" ? withEmpty(model, row as Row) : row as Row;
}

/** The row with null for each field that it lacks, and so for what it owns. */
function withEmpty(model: ModelInfo, row: Row): Row {
    const filled: Row = {...row};
    for (const {name, reference} of model.fields.slice(1)) {
        const value = row[name];
        const owned = (one: Json): Json => typeof one === "object" && one !== null ? withEmpty(reference!.to, one as Row) : one;
        filled[name] = value === undefined || value === null ? null
            : !reference?.owned ? value : Array.isArray(value) ? value.map(owned) : owned(value);
    }
    return filled;
}

function checkIsList(name: Operation, model: ModelInfo, rows: unknown): void {
    if (!Array.isArray(rows)) {
        throw new Error(`${name} of the adapter gave ${shown(rows)} for ${model.name} and not a list of rows`);
    }
}

function checkedId(name: Operation, model: ModelInfo, id: EntityId, row: Row): Row {
    const checked = checkedRow(name, model, row);
    if (checked.id !== id) {
        throw new Error(`${name} of the adapter was given ${model.name} ${id} and answered with ${shown(row.id)}`);
    }
    return checked;
}

/** The adapter as JuiS calls it: outside of what follows signals, and with a look at each answer. */
export const server = {
    async list(model: ModelInfo, request: ListRequest): Promise<ListAnswer> {
        const answer = await untracked(() => operation("list", model)(model, request));
        checkIsList("list", model, answer?.rows);
        const idKind = model.fields[0]!.kind;
        const rows = answer.rows.map(row => typeof row === idKind ? row : checkedRow("list", model, row));
        const {total, next} = answer;
        const isCounted = typeof total === "number" && !Number.isNaN(total);
        if (total === undefined ? !("next" in answer) : !isCounted) {
            throw new Error(`list of the adapter gave ${shown(total)} as the total of ${model.name}, which is how many rows `
                + "there are with those that are not in the answer. If the server does not say, give `next`: where the next "
                + "rows are, or undefined when there are no more");
        }
        if (next !== undefined && (typeof next !== "string" || next === "" || next === request.after)) {
            throw new Error(`list of the adapter gave ${shown(next)} as \`next\` of ${model.name}, which is a text that finds `
                + "the rows after these, and undefined when there are none");
        }
        if (request.aggregates.length > 0 && answer.aggregates?.length !== request.aggregates.length) {
            throw new Error(`list of the adapter was asked for ${request.aggregates.length} aggregates of ${model.name} `
                + `and gave ${shown(answer.aggregates)}: it gives one for each, and undefined for what is not known`);
        }
        return {...answer, rows};
    },

    async get(model: ModelInfo, ids: readonly EntityId[]): Promise<readonly Row[]> {
        const answer = await untracked(() => operation("get", model)(model, ids));
        checkIsList("get", model, answer);
        const rows = answer.map(row => checkedRow("get", model, row));
        const other = rows.find(row => !ids.includes(row.id));
        if (other) {
            throw new Error(`get of the adapter was asked for ${model.name} ${ids.join(", ")} and gave ${shown(other.id)}`);
        }
        return rows;
    },

    async create(model: ModelInfo, values: JsonObject, extras: SaveExtras): Promise<Row> {
        return checkedRow("create", model, await untracked(() => operation("create", model)(model, values, extras)));
    },

    async change(model: ModelInfo, id: EntityId, changes: JsonObject, extras: SaveExtras, whole: () => Promise<JsonObject>): Promise<Row> {
        return checkedId("change", model, id, await untracked(() => operation("change", model)(model, id, changes, extras, whole)));
    },

    async delete(model: ModelInfo, id: EntityId): Promise<void> {
        await untracked(() => operation("delete", model)(model, id));
    },

    async upload(model: ModelInfo, id: EntityId, field: string, file: File): Promise<Row> {
        return checkedId("upload", model, id, await untracked(() => operation("upload", model)(model, id, field, file)));
    },

    async act(model: ModelInfo, id: EntityId, action: { name: string; gives?: ModelInfo }, values: JsonObject): Promise<Row | undefined> {
        const row = await untracked(() => operation("act", model)(model, id, action, values));
        if (action.gives) {
            return checkedRow("act", action.gives, row);
        }
        return row === undefined ? undefined : checkedId("act", model, id, row);
    },

    /** Has the adapter say what has changed, and gives whether it does. */
    tellsChanges(): boolean {
        if (!connected?.afterWrite) {
            return false;
        }
        untracked(() => connected!.afterWrite!());
        return true;
    },
};
