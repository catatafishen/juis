import type {ConditionValue, Json, JsonObject} from "juis/data";
import {type EntityId, type ListChanges, type ListQuery, type ListResult, type Problem, queryOf, type Row, type Where} from "./protocol.ts";

/**
 * A server for the adapter beside it, that has its rows in memory. It is a function from a `Request` to a `Response`, as
 * Node, Deno, Bun and the workers of the clouds all have them, and the tests of the adapter run against it. It is here to be
 * read by who writes the real one, in whatever language, with a database instead of the loops. What to take from it:
 *
 * - All that comes in is checked against what the tables are declared with. A name that is not declared there is an error, in
 *   a filter too: who may filter by a field that is not shown to them can find out its value, one question after the other.
 * - How much one request can ask for has a limit.
 * - An answer is not kept by anyone on the way, and not written to the disk of the user.
 * - Who the user is, and which rows are theirs, comes first. It is the one thing that this example does not have.
 */

/** A column, or what the column refers to. */
export type Column = "string" | "number" | "boolean" | "date" | "timestamp" | "json"
    | { readonly to: string; readonly many?: boolean; readonly owned?: boolean };

export interface Table {
    readonly columns: Readonly<Record<string, Column>>;
    /** Those that only the server sets. */
    readonly readOnly?: readonly string[];
    /** Those that a list leaves out as they are long. The adapter gets them when a page shows one. */
    readonly long?: readonly string[];
    /** What can be done to a row besides changing it. What it gives is the row afterwards. */
    readonly actions?: Readonly<Record<string, (row: Row, values: JsonObject) => Row>>;
    /** Not there for what is only in the rows of another table. */
    readonly rows?: Map<EntityId, Row>;
}

const MOST_ROWS = 1000;
const MOST_CONDITIONS = 200;
const MOST_FIELDS = 50;
const OPERATORS = new Set(["=", "!=", "<", "<=", ">", ">=", "in", "contains", "month", "day", "any"]);
const LONGEST_CONTENT = 1_000_000;

class Refused extends Error {
    readonly status: number;
    readonly title: string;

    constructor(status: number, title: string, detail: string) {
        super(detail);
        this.status = status;
        this.title = title;
    }
}

const wrong = (detail: string): never => {
    throw new Refused(400, "The request is not one that this server knows", detail);
};
const missing = (): never => {
    throw new Refused(404, "Not found", "It is not there, or not any more.");
};
const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const idOf = (one: Json): EntityId => (isObject(one) ? one.id : one) as EntityId;

export function serve(tables: Readonly<Record<string, Table>>): (request: Request) => Promise<Response> {
    const files = new Map<string, Blob>();
    let lastId = Math.max(0, ...Object.values(tables).flatMap(table => [...table.rows?.values() ?? []]).flatMap(idsIn));

    return async request => {
        try {
            const response = await answer(request);
            response.headers.set("Cache-Control", "no-store");
            response.headers.set("X-Content-Type-Options", "nosniff");
            return response;
        } catch (error) {
            const refused = error instanceof Refused ? error
                : new Refused(500, "The server failed", "Something went wrong. It is in the log of the server.");
            if (refused.status === 500) {
                console.error(error);
            }
            const problem: Problem = {status: refused.status, title: refused.title, detail: refused.message};
            return new Response(JSON.stringify(problem), {
                status: refused.status, headers: {"Content-Type": "application/problem+json", "Cache-Control": "no-store"},
            });
        }
    };

    async function answer(request: Request): Promise<Response> {
        const [name, id, part, ...more] = new URL(request.url).pathname.split("/").slice(2).map(decodeURIComponent);
        const table = name !== undefined && Object.hasOwn(tables, name) ? tables[name]! : missing();
        const rows = table.rows ?? missing();
        if (more.length > 0) {
            return missing();
        }
        if (id === undefined) {
            switch (request.method) {
                case "GET":
                    return listed(request, table, headerQuery(request));
                case "QUERY":
                    return listed(request, table, await jsonOf(request));
                case "POST": {
                    const row = made(table, await jsonOf(request));
                    rows.set(row.id, row);
                    return Response.json(row, {status: 201, headers: {Location: `${new URL(request.url).pathname}/${row.id}`}});
                }
            }
            return notAllowed("GET, QUERY, POST");
        }
        const row = [...rows.values()].find(one => String(one.id) === id) ?? missing();
        const keep = (changed: Row) => {
            rows.set(row.id, changed);
            return Response.json(changed);
        };
        if (part === undefined) {
            switch (request.method) {
                case "GET":
                    return Response.json(row);
                case "PATCH":
                    return keep(changedRow(table, row, await jsonOf(request)));
                case "DELETE":
                    rows.delete(row.id);
                    return new Response(null, {status: 204});
            }
            return notAllowed("GET, PATCH, DELETE");
        }
        if (request.method === "POST" && Object.hasOwn(table.actions ?? {}, part)) {
            return keep(table.actions![part]!(row, await jsonOf(request)));
        }
        checkPath(table, part);
        const address = new URL(request.url).pathname;
        if (request.method === "PUT") {
            files.set(address, await request.blob());
            // Another address for another file, as the browser may keep what it shows
            return keep({...row, [part]: `${address}?v=${++lastId}`});
        }
        const file = files.get(address) ?? missing();
        // It is from a user, and may be a page with a script in it
        return new Response(file, {headers: {"Content-Security-Policy": "sandbox", "Content-Type": file.type}});
    }

    async function listed(request: Request, table: Table, given: unknown): Promise<Response> {
        const {where, sort = [], search, skip = 0, limit = MOST_ROWS, aggregates = [], whole, columns} = checkedQuery(table, given);
        let found = sorted(table, [...table.rows!.values()].filter(row => !where || fits(table, row, where)), sort);
        if (search) {
            const text = search.text.toLowerCase();
            const has = (row: Row, name: string, test: "includes" | "startsWith") =>
                valuesAt(table, row, name).some(value => String(value ?? "").toLowerCase()[test](text));
            const placeOf = (row: Row) => {
                const place = search.sort.findIndex(name => has(row, name, "startsWith"));
                return place < 0 ? search.sort.length : place;
            };
            found = found.filter(row => search.fields.some(name => has(row, name, "includes"))).toSorted((a, b) => placeOf(a) - placeOf(b));
        }
        if (request.headers.get("Accept") === "text/csv") {
            return csvOf(table, found, columns ?? ["id"]);
        }
        const result: ListResult = {
            rows: found.slice(skip, skip + Math.min(limit, MOST_ROWS)).map(row => whole ? row : withoutLong(table, row)),
            total: found.length,
            ...aggregates.length > 0 && {
                aggregates: aggregates.map(([kind, name]) => {
                    const values = found.flatMap(row => valuesAt(table, row, name)).filter(value => value !== null);
                    return kind === "sum" ? values.reduce<number>((all, value) => all + Number(value), 0) : new Set(values.map(idOf)).size;
                }),
            },
        };
        const content = new TextEncoder().encode(JSON.stringify(result));
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", content));
        const etag = `"${btoa(String.fromCharCode(...digest))}"`;
        // The work is done here and only nothing is sent. A server that counts the changes of its tables can save the work too
        return request.headers.get("If-None-Match") === etag ? new Response(null, {status: 304, headers: {ETag: etag}})
            : new Response(content, {headers: {"Content-Type": "application/json", "ETag": etag}});
    }

    /** All of a query is checked before any of it is used, so that what uses it need not. */
    function checkedQuery(table: Table, given: unknown): ListQuery {
        const is = (holds: boolean, what: string) => holds || wrong(what);
        const names = (value: unknown, of: Table, what: string) => {
            is(Array.isArray(value) && value.length <= MOST_FIELDS, `${what} is a list of up to ${MOST_FIELDS} fields`);
            (value as unknown[]).forEach(name => checkPath(of, name));
        };
        const count = (value: unknown, what: string) => is(Number.isInteger(value) && value as number >= 0, `${what} is a number of rows`);
        const plain = (value: unknown) => is(value === null || ["string", "number", "boolean"].includes(typeof value), "A value is a text, a number, true, false or null");
        let conditions = 0;
        const condition = (of: Table, where: unknown): void => {
            is(++conditions <= MOST_CONDITIONS, `There may be ${MOST_CONDITIONS} conditions`);
            const [operator, field, operand, ...more] = Array.isArray(where) ? where as unknown[] : wrong("A condition is a list");
            if (operator === "and" || operator === "or") {
                return (where as unknown[]).slice(1).forEach(one => condition(of, one));
            }
            is(typeof operator === "string" && OPERATORS.has(operator) && more.length === 0, `${JSON.stringify(operator)} is no condition`);
            const table = checkPath(of, field);
            if (operator === "any") {
                return condition(table ?? wrong(`${String(field)} refers to nothing`), operand);
            }
            if (operator === "in") {
                is(Array.isArray(operand) && operand.length <= MOST_ROWS, `"in" takes up to ${MOST_ROWS} values`);
                return (operand as unknown[]).forEach(plain);
            }
            if (isObject(operand) && /^[<>=!]/.test(operator as string)) {
                checkPath(of, operand.field);
            } else {
                plain(operand);
            }
        };

        const query = isObject(given) ? given : wrong("The query is no object");
        for (const [name, value] of Object.entries(query)) {
            switch (name) {
                case "where":
                    condition(table, value);
                    break;
                case "sort":
                    names(Array.isArray(value) ? value.map(one => String(one).replace(/^-/, "")) : value, table, name);
                    break;
                case "search":
                    is(isObject(value) && typeof value.text === "string", "search has a text");
                    names((value as JsonObject).fields, table, "search.fields");
                    names((value as JsonObject).sort, table, "search.sort");
                    break;
                case "skip":
                case "limit":
                    count(value, name);
                    break;
                case "aggregates":
                    is(Array.isArray(value) && value.every(one => Array.isArray(one) && /^(sum|countDistinct)$/.test(String(one[0]))), "aggregates are sum and countDistinct");
                    names((value as unknown[][]).map(one => one[1]), table, name);
                    break;
                case "columns":
                    names(value, table, name);
                    break;
                case "whole":
                    break;
                default:
                    wrong(`There is no ${name} in a query`);
            }
        }
        return query as ListQuery;
    }

    /** Fails where there is no such path. Gives the table of what it ends at, if that is a reference. */
    function checkPath(table: Table, path: unknown): Table | undefined {
        let of: Table | undefined = table;
        for (const name of typeof path === "string" ? path.split(".") : wrong("A field is given by its name")) {
            const column: Column = of === undefined ? wrong(`${String(path)} goes through what is no reference`)
                : name === "id" ? "number" : Object.hasOwn(of.columns, name) ? of.columns[name]! : wrong(`There is no field ${String(path)}`);
            of = typeof column === "object" ? tables[column.to]! : undefined;
        }
        return of;
    }

    /** The rows that a path of references ends at, and whether there may be several. */
    function rowsAt(table: Table, row: Row, path: readonly string[]): { table: Table; rows: Row[]; many: boolean } {
        return path.reduce<ReturnType<typeof rowsAt>>((of, name) => {
            const column = of.table.columns[name] as { to: string; many?: boolean };
            const to = tables[column.to]!;
            const rows = of.rows.flatMap(one => [one[name] ?? []].flat())
                .flatMap(one => isObject(one) ? one as Row : to.rows?.get(one as EntityId) ?? []);
            return {table: to, rows, many: of.many || column.many === true};
        }, {table, rows: [row], many: false});
    }

    /** What is in the column at the end of a path: of one row, or of each where the path goes through many. */
    function cellsAt(table: Table, row: Row, path: string): Json[] {
        const names = path.split(".");
        const {rows, many} = rowsAt(table, row, names.slice(0, -1));
        return rows.length === 0 && !many ? [null] : rows.map(one => one[names.at(-1)!] ?? null);
    }

    function valuesAt(table: Table, row: Row, path: string): Json[] {
        return cellsAt(table, row, path).flat();
    }

    function fits(table: Table, row: Row, where: Where): boolean {
        if (where[0] === "and") {
            return (where.slice(1) as Where[]).every(one => fits(table, row, one));
        }
        if (where[0] === "or") {
            return (where.slice(1) as Where[]).some(one => fits(table, row, one));
        }
        const [operator, field, operand] = where as Exclude<Where, ["and" | "or", ...Where[]]>;
        if (operator === "any") {
            const of = rowsAt(table, row, field.split("."));
            return of.rows.some(one => fits(of.table, one, operand as Where));
        }
        const cells = cellsAt(table, row, field);
        const isEmpty = (cell: Json) => cell === null || Array.isArray(cell) && cell.length === 0;
        if (operand === null) {
            return cells.some(cell => isEmpty(cell) === (operator === "="));
        }
        if (operator === "in") {
            return cells.some(cell => isEmpty(cell) ? (operand as Json[]).includes(null)
                : [cell].flat().some(value => (operand as Json[]).includes(value)));
        }
        // As in a database, what has no value is neither the same as something nor another, nor less or more
        const values = cells.flat().filter(value => value !== null);
        switch (operator) {
            case "contains":
                return values.some(value => String(value).toLowerCase().includes(String(operand).toLowerCase()));
            case "month":
                return values.some(value => Number(String(value).slice(5, 7)) === operand);
            case "day":
                return values.some(value => Number(String(value).slice(8, 10)) === operand);
        }
        const others = isObject(operand) ? valuesAt(table, row, String(operand.field)) : [operand as Json];
        return values.some(value => others.some(other => other !== null && compare(value, operator, other)));
    }

    function sorted(table: Table, rows: Row[], sort: readonly string[]): Row[] {
        const ways = sort.map(name => name.startsWith("-") ? [name.slice(1), -1] as const : [name, 1] as const);
        return rows.toSorted((a, b) => {
            for (const [name, way] of ways) {
                const [one, other] = [a, b].map(row => valuesAt(table, row, name)[0] as ConditionValue) as [ConditionValue, ConditionValue];
                const order = one === other ? 0 : one === null ? -1 : other === null ? 1
                    : typeof one === "string" ? one.localeCompare(String(other)) : one < other ? -1 : 1;
                if (order !== 0) {
                    return order * way;
                }
            }
            return 0;
        });
    }

    function csvOf(table: Table, rows: Row[], columns: readonly string[]): Response {
        const cell = (value: Json): string => {
            const text = value === null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
            // A spreadsheet would work out a text that starts like a formula
            const safe = typeof value === "string" && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
            return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
        };
        const lines = rows.map(row => columns.map(name => valuesAt(table, row, name).map(cell).join(" ")).join(","));
        return new Response([columns.join(","), ...lines, ""].join("\r\n"), {headers: {"Content-Type": "text/csv; charset=utf-8"}});
    }

    /** The values that a row may be given by a user, or an error that names the one that may not. */
    function checkedValues(table: Table, values: JsonObject): JsonObject {
        for (const name of Object.keys(values)) {
            if (name === "id" || table.readOnly?.includes(name) || !Object.hasOwn(table.columns, name)) {
                throw new Refused(422, "That cannot be saved", `${name} cannot be set`);
            }
        }
        return values;
    }

    function made(table: Table, values: JsonObject): Row {
        const row: Row = {id: ++lastId, ...Object.fromEntries(Object.entries(table.columns)
            .map(([name, column]) => [name, typeof column === "object" && column.many ? [] : null]))};
        for (const [name, value] of Object.entries(checkedValues(table, values))) {
            const column = table.columns[name]!;
            const own = (one: Json) => isObject(one) ? made(tables[(column as { to: string }).to]!, one) : one;
            row[name] = typeof column === "string" ? value : Array.isArray(value) ? value.map(own) : own(value);
        }
        return row;
    }

    function changedRow(table: Table, row: Row, changes: JsonObject): Row {
        const changed = {...row};
        for (const [name, change] of Object.entries(checkedValues(table, changes))) {
            const column = table.columns[name]!;
            const to = typeof column === "object" ? tables[column.to]! : table;
            const owned = (one: Row | undefined, {id, ...values}: JsonObject): Row =>
                id === undefined || one?.id !== id ? made(to, values) : changedRow(to, one, values);
            if (column === "json") {
                changed[name] = merged(row[name] ?? null, change);
            } else if (typeof column === "string" || !isObject(change)) {
                changed[name] = change;
            } else if (column.many) {
                changed[name] = changedList(row[name] as Json[], change, values => owned(undefined, values), owned);
            } else {
                changed[name] = owned(row[name] as Row | undefined, change);
            }
        }
        return changed;
    }
}

function compare(value: Exclude<Json, null>, operator: string, other: Exclude<Json, null>): boolean {
    switch (operator) {
        case "=":
            return value === other;
        case "!=":
            return value !== other;
        case "<":
            return value < other;
        case "<=":
            return value <= other;
        case ">":
            return value > other;
        default:
            return value >= other;
    }
}

/** The ids of a row and of what it has in it. */
const idsIn = (row: Json): number[] => !isObject(row) ? [] :
    [...typeof row.id === "number" ? [row.id] : [], ...Object.values(row).flat().flatMap(idsIn)];

const withoutLong = (table: Table, row: Row): Row =>
    table.long ? Object.fromEntries(Object.entries(row).filter(([name]) => !table.long!.includes(name))) as Row : row;

const notAllowed = (methods: string): never => {
    throw new Refused(405, "That is not done here", `It takes ${methods}`);
};

function headerQuery(request: Request): unknown {
    const header = request.headers.get("List-Query");
    try {
        return header === null ? {} : queryOf(header);
    } catch {
        return wrong("The header List-Query is not JSON in a String of RFC 9651");
    }
}

/** The content of a request, which has to say that it is JSON: that keeps the forms of other sites out. */
async function jsonOf(request: Request): Promise<JsonObject> {
    if (!/^application\/json(;|$)/.test(request.headers.get("Content-Type") ?? "")) {
        throw new Refused(415, "The content is of another kind", "It has to be application/json");
    }
    const text = await request.text();
    if (text.length > LONGEST_CONTENT) {
        throw new Refused(413, "That is too much at once", `The content may have ${LONGEST_CONTENT} characters`);
    }
    try {
        const content = JSON.parse(text) as Json;
        return isObject(content) ? content : wrong("The content is no object");
    } catch (error) {
        return error instanceof Refused ? Promise.reject(error) : wrong("The content is not JSON");
    }
}

/** A JSON Merge Patch, as RFC 7396 has it: an object is changed in the keys that are there, at any depth, and null removes one. */
function merged(value: Json, patch: Json): Json {
    if (!isObject(patch)) {
        return patch;
    }
    const result = isObject(value) ? {...value} : {};
    for (const [key, change] of Object.entries(patch)) {
        if (change === null) {
            delete result[key];
        } else {
            Object.defineProperty(result, key, {value: merged(result[key] ?? null, change), enumerable: true, configurable: true, writable: true});
        }
    }
    return result;
}

/**
 * What a list is after somebody has changed it: of rows, and of ids where the list refers to them. What others have done to
 * it in the meantime stays. `make` gives the row of a new one.
 */
export function changedList(
    list: readonly Json[], changes: Json, make: (values: JsonObject) => Row,
    change = (one: Row, values: JsonObject): Row => ({...one, ...values}),
): Json[] {
    const {added, changed, removed, order} = changes as ListChanges;
    const made = added.map(one => typeof one === "object" ? make(one) : one);
    const values = [...list, ...made.filter(one => !list.some(known => idOf(known) === idOf(one)))]
        .filter(one => !removed.includes(idOf(one)))
        .map(one => {
            const values = isObject(one) ? changed.find(({id}) => id === idOf(one)) : undefined;
            return values ? change(one as Row, values) : one;
        });
    if (!order) {
        return values;
    }
    const ids = order.map(one => typeof one === "object" ? idOf(made[one.added]!) : one);
    const sorted = ids.flatMap(id => values.filter(one => idOf(one) === id));
    // Somebody else's goes after the one that it came after
    values.forEach((one, index) => {
        if (!ids.includes(idOf(one))) {
            sorted.splice(index === 0 ? 0 : sorted.indexOf(values[index - 1]!) + 1, 0, one);
        }
    });
    return sorted;
}
