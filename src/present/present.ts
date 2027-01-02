import {misuse, type Reactive, read, type Signal, signal} from "../core/signals.ts";
import type {AnyEntity, Entity, EntityId, Field, FieldKind, FieldWrapper, Model, ReadOnlyModel, Ref} from "../data/model.ts";
import {checkLanguage, inLanguage} from "../i18n/i18n.ts";
import type {Component} from "../ui/component.ts";

export type Shown = string | Component;

/**
 * A field as one screen shows it, where that differs from how the model presents the field: made by {@link withView}.
 * It is not a field, so a filter or an order does not take it and nothing mistakes it for the field it is of. There is
 * one object for a field, which is `field` here.
 */
export class Viewed<T = unknown, V = unknown> implements FieldWrapper<T> {
    readonly field: Field<T, V>;
    /** What is different on this screen. That it fits the field is checked where this is made. */
    readonly view: FieldView<never, never>;

    constructor(field: Field<T, V>, view: FieldView<never, never>) {
        this.field = field;
        this.view = view;
    }
}

/** What a form or a table shows: a field as its model presents it, or as the screen says. */
export type AnyField<T = unknown, V = unknown> = Field<T, V> | Viewed<T, V>;

/** The field itself, for reading and changing its value and for comparing it with another. */
export const fieldIn = <T, V>(shown: AnyField<T, V>): Field<T, V> => shown instanceof Viewed ? shown.field : shown;

/**
 * Makes what changes a field of an entity in a form: it reads with `fieldIn(shown).get(entity)` and writes with
 * `set`. It is handed the field as the form shows it, which is what it asks {@link fieldViewOf} about.
 */
export type FieldEditor<T = Entity, V = unknown> = (shown: AnyField<T, V>, entity: T) => Component;

/** An editor from what makes it of the field itself, which is handed the field as the form shows it as well. */
export const fieldEditor = <T = Entity, V = unknown>(
    make: (field: Field<T, V>, entity: T, shown: AnyField<T, V>) => Component): FieldEditor<T, V> =>
    (shown, entity) => make(fieldIn(shown), entity, shown);

/**
 * How one field is shown. Anything left out falls back to what the application shows fields of its kind with.
 *
 * An application with more to say about a field adds it here and reads it in its own cells and editors:
 * `declare module "juis/present" { interface FieldView<T, V> { unit?: string } }`.
 */
export interface FieldView<T, V> {
    /** Used when the texts of the model have no label for the field in the current language. */
    label?: Reactive<string>;
    /** As the label, for the text that explains the field in a form. */
    help?: Reactive<string | undefined>;
    /** A form is not saved while the field is empty. */
    required?: boolean;
    /**
     * Why a value cannot be saved, as the whole sentence that the user is shown, or undefined when it can. The label is
     * given for a sentence that names the field. An empty value is not asked about. It may be asked more than once.
     */
    validate?: (value: NonNullable<V>, label: string) => string | undefined;
    /** A form shows the value without a way to change it. */
    readOnly?: boolean;
    cell?: (value: V, entity: T) => Shown;
    /**
     * The field that the server sorts by for a column of this one, when that is not the field itself. It is a field
     * of the same model, which is checked when the model is presented: typed as such, a view could not be shared.
     */
    orderBy?: Field;
    editor?: FieldEditor<T, V>;
    /**
     * The names of the other fields of the model that the editor changes, as the address that a chosen name brings
     * along. A form of this field then saves and reverts them with it, whether it has them or not: see
     * {@link Field.fills}. It is said where the model is presented, as it is about the field on every screen.
     */
    fills?: readonly string[];
}

/**
 * The texts of a model's fields by language, as `{sv: {name: {label: "Namn", help: "…"}}}`. A field may have more of them, for
 * the application to ask for with {@link textsOf}.
 */
type FieldTexts = Record<string, Record<string, unknown>>;

/** How a model is shown. An application adds to it as to {@link FieldView}. */
export interface ModelView<T> {
    texts?: FieldTexts;
    fields?: { [K in keyof T]?: FieldView<T, T[K]> };
    /** As `fields`, for the fields that the model derives. */
    derived?: Record<string, FieldView<T, unknown>>;
    /** What an entity is called in a sentence. Its `name` when this is left out. */
    title?: (entity: T) => string;
    /** What stands for an entity where another one refers to it. Its title when this is left out. */
    cell?: (entity: T) => Shown;
    /** The field that a list sorted by a reference to this model is ordered by. The `name` when the model has one. */
    orderBy?: Field<T>;
    /**
     * Whether the user may change an entity, delete it, or change one field of an entity that they may change. Each
     * is allowed when left out. Forms and tables ask through {@link mayEdit}, {@link mayDelete} and
     * {@link mayEditField}, so the answer is given once here and not by every screen that shows the model.
     */
    editable?: (entity: T) => boolean;
    deletable?: (entity: T) => boolean;
    fieldEditable?: (entity: T, field: Field<T>) => boolean;
}

/** How an application shows what the views of its models say nothing about. */
export interface Defaults {
    /**
     * What a table shows for a value of each kind, of the field in the entity. They are not asked about a value that
     * is missing.
     */
    cells: Record<FieldKind, (value: never, shown: AnyField, entity: Entity) => Shown>;
    /**
     * Marks the cell of a value that is not saved yet, wherever it is shown. `before` makes the cell of the value
     * that is saved, for showing the two together, or nothing where there is none: see {@link savedCell}. Without
     * the mark, such a value is shown as any other.
     */
    unsaved?: (cell: Shown, before: () => Shown | undefined, shown: AnyField, entity: Entity) => Shown;
    /** What changes a field of each kind in a form. */
    editors: Record<Field["kind"], FieldEditor<Entity, never>>;
    /** What stands for a loaded entity that something refers to. {@link entityCell} is how its model shows it. */
    reference: (model: Model, entity: Entity) => Shown;
    /** The cells of the entities that a field refers to, as one cell. */
    list: (cells: readonly Shown[]) => Shown;
    /** What the user is told when a field with the label must have a value and has none. In English by default. */
    required?: (label: string) => string;
    /**
     * What a field at a path through references is called, as `bill.contact.name`: `reference` is the one that the path starts
     * with and `rest` is the field that the rest of it is. By default the one label after the other, `Bill: Name`, as how they
     * would stand in one phrase depends on the language. An application has that in its own words:
     * ``pathLabel: (reference, rest) => `${textsOf(reference)?.genitive} ${labelOf(rest)}` ``.
     */
    pathLabel?: (reference: Field, rest: Field) => string;
}

let defaults: Defaults | undefined;

/** Says how the application shows fields and references. Nothing can be shown before this. */
export function presentDefaults(given: Defaults): void {
    defaults = given;
}

function given(): Defaults {
    if (!defaults) {
        throw new Error("Nothing can be shown before presentDefaults() has said how the application shows fields");
    }
    return defaults;
}

// The views of all fields are kept together, so they have the types of their fields only where they go in and come out
const fieldViews = new WeakMap<Field, { view: unknown; texts: FieldTexts | undefined }>();
const modelViews = new WeakMap<ReadOnlyModel<AnyEntity>, unknown>();
const reported = new WeakSet<ReadOnlyModel<AnyEntity>>();

/**
 * Says how a model and its fields are shown. The model itself stays free of anything visual. Every model that is
 * shown has to be presented, also one with nothing to say: `present(Unit, {})`.
 */
export function present<T extends AnyEntity>(model: ReadOnlyModel<T>, view: ModelView<T>): void {
    if (modelViews.has(model)) {
        throw new Error(`${model.name} is presented twice, and only one of the two could be how it is shown`);
    }
    Object.keys(view.texts ?? {}).forEach(checkLanguage);
    modelViews.set(model, view);
    const views: Record<string, FieldView<T, never> | undefined> = {...view.fields, ...view.derived};
    const derived = Object.keys(view.derived ?? {}).map(name => {
        const field = model.findField(name);
        if (!field) {
            throw new Error(`${model.name} is presented with a field ${name} that it does not derive`);
        }
        return field;
    });
    for (const field of [...model.fieldList, ...derived]) {
        const fieldView = views[field.name] ?? {};
        if (fieldView.orderBy && fieldView.orderBy.model !== model as unknown) {
            throw new Error(`${model.name}.${field.name} is ordered by a field of ${fieldView.orderBy.model.name}`);
        }
        fieldViews.set(field, {view: fieldView, texts: view.texts});
        field.fills(...model.findFields(fieldView.fills ?? []));
    }
}

/**
 * A model that is shown without having been presented would look almost right: default cells, names for labels. That
 * is what happens when the module that presents it was never imported, so it is misuse, told once for a model.
 */
function unpresented(model: ReadOnlyModel<AnyEntity>): void {
    if (!reported.has(model)) {
        misuse(new Error(`${model.name} is shown but was never presented. Import the module that presents it, or say `
            + `that it has no view of its own: present(${model.name}, {})`));
        // Reached where misuse is logged rather than thrown, and once is enough to log it
        reported.add(model);
    }
}

/** A field at a path through references is shown as the field at the end of the path, unless it has a view itself. */
const shownAs = (field: Field): Field => fieldViews.has(field) ? field : field.through?.field ?? field;

function entryOf(field: Field) {
    const shown = shownAs(field);
    const entry = fieldViews.get(shown);
    if (!entry && !modelViews.has(shown.model)) {
        unpresented(shown.model);
    }
    return entry;
}

/** The texts of a field in the current language, as its model was presented with them: its label, its help and what else is there. */
export const textsOf = (field: Field): { readonly label?: string; readonly help?: string; readonly [name: string]: unknown } | undefined => {
    const texts = entryOf(field)?.texts;
    return texts && inLanguage(texts)[shownAs(field).name] as ReturnType<typeof textsOf>;
};

/**
 * How the field is shown. Of a field at a path through references this is the view of the field at the end, so what
 * the view is given as the entity is the one that has that field: see `through.holder` of the field. What a screen
 * says about the field goes before what the model says, and is looked up now: the model may be presented later
 * than the screen is written.
 */
export const fieldViewOf = <V>(shown: AnyField<unknown, V>): FieldView<Entity, V> => {
    const presented = entryOf(fieldIn(shown))?.view ?? {};
    return (shown instanceof Viewed ? {...presented, ...shown.view} : presented) as FieldView<Entity, V>;
};

export function modelViewOf<T extends AnyEntity>(model: ReadOnlyModel<T>): ModelView<T> {
    if (!modelViews.has(model)) {
        unpresented(model);
    }
    return (modelViews.get(model) ?? {}) as ModelView<T>;
}

/**
 * What the field is called. A field at a path through references says whose it is, as two fields of a list can end in
 * the same one: see {@link Defaults.pathLabel}.
 */
export function labelOf(shown: AnyField): string {
    if (shown instanceof Viewed) {
        return read(shown.view.label) ?? labelOf(shown.field);
    }
    const field = shown;
    const steps = shownAs(field) === field ? undefined : field.through?.steps;
    if (steps) {
        const [reference, rest] = steps;
        return defaults?.pathLabel?.(reference, rest) ?? `${labelOf(reference)}: ${labelOf(rest)}`;
    }
    return ownLabelOf(field) ?? nameAsLabel(field);
}

const ownLabelOf = (field: Field): string | undefined => textsOf(field)?.label ?? read(fieldViewOf(field).label);

/** Whether the field has a label to show, for offering only the fields that a user can tell apart. */
export const isLabelled = (shown: AnyField): boolean =>
    (shown instanceof Viewed && shown.view.label !== undefined) || ownLabelOf(fieldIn(shown)) !== undefined;

const unlabelled = new WeakSet<Field>();

function nameAsLabel(field: Field): string {
    if (!unlabelled.has(field)) {
        misuse(new Error(`${field.model.name}.${field.name} is shown under its name: it has no label in the texts of `
            + "the model for the current language, and none in its view. Where a field may have none, as one that the "
            + "settings name, isLabelled(field) says so before it is shown."));
        // Reached where misuse is logged rather than thrown, and once is enough to log it
        unlabelled.add(field);
    }
    return field.name;
}

export const helpOf = (shown: AnyField): string | undefined => shown instanceof Viewed && "help" in shown.view
    ? read(shown.view.help)
    : textsOf(fieldIn(shown))?.help ?? read(fieldViewOf(fieldIn(shown)).help);

/**
 * The field shown another way, for where a screen differs from how the model presents the field: a form or a table
 * takes it in the place of the field. What the view leaves out is as the model says, or as the field was shown
 * already when it is given with a view.
 */
export const withView = <T, V>(shown: AnyField<T, V>, view: FieldView<T, V>): Viewed<T, V> => new Viewed(fieldIn(shown),
    (shown instanceof Viewed ? {...shown.view, ...view} : view) as FieldView<never, never>);

/**
 * Why the field cannot be saved as it is in the entity, as a sentence, or undefined when nothing is wrong with it.
 * Of an entity that is saved already, only a field that was changed is looked at: what it was saved with is not the
 * form's to refuse.
 */
export function problemOf<T extends Entity<EntityId>>(shown: AnyField<T>, entity: T): string | undefined {
    const field = fieldIn(shown);
    if (!entity.isNew && !field.isDirty(entity)) {
        return undefined;
    }
    const value = field.get(entity);
    const view = fieldViewOf(shown);
    if (value === null || value === undefined || value === "" || (field.many && Array.isArray(value) && value.length === 0)) {
        return view.required ? defaults?.required?.(labelOf(shown)) ?? `${labelOf(shown)} is a required field.` : undefined;
    }
    // The label is not looked for until it is needed: a field that has none may be one that nothing is wrong with
    const given = value as NonNullable<unknown>;
    return view.validate?.(given, field.name) && view.validate(given, labelOf(shown));
}

/** One that is only read is never new. */
const isNew = (entity: AnyEntity): boolean => (entity as Entity<EntityId>).isNew;

const refusals = new WeakMap<AnyEntity, Signal<boolean>>();

function refusalOf(entity: AnyEntity): Signal<boolean> {
    const refusal = refusals.get(entity) ?? signal(false);
    refusals.set(entity, refusal);
    return refusal;
}

/** Whether the last form that asked {@link invalidReason} about the entity was refused, for a form to show why. */
export const wasRefused = (entity: AnyEntity): boolean => refusalOf(entity).value;

/**
 * Why the fields of a form cannot be saved as they are in the entity: the problem of the first field that has one,
 * or undefined when nothing stands in the way. The answer is remembered for {@link wasRefused}.
 */
export function invalidReason<T extends Entity<EntityId>>(fields: readonly AnyField<T>[], entity: T): string | undefined {
    const reason = fields.map(field => problemOf(field, entity)).find(Boolean);
    refusalOf(entity).value = !!reason;
    return reason;
}

export function titleOf<T extends AnyEntity>(model: ReadOnlyModel<T>, entity: T): string {
    const {title} = modelViewOf(model);
    if (title) {
        return title(entity);
    }
    const name = model.findField("name")?.get(entity);
    return typeof name === "string" ? name : `#${entity.id}`;
}

/**
 * Whether the user may change the entity, as its model says, and never one that is only read. An entity that is not saved yet is theirs to fill in.
 * A rule that should not follow what a form is being filled with reads `field.savedValue(entity)`.
 */
export const mayEdit = <T extends AnyEntity>(model: ReadOnlyModel<T>, entity: T): boolean =>
    !model.isReadOnly && (isNew(entity) || (modelViewOf(model).editable?.(entity) ?? true));

export const mayDelete = <T extends AnyEntity>(model: ReadOnlyModel<T>, entity: T): boolean =>
    !model.isReadOnly && (modelViewOf(model).deletable?.(entity) ?? true);

/** Whether the user may change the field of an entity that they may change. A field that cannot be set never is. */
export function mayEditField<T extends AnyEntity>(shown: AnyField<T>, entity: T): boolean {
    const field = fieldIn(shown);
    return field.isWritableIn(entity) && (modelViewOf(field.model as unknown as ReadOnlyModel<T>).fieldEditable?.(entity, field) ?? true);
}

/** How the model of an entity shows it where something refers to it: the cell of its view, or else its title. */
export function entityCell<T extends AnyEntity>(model: ReadOnlyModel<T>, entity: T): Shown {
    const {cell} = modelViewOf(model);
    return cell ? cell(entity) : titleOf(model, entity);
}

/** What the application shows for any entity takes one whose id is a number, as nearly all are. See {@link Defaults}. */
const handed = (entity: AnyEntity) => entity as Entity;

/** What stands for an entity that something refers to. Nothing until it is loaded, which reading it here starts. */
export function referenceCell<T extends AnyEntity>(model: ReadOnlyModel<T>, reference: Ref<T> | T | null): Shown {
    const entity = reference?.loaded as T | undefined;
    return entity ? given().reference(model as unknown as Model, handed(entity)) : "";
}

/** The field that the server sorts by for a column that shows the field, or undefined when a list cannot be sorted by it. */
export function orderFieldOf<T>(shown: AnyField<T>): Field<T> | undefined {
    const field = fieldIn(shown);
    const within = (prefix: string, inner: Field | undefined) =>
        inner && field.model.findField(prefix + inner.name) as Field<T> | undefined;
    const {orderBy: own} = fieldViewOf(shown);
    if (own) {
        // The view is that of the field at the end of the path, and so is what it says to sort by
        return within(field.name.slice(0, field.name.length - (field.through?.field ?? field).name.length), own);
    }
    if (field.kind === "json" || field.many) {
        return undefined;
    }
    if (field.kind !== "relation") {
        return field;
    }
    const target = field.target;
    return within(`${field.name}.`, modelViewOf(target).orderBy ?? target.findField("name"));
}

/**
 * What a table shows for a field of an entity. A value that is not saved yet is shown as the application marks
 * such values, see {@link Defaults.unsaved}.
 */
export function cellOf<T extends AnyEntity>(shown: AnyField<T>, entity: T): Shown {
    const cell = valueCell(shown, entity);
    const {unsaved} = given();
    return unsaved && !isNew(entity) && fieldIn(shown).isDirty(entity)
        ? unsaved(cell, () => savedCell(shown, entity), shown, handed(entity)) : cell;
}

/**
 * The cell of the saved value of the field, or undefined where there is none to show: a value that is worked out has
 * no saved value, and the rows that an entity owns are the same rows saved or not, so their cell is what they are now.
 */
export function savedCell<T extends AnyEntity>(shown: AnyField<T>, entity: T): Shown | undefined {
    const field = fieldIn(shown);
    return field.isWorkedOut || (field.through?.field ?? field).owned
        ? undefined : valueCell(shown, entity, field.savedValue(entity));
}

function valueCell<T extends AnyEntity>(shown: AnyField<T>, entity: T, value = fieldIn(shown).get(entity)): Shown {
    const field = fieldIn(shown);
    const {cell: custom} = fieldViewOf(shown);
    if (custom) {
        const holder = field.through ? field.through.holder(entity) as AnyEntity | undefined : entity;
        return holder ? custom(value, handed(holder)) : "";
    }
    // Also of many behind a reference that there is none of, or that is not here yet
    if (value === null || value === undefined) {
        return "";
    }
    if (field.kind === "relation") {
        return field.many
            ? given().list((value as AnyEntity[]).map(item => referenceCell(field.target, item)))
            : referenceCell(field.target, value as AnyEntity);
    }
    return given().cells[field.kind](value as never, shown, handed(entity));
}

/** What changes a field of an entity, on its own. What is typed goes to the entity at once. */
export const editorOf = <T extends AnyEntity>(shown: AnyField<T>, entity: T): Component =>
    // The kind of a field stands for the type of its values here, which the types of the editors cannot follow
    ((fieldViewOf(shown).editor ?? given().editors[fieldIn(shown).kind]) as unknown as FieldEditor<T>)(shown, entity);
