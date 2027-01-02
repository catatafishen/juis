import type {ConditionValue, Json, JsonObject} from "juis/data";
import {type EntityId, type ListChanges, type ListQuery, type ListResult, type Problem, queryOf, type Row, type Where} from "./protocol.ts";

/**
 * A server for the adapter beside it, that has its rows in memory. It is a function from a `Request` to a `Response`, as
 * Node, Deno, Bun and the workers of the clouds all have them, and the tests of the adapter run against it. It is here to be
 * read by who writes the real one, in whatever language, with a database instead of the loops. What to take from it:
 *
 * - All that comes in is checked against what the tables are declared with: the names, the kinds of the values, and whether
 *   what is referred to is there. A name that is not declared is an error, in a filter too: who may filter by a field that is
 *   not shown to them can find out its value, one question after the other.
 * - What goes out is what is declared, and not all that a row has.
 * - How much one request can ask for has a limit: what it sends, how far its paths go, and the work that it makes.
 * - Nothing is waited for between reading a row and writing it, or what somebody else changes meanwhile is lost.
 * - An answer is not kept by anyone on the way, and not written to the disk of the user.
 * - Who the user is, and which rows are theirs, comes first. It is the one thing that this example does not have.
 */

/** What a column refers to. What a row owns is in the row itself, and of anything else the row has the id. */
interface Reference {
    readonly to: string;
    readonly many?: boolean;
    readonly owned?: boolean;
}

/** A column, or what the column refers to. A `file` is sent by itself, and the column has the address of it. */
export type Column = "string" | "number" | "boolean" | "date" | "timestamp" | "json" | "file" | Reference;

export interface Table {
    readonly columns: Readonly<Record<string, Column>>;
    /** Those that only the server sets. */
    readonly readOnly?: readonly string[];
    /** Those that a list leaves out as they are long. The adapter gets them when a page shows one. */
    readonly long?: readonly string[];
    /** What can be done to a row besides changing it. What it gives is the row afterwards. The values are for it to check. */
    readonly actions?: Readonly<Record<string, (row: Row, values: JsonObject) => Row>>;
    /** Not there for what is only in the rows of another table. */
    readonly rows?: Map<EntityId, Row>;
}

const MOST_ROWS = 1000;
const MOST_CONDITIONS = 200;
/** In all the `in` conditions of a query. */
const MOST_VALUES = 1000;
const MOST_FIELDS = 50;
/** How many names a path may have. Tables can refer to each other in a circle, and each round then multiplies the rows. */
const MOST_STEPS = 5;
/** How many cells may be looked at for one list. A database has a limit of time for that. */
const MOST_READ = 2_000_000;
const MOST_BYTES = 1_000_000;
const MOST_BYTES_OF_FILE = 20_000_000;
/** How deep JSON may go. Without an end to it, it takes up the stack of whatever reads it. */
const DEEPEST = 32;
const OPERATORS = new Set(["=", "!=", "<", "<=", ">", ">=", "in", "contains", "month", "day", "any"]);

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
const unfit = (name: string, why: string): never => {
    throw new Refused(422, "That cannot be saved", `${name} ${why}`);
};
const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const idOf = (one: Json): EntityId => (isObject(one) ? one.id : one) as EntityId;
const isId = (value: unknown): value is EntityId => typeof value === "number" || typeof value === "string";

const isDay = (value: string): boolean => !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);
/** Whether a value that a user gives is of the kind of its column. One that is not would fail for everybody who reads it. */
const IS_OF_KIND: Record<Exclude<Column, Reference>, (value: Json) => boolean> = {
    string: value => typeof value === "string",
    number: value => typeof value === "number",
    boolean: value => typeof value === "boolean",
    date: value => typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value) && isDay(value),
    timestamp: value => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(value)
        && isDay(value.slice(0, 10)) && !Number.isNaN(Date.parse(value)),
    json: () => true,
    // It is sent by itself, and can only be taken away here
    file: () => false,
};

export function serve(tables: Readonly<Record<string, Table>>): (request: Request) => Promise<Response> {
    const files = new Map<string, Blob>();
    let cellsRead = 0;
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
        const {method} = request;
        const {pathname} = new URL(request.url);
        const [name, id, part, ...more] = pathname.split("/").slice(2).map(decoded);
        const table = name !== undefined && Object.hasOwn(tables, name) ? tables[name]! : missing();
        const rows = table.rows ?? missing();
        if (more.length > 0) {
            return missing();
        }
        // All that is waited for comes first. While something is, other requests go on: a row that was read before that may be
        // another one after it, and what somebody else has changed in it would be written over. With a database, reading a row
        // and writing it are one transaction that has the row locked, or the write says which version it is a change of
        const values = ["POST", "PATCH", "QUERY"].includes(method) ? await jsonOf(request) : {};
        const sent = method === "PUT" ? await contentOf(request, MOST_BYTES_OF_FILE) : new Blob();

        const keep = (row: Row, init?: ResponseInit) => {
            // Before it is kept: what cannot be written as JSON would stand in the way of every list
            const response = Response.json(shown(table, row), init);
            rows.set(row.id, row);
            return response;
        };
        if (id === undefined) {
            switch (method) {
                case "GET":
                    return listed(request, table, headerQuery(request));
                case "QUERY":
                    return listed(request, table, values);
                case "POST": {
                    const row = made(table, values);
                    return keep(row, {status: 201, headers: {Location: `${pathname}/${row.id}`}});
                }
            }
            return notAllowed("GET, QUERY, POST");
        }
        const row = [...rows.values()].find(one => String(one.id) === id) ?? missing();
        if (part === undefined) {
            switch (method) {
                case "GET":
                    return Response.json(shown(table, row));
                case "PATCH":
                    return keep(changedRow(table, row, values));
                case "DELETE":
                    rows.delete(row.id);
                    return new Response(null, {status: 204});
            }
            return notAllowed("GET, PATCH, DELETE");
        }
        if (Object.hasOwn(table.actions ?? {}, part)) {
            return method === "POST" ? keep(table.actions![part]!(row, values)) : notAllowed("POST");
        }
        if (!Object.hasOwn(table.columns, part) || table.columns[part] !== "file") {
            return missing();
        }
        switch (method) {
            case "GET": {
                const file = files.get(String(row[part])) ?? missing();
                // It is from a user, and may be a page with a script in it
                return new Response(file, {headers: {"Content-Security-Policy": "sandbox", "Content-Type": file.type}});
            }
            case "PUT": {
                if (table.readOnly?.includes(part)) {
                    return unfit(part, "cannot be set");
                }
                // Another address for another file, as the browser may keep what it shows
                const address = `${pathname}?v=${++lastId}`;
                files.delete(String(row[part]));
                files.set(address, sent);
                return keep({...row, [part]: address});
            }
        }
        return notAllowed("GET, PUT");
    }

    /** What is told of a row: what is declared, also in the rows that it owns, as a table mostly has more than that. */
    function shown(table: Table, row: Row, without: readonly string[] = []): Row {
        const named = Object.entries(table.columns).filter(([name]) => !without.includes(name)).map(([name, column]) => {
            const own = (one: Json): Json => typeof column === "object" && isObject(one) ? shown(tables[column.to]!, one as Row) : one;
            const value = row[name] ?? null;
            return [name, typeof column === "object" && Array.isArray(value) ? value.map(own) : own(value)];
        });
        return {id: row.id, ...Object.fromEntries(named) as JsonObject};
    }

    async function listed(request: Request, table: Table, given: unknown): Promise<Response> {
        const {where, sort = [], search, skip = 0, limit = MOST_ROWS, aggregates = [], whole, columns} = checkedQuery(table, given);
        // Nothing is waited for until the rows are found, so this is of one request at a time
        cellsRead = 0;
        let found = sorted(table, [...table.rows!.values()].filter(row => !where || fits(table, row, where)), sort);
        if (search) {
            const text = search.text.toLowerCase();
            const has = (row: Row, name: string, test: "includes" | "startsWith") =>
                valuesAt(table, row, name).some(value => value !== null && String(value).toLowerCase()[test](text));
            const placeOf = (row: Row) => {
                const place = search.sort.findIndex(name => has(row, name, "startsWith"));
                return place < 0 ? search.sort.length : place;
            };
            found = found.filter(row => search.fields.some(name => has(row, name, "includes")))
                .map(row => ({row, place: placeOf(row)})).sort((a, b) => a.place - b.place).map(({row}) => row);
        }
        if (request.headers.get("Accept") === "text/csv") {
            return csvOf(table, found, columns ?? ["id"]);
        }
        const result: ListResult = {
            rows: found.slice(skip, skip + Math.min(limit, MOST_ROWS)).map(row => shown(table, row, whole ? [] : table.long)),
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
        // The work is done here and only nothing is sent. To save the work too, a server can make the tag from a count of the
        // changes of its tables. Who the user is has to be in such a tag: the page of one who signs in next may have the list of
        // the one before, and would be told that it is as it was. What is on the way may have made the tag a weak one
        const isKnown = request.headers.get("If-None-Match")?.split(",").some(tag => tag.trim().replace(/^W\//, "") === etag);
        return isKnown ? new Response(null, {status: 304, headers: {ETag: etag}})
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
        const plain = (value: unknown) => is(value === null || ["string", "number", "boolean"].includes(typeof value),
            "A value is a text, a number, true, false or null");
        let [conditions, values] = [0, 0];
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
                is(Array.isArray(operand) && (values += operand.length) <= MOST_VALUES, `"in" takes up to ${MOST_VALUES} values`);
                return (operand as unknown[]).forEach(plain);
            }
            if (operator === "contains") {
                is(typeof operand === "string", '"contains" takes a text');
            } else if (operator === "month" || operator === "day") {
                is(Number.isInteger(operand), `"${operator}" takes its number`);
            } else if (isObject(operand)) {
                checkPath(of, operand.field);
            } else {
                plain(operand);
                is(operand !== null || operator === "=" || operator === "!=", "Nothing is less or more than no value");
            }
        };

        const query = isObject(given) ? given : wrong("The query is no object");
        for (const [name, value] of Object.entries(query)) {
            switch (name) {
                case "where":
                    condition(table, value);
                    break;
                case "sort":
                    names(Array.isArray(value) ? value.map(one => typeof one === "string" ? one.replace(/^-/, "") : one as unknown) : value, table, name);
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
                    is(Array.isArray(value) && value.every(one => Array.isArray(one) && (one[0] === "sum" || one[0] === "countDistinct")),
                        "aggregates are sum and countDistinct");
                    names((value as unknown[][]).map(one => one[1]), table, name);
                    break;
                case "columns":
                    names(value, table, name);
                    break;
                case "whole":
                    is(value === true, "whole is true or left out");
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
        const names = typeof path === "string" ? path.split(".") : wrong("A field is given by its name");
        if (names.length > MOST_STEPS) {
            wrong(`A path has up to ${MOST_STEPS} names`);
        }
        for (const name of names) {
            const column: Column = of === undefined ? wrong(`${String(path)} goes through what is no reference`)
                : name === "id" ? "number" : Object.hasOwn(of.columns, name) ? of.columns[name]! : wrong(`There is no field ${String(path)}`);
            of = typeof column === "object" ? tables[column.to]! : undefined;
        }
        return of;
    }

    function countRead(cells: number): void {
        cellsRead += cells;
        if (cellsRead > MOST_READ) {
            wrong("That is more than this server looks through for one list. Ask for less of it at once");
        }
    }

    /** The rows that a path of references ends at, and whether there may be several. */
    function rowsAt(table: Table, row: Row, path: readonly string[]): { table: Table; rows: Row[]; many: boolean } {
        return path.reduce<ReturnType<typeof rowsAt>>((of, name) => {
            const column = of.table.columns[name] as { to: string; many?: boolean };
            const to = tables[column.to]!;
            const rows = of.rows.flatMap(row => {
                const there = [row[name] ?? []].flat();
                countRead(there.length);
                return there.flatMap(one => isObject(one) ? one as Row : to.rows?.get(one as EntityId) ?? []);
            });
            return {table: to, rows, many: of.many || column.many === true};
        }, {table, rows: [row], many: false});
    }

    /** What is in the column at the end of a path: of one row, or of each where the path goes through many. */
    function cellsAt(table: Table, row: Row, path: string): Json[] {
        const names = path.split(".");
        const name = names.at(-1)!;
        const {table: of, rows, many} = rowsAt(table, row, names.slice(0, -1));
        countRead(rows.length + 1);
        // JSON is compared as its text, as an object of a user may have anything in it, also something else as its `toString`
        const cell = (value: Json) => of.columns[name] === "json" && typeof value === "object" && value !== null ? JSON.stringify(value) : value;
        return rows.length === 0 && !many ? [null] : rows.map(one => cell(one[name] ?? null));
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
        const compared = (one: ConditionValue, other: ConditionValue) => one === other ? 0 : one === null ? -1 : other === null ? 1
            : typeof one === "string" ? one.localeCompare(String(other)) : one < other ? -1 : 1;
        // Of many it goes by the first, and a row that has none goes with those that have no value
        return rows.map(row => ({row, by: ways.map(([name]) => (valuesAt(table, row, name)[0] ?? null) as ConditionValue)}))
            .sort((a, b) => ways.reduce((order, [, way], index) => order || way * compared(a.by[index]!, b.by[index]!), 0))
            .map(({row}) => row);
    }

    function csvOf(table: Table, rows: Row[], columns: readonly string[]): Response {
        /** One cell, also for the values of many. */
        const cell = (values: Json[]): string => {
            const there = values.filter(value => value !== null);
            const text = there.map(value => typeof value === "object" ? JSON.stringify(value) : String(value)).join(", ");
            // A spreadsheet would work out a text that starts like a formula. A number that is less than 0 is none
            const safe = /^[=+\-@\t\r\n＝＋－＠]/.test(text) && !(there.length === 1 && typeof there[0] === "number") ? `'${text}` : text;
            return /[",;\t\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
        };
        const lines = rows.map(row => columns.map(name => cell(valuesAt(table, row, name))).join(","));
        return new Response([columns.join(","), ...lines, ""].join("\r\n"), {headers: {"Content-Type": "text/csv; charset=utf-8"}});
    }

    /** The values that a user gives a row, or an error that names the one that they may not. */
    function checkedValues(table: Table, values: JsonObject): [name: string, column: Column, value: Json][] {
        return Object.entries(values).map(([name, value]) => {
            if (name === "id" || table.readOnly?.includes(name) || !Object.hasOwn(table.columns, name)) {
                unfit(name, "cannot be set");
            }
            const column = table.columns[name]!;
            if (typeof column === "string" && value !== null && !IS_OF_KIND[column](value)) {
                unfit(name, `is not a ${column}`);
            }
            return [name, column, value];
        });
    }

    /** What a user gives for a reference: the values of something new that the row is to own, or the id of what is there. */
    function referred(name: string, {to, owned}: Reference, value: Json): Json {
        if (owned) {
            return isObject(value) ? made(tables[to]!, value) : unfit(name, "has in it what is no object");
        }
        return isId(value) && tables[to]!.rows?.has(value) ? value : unfit(name, `refers to what is not there in ${to}`);
    }

    function made(table: Table, values: JsonObject): Row {
        const row: Row = {id: ++lastId, ...Object.fromEntries(Object.entries(table.columns)
            .map(([name, column]) => [name, typeof column === "object" && column.many ? [] : null]))};
        for (const [name, column, value] of checkedValues(table, values)) {
            if (typeof column === "string") {
                row[name] = value;
            } else if (column.many) {
                row[name] = Array.isArray(value) ? value.map(one => referred(name, column, one)) : unfit(name, "is not a list");
            } else {
                row[name] = value === null ? null : referred(name, column, value);
            }
        }
        return row;
    }

    function changedRow(table: Table, row: Row, changes: JsonObject): Row {
        const changed = {...row};
        for (const [name, column, change] of checkedValues(table, changes)) {
            const now = row[name] ?? null;
            if (column === "json") {
                changed[name] = merged(now, change);
            } else if (typeof column === "string") {
                changed[name] = change;
            } else if (column.many) {
                const {added, ...others} = checkedChanges(name, change);
                changed[name] = changedList(now as Json[] | null ?? [], {...others, added: added.map(one => referred(name, column, one)) as Row[]},
                    one => one as Row, (one, {id: _id, ...values}) => changedRow(tables[column.to]!, one, values));
            } else if (column.owned && isObject(change) && change.id !== undefined) {
                const {id, ...values} = change;
                changed[name] = isObject(now) && now.id === id ? changedRow(tables[column.to]!, now as Row, values) : replaced(name);
            } else {
                changed[name] = change === null ? null : referred(name, column, change);
            }
        }
        return changed;
    }
}

const replaced = (name: string): never => {
    throw new Refused(409, "Somebody else was first", `${name} is another one now`);
};

/** What was done to a list, as `ListChanges` has it. */
function checkedChanges(name: string, value: Json): ListChanges {
    const {added, changed, removed, order = []} = isObject(value) ? value : {};
    const fits = Array.isArray(added) && Array.isArray(removed) && removed.every(isId)
        && Array.isArray(changed) && changed.every(one => isObject(one) && isId(one.id))
        && Array.isArray(order) && order.every(one => isId(one) || isObject(one) && typeof one.added === "number" && one.added in added);
    return fits ? value as ListChanges : unfit(name, "does not say what was done to a list");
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

const notAllowed = (methods: string): never => {
    throw new Refused(405, "That is not done here", `It takes ${methods}`);
};

function decoded(part: string): string {
    try {
        return decodeURIComponent(part);
    } catch {
        return wrong("That is no address");
    }
}

const isTooDeep = (value: unknown, levels = DEEPEST): boolean => typeof value === "object" && value !== null
    && (levels === 0 || Object.values(value).some(one => isTooDeep(one, levels - 1)));

/** The JSON that `read` gives. */
function checkedJson(read: () => unknown, otherwise: string): unknown {
    let json: unknown;
    try {
        json = read();
    } catch {
        return wrong(otherwise);
    }
    return isTooDeep(json) ? wrong(`JSON may go ${DEEPEST} levels deep`) : json;
}

function headerQuery(request: Request): unknown {
    const header = request.headers.get("List-Query");
    return header === null ? {} : checkedJson(() => queryOf(header), "The header List-Query is not JSON in a String of RFC 9651");
}

/** The content of a request. No more of it is read than may be there, whatever it says of its length. */
async function contentOf(request: Request, most: number): Promise<Blob> {
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    const reader = request.body?.getReader();
    for (let read = await reader?.read(); read && !read.done; read = await reader!.read()) {
        size += read.value.length;
        if (size > most) {
            await reader!.cancel();
            throw new Refused(413, "That is too much at once", `The content may have ${most} bytes`);
        }
        parts.push(read.value as Uint8Array<ArrayBuffer>);
    }
    return new Blob(parts, {type: request.headers.get("Content-Type") ?? ""});
}

/** The content of a request, which has to say that it is JSON: that keeps the forms of other sites out. */
async function jsonOf(request: Request): Promise<JsonObject> {
    if (!/^application\/json(;|$)/.test(request.headers.get("Content-Type") ?? "")) {
        throw new Refused(415, "The content is of another kind", "It has to be application/json");
    }
    const text = await (await contentOf(request, MOST_BYTES)).text();
    const content = checkedJson(() => JSON.parse(text), "The content is not JSON");
    return isObject(content) ? content : wrong("The content is no object");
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
    const ids = [...new Set(order.map(one => typeof one === "object" ? idOf(made[one.added]!) : one))];
    const sorted = ids.flatMap(id => values.filter(one => idOf(one) === id));
    // Somebody else's goes after the one that it came after
    values.forEach((one, index) => {
        if (!ids.includes(idOf(one))) {
            sorted.splice(index === 0 ? 0 : sorted.indexOf(values[index - 1]!) + 1, 0, one);
        }
    });
    return sorted;
}
