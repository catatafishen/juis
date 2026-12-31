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
 * An entity as the adapter gives it: its id and its fields by their names. A field that is left out stays as it is,
 * and is empty where nothing was known. JuiS and the adapter write values in one way, in both directions:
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
    | { readonly kind: "day"; readonly field: FieldInfo; readonly value: number };

export interface ListRequest {
    /** Left out for every row. */
    readonly filter?: Condition;
    /** The first counts most. Empty for the order that the server likes. */
    readonly orderBy: readonly { readonly field: FieldInfo; readonly descending: boolean }[];
    /** The rows that have the text in one of the fields, first those that match best in the fields of `orderBy`. */
    readonly search?: { readonly text: string; readonly fields: readonly FieldInfo[]; readonly orderBy: readonly FieldInfo[] };
    /** How many rows to leave out at the start. */
    readonly firstRow?: number;
    /** Left out for as many as the server gives at once. */
    readonly maxRows?: number;
    /**
     * Worked out from every row that the filter and the search leave, whichever rows are asked for. `count` is how many
     * different values the field has among them.
     */
    readonly aggregates: readonly { readonly kind: "sum" | "count"; readonly field: FieldInfo }[];
    /** What the application added to {@link ListExtras}. */
    readonly extras: ListExtras;
}

export interface ListAnswer {
    rows: readonly Row[];
    /** How many rows the filter and the search leave, also those that are not in `rows`. */
    total: number;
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
    /** All of the request holds for the answer. What the server cannot do is an error, never left out in silence. */
    list(model: ModelInfo, request: ListRequest): Promise<ListAnswer>;

    /**
     * The entities with the ids, of which there is at least one and none is there twice. They come in any order, and
     * one that does not exist is left out: that is no error.
     */
    get(model: ModelInfo, ids: readonly EntityId[]): Promise<readonly Row[]>;

    /**
     * Makes an entity of the values, which are all that are set, and gives it as the server has it, with its id. What
     * it owns is in it as objects without an id. A list that is empty is not in it.
     */
    create?(model: ModelInfo, values: JsonObject, extras: SaveExtras): Promise<Row>;

    /**
     * Changes what is in `changes` and nothing else, and gives the entity as the server has it afterwards. Of what it
     * owns, all are listed when one of them changed: one that changed is its id with its changes, one that did not is
     * its id alone, one that is new is an object without an id, and one that is not listed is gone. Of a merged JSON
     * field, only the keys that changed are there. It is empty when the application saves for the sake of the extras.
     *
     * New ones are known again in the answer by their order: by rising id where ids are numbers, and otherwise as they
     * are listed.
     */
    change?(model: ModelInfo, id: EntityId, changes: JsonObject, extras: SaveExtras): Promise<Row>;

    /** Done when the entity is gone, also if it was gone already. */
    delete?(model: ModelInfo, id: EntityId): Promise<void>;

    /** Keeps the file in the field, after the fields are saved, and gives the entity as the server has it afterwards. */
    upload?(model: ModelInfo, id: EntityId, field: string, file: File): Promise<Row>;
}

let connected: Adapter | undefined;

/** Gives JuiS the way to the server. The application does so once, before it shows anything. */
export function connect(adapter: Adapter): void {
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

function operation<Name extends keyof Adapter>(name: Name, model: ModelInfo): NonNullable<Adapter[Name]> {
    if (!connected) {
        throw new Error(`${model.name} was asked for before there was a way to the server. Call connect(adapter) once, `
            + "before anything is shown: see the examples of JuiS for an adapter.");
    }
    if (!connected[name]) {
        throw new Error(`The adapter has no ${name}, which ${model.name} needs. Add it to the adapter, or declare a `
            + "ReadOnlyModel if nothing of it is saved from here.");
    }
    return connected[name].bind(connected) as NonNullable<Adapter[Name]>;
}

/** Fails for what the adapter has not. */
export const needsOperation = (name: keyof Adapter, model: ModelInfo): void => void operation(name, model);

const shown = (value: unknown): string => (JSON.stringify(value) ?? "undefined").slice(0, 200);

function checkedRow(name: keyof Adapter, model: ModelInfo, row: Json | undefined): Row {
    const id = typeof row === "object" && row !== null && !Array.isArray(row) ? row.id : undefined;
    const kind = model.fields[0]!.kind;
    if (typeof id !== kind) {
        throw new Error(`${name} of the adapter gave ${shown(row)} for ${model.name}, where a row has an id that is `
            + `a ${kind}. Give each row an id that is the same in the next answer. A model has texts as ids when its `
            + "entity extends Entity<string> or ReadOnlyEntity<string> and its fields have `id: \"string\"`.");
    }
    return row as Row;
}

function checkedRows(name: keyof Adapter, model: ModelInfo, rows: readonly Row[]): readonly Row[] {
    if (!Array.isArray(rows)) {
        throw new Error(`${name} of the adapter gave ${shown(rows)} for ${model.name} and not a list of rows`);
    }
    rows.forEach(row => checkedRow(name, model, row));
    return rows;
}

function checkedId(name: keyof Adapter, model: ModelInfo, id: EntityId, row: Row): Row {
    if (checkedRow(name, model, row).id !== id) {
        throw new Error(`${name} of the adapter was given ${model.name} ${id} and answered with ${shown(row.id)}`);
    }
    return row;
}

/** The adapter as JuiS calls it: outside of what follows signals, and with a look at each answer. */
export const server = {
    async list(model: ModelInfo, request: ListRequest): Promise<ListAnswer> {
        const answer = await untracked(() => operation("list", model)(model, request));
        checkedRows("list", model, answer?.rows);
        if (typeof answer.total !== "number" || Number.isNaN(answer.total)) {
            throw new Error(`list of the adapter gave ${shown(answer.total)} as the total of ${model.name}, which is `
                + "how many rows there are with those that are not in the answer");
        }
        if (request.aggregates.length > 0 && answer.aggregates?.length !== request.aggregates.length) {
            throw new Error(`list of the adapter was asked for ${request.aggregates.length} aggregates of ${model.name} `
                + `and gave ${shown(answer.aggregates)}: it gives one for each, and undefined for what is not known`);
        }
        return answer;
    },

    async get(model: ModelInfo, ids: readonly EntityId[]): Promise<readonly Row[]> {
        const rows = checkedRows("get", model, await untracked(() => operation("get", model)(model, ids)));
        const other = rows.find(row => !ids.includes(row.id));
        if (other) {
            throw new Error(`get of the adapter was asked for ${model.name} ${ids.join(", ")} and gave ${shown(other.id)}`);
        }
        return rows;
    },

    async create(model: ModelInfo, values: JsonObject, extras: SaveExtras): Promise<Row> {
        return checkedRow("create", model, await untracked(() => operation("create", model)(model, values, extras)));
    },

    async change(model: ModelInfo, id: EntityId, changes: JsonObject, extras: SaveExtras): Promise<Row> {
        return checkedId("change", model, id, await untracked(() => operation("change", model)(model, id, changes, extras)));
    },

    async delete(model: ModelInfo, id: EntityId): Promise<void> {
        await untracked(() => operation("delete", model)(model, id));
    },

    async upload(model: ModelInfo, id: EntityId, field: string, file: File): Promise<Row> {
        return checkedId("upload", model, id, await untracked(() => operation("upload", model)(model, id, field, file)));
    },
};
