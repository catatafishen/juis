import type {Adapter, Condition, EntityId, FieldInfo, Json, JsonObject, ListRequest, ModelInfo, Row} from "juis/data";
import {api, ApiError} from "./api.ts";

/**
 * What this server takes besides what JuiS asks for. The compiler then knows it in `new Query(Bill, () => ({query}))`
 * and in `bill.save({more})`.
 */
declare module "juis/data" {
    interface ListExtras {
        /** Where the server has a list of its own choosing, instead of the list of all: `bills/top-up/7`. */
        path?: string;
        query?: Record<string, string | number | undefined>;
        headers?: Record<string, string | number | undefined>;
    }

    interface SaveExtras {
        /** Goes to the server with the save, for what it takes besides the fields of the entity. */
        more?: JsonObject;
        /** Where a new entity is sent when the server makes it in another way than usual: `products/copy/12`. */
        createAt?: string;
    }
}

interface Answer<Data> {
    data: Data;
}

interface Listed extends Answer<Row[]> {
    metadata: {
        totalCount?: number | string;
        aggregations?: { field: string; aggregation: string; result: number | string | null }[];
    };
}

const addressOf = (model: ModelInfo, id: EntityId): string => `${model.path}/${encodeURIComponent(id)}`;
const namesOf = (fields: readonly FieldInfo[]): string[] => fields.map(field => field.name);

/** A condition as the server reads it: `{f1: field, o: operator, v: value}`, and two of them as `{l, o, r}`. */
export function whereOf(condition: Condition): Json {
    switch (condition.kind) {
        case "every":
        case "some": {
            const o = condition.kind === "every" ? "and" : "or";
            return condition.of.map(whereOf).reduce((l, r) => ({l, o, r}));
        }
        case "compare": {
            const {field, operator, value} = condition;
            // The server reads a text to compare as a point in time, and compares a day as its midnight in UTC
            return {f1: field.name, o: operator, v: field.kind === "date" && value !== null ? `${value}T00:00:00.000Z` : value};
        }
        case "compareFields":
            return {f1: condition.field.name, o: condition.operator, f2: condition.other.name};
        case "in":
            return {
                f1: condition.field.name, o: "in",
                v: condition.values.map(value => condition.field.kind === "date" && value !== null ? `${value}T00:00:00.000Z` : value),
            };
        case "contains":
            return {f1: condition.field.name, o: "~", v: condition.value};
        case "month":
        case "day":
            return {f1: condition.field.name, o: condition.kind, v: condition.value};
    }
}

/** The headers for which rows a list has and how they are sorted. */
export const narrowing = ({filter, orderBy, search}: Pick<ListRequest, "filter" | "orderBy" | "search">) => ({
    "Where": filter && JSON.stringify(whereOf(filter)),
    "Order-By": orderBy.map(({field, descending}) => field.name + (descending ? " desc" : "")).join(", ") || undefined,
    "Suggestion-Filter": search && JSON.stringify({
        searchString: search.text, fields: namesOf(search.fields), orderBy: namesOf(search.orderBy),
    }),
});

/** Gives undefined for what the server does not have. */
async function unlessMissing<T>(answer: Promise<T>): Promise<T | undefined> {
    try {
        return await answer;
    } catch (error) {
        if (error instanceof ApiError && error.status === 404) {
            return undefined;
        }
        throw error;
    }
}

/**
 * The way to a server with a resource for each model: `GET bills` for a list, that is narrowed by headers, and `GET`,
 * `PATCH` and `DELETE bills/7`, `POST bills` and `POST bills/7/<field>` for a file. An answer has what was asked for
 * in `data`.
 */
export const restAdapter: Adapter = {
    // "empty" if the server leaves out the fields that have no value, instead of writing null for them
    absentFields: "unsent",

    async list(model, {filter, orderBy, search, firstRow, maxRows, aggregates, extras}) {
        const {data, metadata} = await api.request<Listed>("GET", extras.path ?? model.path, {
            query: extras.query,
            headers: {
                ...narrowing({filter, orderBy, search}),
                "Max-Rows": maxRows,
                "First-Row": firstRow,
                "aggregations": aggregates.length > 0
                    ? JSON.stringify(aggregates.map(({kind, field}) => ({aggregation: kind, field: field.name}))) : undefined,
                ...extras.headers,
            },
        });
        return {
            rows: data,
            total: Number(metadata.totalCount ?? data.length),
            aggregates: aggregates.map(({kind, field}) => {
                const found = metadata.aggregations?.find(one => one.field === field.name && one.aggregation === kind);
                return found && Number(found.result);
            }),
        };
    },

    async get(model, ids) {
        if (ids.length === 1) {
            const found = await unlessMissing(api.request<Answer<Row>>("GET", addressOf(model, ids[0]!)));
            return found ? [found.data] : [];
        }
        const {data} = await api.request<Listed>("GET", model.path, {
            headers: {
                ...narrowing({filter: {kind: "in", field: model.fields[0]!, values: ids}, orderBy: []}),
                "Max-Rows": ids.length,
            },
        });
        return data;
    },

    async create(model, values, {more, createAt}) {
        return (await api.request<Answer<Row>>("POST", createAt ?? model.path, {body: {...values, ...more}})).data;
    },

    // The server takes the changes of a list as JuiS has them: what was added, changed and removed, and the order
    async change(model, id, changes, {more}) {
        return (await api.request<Answer<Row>>("PATCH", addressOf(model, id), {body: {id, ...changes, ...more}})).data;
    },

    async delete(model, id) {
        await unlessMissing(api.request("DELETE", addressOf(model, id)));
    },

    async upload(model, id, field, file) {
        return (await api.upload<Answer<Row>>(`${addressOf(model, id)}/${field}`, file)).data;
    },

    async act(model, id, {name}, values) {
        return (await api.request<{ data?: Row }>("POST", `${addressOf(model, id)}/${name}`, {body: values})).data;
    },
};
