import {type Adapter, connect, type EntityId, type Filter, type Json, type JsonObject, type ModelInfo, type Row} from "juis/data";

/**
 * The way to the server of the tests that say what is asked and what is answered. Each of them has a `fetch` of its own, which
 * sees what JuiS gave to the adapter as it was given. It is as short as it can be. One to copy is in `examples/rest`.
 */

export class ApiError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

declare module "juis/data" {
    interface SaveExtras {
        /** What a server takes besides the fields of the entity. */
        more?: JsonObject;
        /** Where a new entity is sent instead. */
        createAt?: string;
    }
}

interface Answer {
    data: Row & Row[];
    metadata?: { totalCount?: number; aggregations?: { field: string; aggregation: string; result: number }[] };
}

async function ask(method: string, path: string, headers: Record<string, string> = {}, body?: Json | File): Promise<Answer> {
    const response = await fetch(`/api/${path}`, {
        method, headers: new Headers(headers), body: body instanceof File ? body : body === undefined ? null : JSON.stringify(body),
    });
    if (!response.ok) {
        throw new ApiError(response.status, (await response.json() as { error?: string }).error ?? `Failed with ${response.status}`);
    }
    const text = await response.text();
    return (text === "" ? {} : JSON.parse(text)) as Answer;
}

/** What is asked for of a list, each thing in a header of its own, and nothing for what is not asked for. */
const headersOf = (values: Record<string, Json | undefined>): Record<string, string> => Object.fromEntries(Object.entries(values)
    .flatMap(([name, value]) => value === undefined ? [] : [[name, typeof value === "string" ? value : JSON.stringify(value)]]));

const addressOf = (model: ModelInfo, id: EntityId) => `${model.path}/${encodeURIComponent(id)}`;
const server: Adapter = {
    absentFields: "unsent",
    async list(model, {filter, orderBy, search, firstRow, maxRows, aggregates, extras}) {
        const {data, metadata} = await ask("GET", extras.path ?? model.path, headersOf({
            "where": filter as Json | undefined,
            "order-by": orderBy.map(({field, descending}) => field.name + (descending ? " desc" : "")).join(", ") || undefined,
            "search": search as Json | undefined,
            "first-row": firstRow,
            "max-rows": maxRows,
            "aggregations": aggregates.length > 0 ? aggregates.map(({kind, field}) => ({aggregation: kind, field: field.name})) : undefined,
        }));
        return {
            rows: data, total: metadata?.totalCount ?? data.length,
            aggregates: aggregates.map(({kind, field}) =>
                metadata?.aggregations?.find(one => one.aggregation === kind && one.field === field.name)?.result),
        };
    },
    async get(model, ids) {
        if (ids.length > 1) {
            return (await ask("GET", model.path, headersOf({ids: ids as Json}))).data;
        }
        try {
            return [(await ask("GET", addressOf(model, ids[0]!))).data];
        } catch (error) {
            if (error instanceof ApiError && error.status === 404) {
                return [];
            }
            throw error;
        }
    },
    create: async (model, values) => (await ask("POST", model.path, {}, values)).data,
    change: async (model, id, changes, {more}) => (await ask("PATCH", addressOf(model, id), {}, {id, ...changes, ...more})).data,
    delete: async (model, id) => void await ask("DELETE", addressOf(model, id)),
    upload: async (model, id, field, file) => (await ask("POST", `${addressOf(model, id)}/${field}`, {}, file)).data,
    act: async (model, id, {name}, values: JsonObject) => (await ask("POST", `${addressOf(model, id)}/${name}`, {}, values)).data,
};
connect(server);

/** The filter as the adapter is given it. */
export const sent = (filter: Filter): Json => filter.condition as unknown as Json;
