import type {
    Adapter, AnyEntity, Condition, EntityId, Field, FieldInfo, Json, JsonObject, ListOptions, ModelInfo, ReadOnlyModel, Row,
} from "juis/data";
import {headerOf, type ListQuery, type ListResult, type Problem, type Where} from "./protocol.ts";

/** What this server takes besides what JuiS asks for. The compiler then knows it in `new Query(Bill, () => ({path}))`. */
declare module "juis/data" {
    interface ListExtras {
        /** Where the server has a list of its own choosing, instead of the list of all: `bills/due`. */
        path?: string;
    }
}

export interface RestOptions {
    /** Where the server is. On the same origin as the page, the browser need not ask it first whether it may send a header. */
    url?: string;
    /** Asked before each request, for a token. A cookie that the browser sends by itself needs none of this. */
    headers?: () => Record<string, string>;
}

/** The adapter, and what this server has besides what JuiS asks for. An application adds its own here. */
export interface RestServer extends Adapter {
    /**
     * Every row that the options leave as a file, with what the fields have in its columns. A link cannot ask for it, as what
     * is searched for would be in its address: the page gives the file to the user with `URL.createObjectURL`.
     */
    fileOf<T extends AnyEntity>(model: ReadOnlyModel<T>, columns: readonly Field<T>[],
                                options?: Pick<ListOptions<T>, "filter" | "orderBy" | "search" | "path">): Promise<Blob>;
}

/** What the server answered instead of what was asked for. A network that is gone is another error. */
export class ApiError extends Error {
    readonly status: number;
    readonly problem: Partial<Problem>;

    constructor(status: number, problem: Partial<Problem>) {
        super(problem.detail ?? problem.title ?? `The server answered with the error ${status}`);
        this.status = status;
        this.problem = problem;
    }
}

const ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;
/** How many lists are remembered, to be told that they are as they were. */
const REMEMBERED = 50;
/** How many ids the server takes at once. */
const MOST_IDS = 1000;
const JSON_TYPE = "application/json";

const isMissing = (response: Response) => response.status === 404 || response.status === 410;
const wait = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));
const whenOnline = () => globalThis.navigator?.onLine === false
    ? new Promise(resolve => addEventListener("online", resolve, {once: true})) : undefined;

async function checked(response: Response): Promise<Response> {
    if (!response.ok) {
        throw new ApiError(response.status, await response.json().catch(() => null) as Partial<Problem> | null ?? {});
    }
    return response;
}

/** A condition as the server reads it. */
function whereOf(condition: Condition): Where {
    switch (condition.kind) {
        case "every":
            return ["and", ...condition.of.map(whereOf)];
        case "some":
            return ["or", ...condition.of.map(whereOf)];
        case "compare":
            return [condition.operator, nameOf(condition.field), condition.value];
        case "compareFields":
            return [condition.operator, nameOf(condition.field), {field: nameOf(condition.other)}];
        case "in":
            return ["in", nameOf(condition.field), [...condition.values]];
        case "contains":
            return ["contains", nameOf(condition.field), String(condition.value)];
        case "month":
        case "day":
            return [condition.kind, nameOf(condition.field), condition.value];
        case "any":
            return ["any", nameOf(condition.field), whereOf(condition.of)];
    }
}

type Named = Pick<FieldInfo, "name" | "pickedAt">;

function nameOf({name, pickedAt}: Named): string {
    if (pickedAt) {
        throw new Error(`The server does not know ${name}, which is about one of many`);
    }
    return name;
}

/** Which rows, in which order, for a list and for a file of one. */
const rowsOf = (
    filter: Condition | undefined, orderBy: readonly { readonly field: Named; readonly descending: boolean }[] = [],
    search?: { readonly text: string; readonly fields: readonly Named[]; readonly orderBy?: readonly Named[] },
): ListQuery => ({
    ...filter && {where: whereOf(filter)},
    ...orderBy.length > 0 && {sort: orderBy.map(({field, descending}) => (descending ? "-" : "") + nameOf(field))},
    ...search?.text && {search: {text: search.text, fields: search.fields.map(nameOf), sort: (search.orderBy ?? []).map(nameOf)}},
});

/** The adapter for a server that speaks as `protocol.ts` has it: `connect(rest())`. */
export function rest({url = "/api", headers}: RestOptions = {}): RestServer {
    const lists = new Map<string, { readonly etag: string; readonly text: string }>();
    const addressOf = (model: ModelInfo, id: EntityId) => `${model.path}/${encodeURIComponent(id)}`;

    /** Only what reads is tried again: the server may have done a write whose answer was lost. */
    async function send(method: string, path: string, init: { headers?: Record<string, string>; body?: BodyInit } = {}): Promise<Response> {
        for (let attempt = 1; ; attempt++) {
            await whenOnline();
            try {
                return await fetch(`${url}/${path}`, {method, body: init.body ?? null, headers: {...headers?.(), ...init.headers}});
            } catch (error) {
                if ((method !== "GET" && method !== "QUERY") || attempt === ATTEMPTS) {
                    throw error;
                }
                await wait(RETRY_DELAY_MS * attempt);
            }
        }
    }

    /**
     * Asks for the rows of a query. Where the page shows a list again, it is mostly as it was, and the server then says only
     * that. The answer is remembered here and not by the browser, which would write it to the disk, and which keeps one
     * answer for an address, whatever the header was.
     */
    async function ask(path: string, query: ListQuery): Promise<ListResult> {
        const key = `${path} ${JSON.stringify(query)}`;
        const known = lists.get(key);
        const response = await sendQuery(path, query, {Accept: JSON_TYPE, ...known && {"If-None-Match": known.etag}});
        let answer = known;
        if (response.status !== 304) {
            const text = await (await checked(response)).text();
            const etag = response.headers.get("ETag");
            if (!etag) {
                return JSON.parse(text) as ListResult;
            }
            answer = {etag, text};
        }
        // The last one that was used goes last, and the first one goes when there are too many
        lists.delete(key);
        lists.set(key, answer!);
        if (lists.size > REMEMBERED) {
            lists.delete(lists.keys().next().value!);
        }
        // Read anew each time, as a page may have changed the JSON that it was given the last time
        return JSON.parse(answer!.text) as ListResult;
    }

    /** Something between that does not let QUERY through has to be told to, or the server takes such a one as a POST. */
    function sendQuery(path: string, query: ListQuery, accepted: Record<string, string>): Promise<Response> {
        const header = headerOf(query);
        return header !== undefined ? send("GET", path, {headers: {...accepted, "List-Query": header}})
            : send("QUERY", path, {headers: {...accepted, "Content-Type": JSON_TYPE}, body: JSON.stringify(query)});
    }

    /**
     * A write has JSON also when there is nothing to say. The browser does not let the form of another site send that, which
     * could have the user do something there without knowing.
     */
    const write = (method: string, path: string, values: Json) =>
        send(method, path, {headers: {"Content-Type": JSON_TYPE}, body: JSON.stringify(values)}).then(checked);
    const rowOf = async (response: Response) => await response.json() as Row;

    return {
        absentFields: "unsent",

        list: (model, {filter, orderBy, search, firstRow, maxRows, aggregates, extras}) => ask(extras.path ?? model.path, {
            ...rowsOf(filter, orderBy, search),
            ...firstRow && {skip: firstRow},
            ...maxRows !== undefined && {limit: maxRows},
            ...aggregates.length > 0 && {aggregates: aggregates.map(({kind, field}) => [kind, nameOf(field)])},
        }),

        async get(model, ids) {
            if (ids.length > 1) {
                // Those that one page refers to, in one request, or as few as the server takes them in
                const parts = Array.from({length: Math.ceil(ids.length / MOST_IDS)}, (_, index) => ids.slice(index * MOST_IDS, (index + 1) * MOST_IDS));
                const answers = await Promise.all(parts.map(part => ask(model.path, {where: ["in", "id", part], limit: part.length, whole: true})));
                return answers.flatMap(({rows}) => rows);
            }
            const response = await send("GET", addressOf(model, ids[0]!));
            return isMissing(response) ? [] : [await rowOf(await checked(response))];
        },

        create: async (model, values) => rowOf(await write("POST", model.path, values)),

        // The server takes what was done to a list as JuiS says it
        change: async (model, id, changes) => rowOf(await write("PATCH", addressOf(model, id), changes)),

        async delete(model, id) {
            const response = await send("DELETE", addressOf(model, id));
            if (!isMissing(response)) {
                await checked(response);
            }
        },

        upload: async (model, id, field, file) => rowOf(await checked(await send("PUT", `${addressOf(model, id)}/${field}`, {
            headers: {"Content-Type": file.type || "application/octet-stream"}, body: file,
        }))),

        async act(model, id, {name}, values) {
            const response = await write("POST", `${addressOf(model, id)}/${name}`, values as JsonObject);
            return response.status === 204 ? undefined : rowOf(response);
        },

        async fileOf(model, columns, {filter, orderBy, search, path} = {}) {
            const query = {...rowsOf(filter?.condition, orderBy, search), ...filter?.isNone && {where: ["or"] as Where}, columns: columns.map(nameOf)};
            return (await checked(await sendQuery(path ?? model.path, query, {Accept: "text/csv"}))).blob();
        },
    };
}
