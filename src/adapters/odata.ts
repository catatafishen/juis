import type {
    Adapter, Condition, ConditionValue, EntityId, FieldInfo, Json, JsonObject, ListChanges, ListRequest, ModelField, ModelInfo, Row,
} from "juis/data";

import {loadFailed} from "../data/failures.ts";

/** An adapter for a server that speaks OData, the OASIS standard for REST: https://www.odata.org. */

declare module "juis/data" {
    interface ListExtras {
        /** The list to ask for instead of all of the model, as a function of the server that gives one. */
        path?: string;
        /** Query options of the server's own, which are no part of OData and have names without a `$`. */
        query?: Record<string, string | number | undefined>;
    }
}

export interface ODataOptions {
    /** Where the service is: `/api`. The path of a model is under it, and is the name of its entity set. */
    readonly url: string;
    /**
     * What the server speaks. There is no default, as a mistake would only show in some requests: 4.0 has no `in`, and
     * cannot change what an entity owns together with it.
     */
    readonly version: "4.0" | "4.01";
    /**
     * How a service of 4.01 takes a change of a list, of what an entity owns or refers to. `"delta"` is what was added,
     * changed and removed, as `items@delta`. `"whole"` is for a service that does not take that: it is sent the list as it
     * is to be, and removes what somebody else added in the meantime. It has to be said before a list is changed, as a
     * service that does not know `@delta` passes over it without an error.
     */
    readonly lists?: "delta" | "whole";
    /** How one entity is addressed: `Bills(7)`, which every service understands, or `Bills/7`, which some of 4.01 do. */
    readonly keys?: "parentheses" | "segments";
    /**
     * OData leaves out what an entity refers to unless it is asked for, with `$expand`. That is what is done here,
     * unless the server gives the id of what is referred to in its place, always.
     */
    readonly references?: "expanded" | "in place";
    /** Sent with every request, as a token. They are asked for each time. */
    readonly headers?: () => Readonly<Record<string, string | undefined>>;
    /** Takes the place of `fetch`, for an application that tries again, or that does the same for its own requests. */
    readonly send?: (url: string, init: ODataRequest) => Promise<Response>;
}

export interface ODataRequest {
    readonly method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    readonly headers: Record<string, string>;
    readonly body?: string | File;
}

/** What the server answered instead of what was asked for. A network that is gone is what `send` says it is. */
export class ODataError extends Error {
    override readonly name = "ODataError";
    readonly status: number;
    /** The server's own name for what went wrong, for a program to tell by. */
    readonly code: string | undefined;

    constructor(status: number, message: string, code?: string) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

const isObject = (json: Json): json is JsonObject => typeof json === "object" && json !== null && !Array.isArray(json);
const slashed = (path: string): string => path.replaceAll(".", "/");
const quoted = (text: string): string => `'${text.replaceAll("'", "''")}'`;

function literal(value: ConditionValue, {kind}: FieldInfo): string {
    return typeof value === "string" && kind !== "date" && kind !== "timestamp" ? quoted(value) : String(value);
}

/** What a condition is on: the entity itself, or inside an `any` one that it has, as `x0/`, and how many of those are open. */
interface Of {
    readonly start: string;
    readonly depth: number;
}

const ENTITY: Of = {start: "", depth: 0};

/** OData has no words for a path that takes one of many by its place or its name. */
function refusePicked({name, pickedAt}: FieldInfo): void {
    if (pickedAt) {
        throw new Error(`OData has no way to ask for ${name}, which is about one of many`);
    }
}

/**
 * A condition on what a path ends at. Where it goes through something that there are many of, it is that one of them fits:
 * `items/any(x0:x0/price gt 8)`.
 */
function within(field: FieldInfo, of: Of, conditionOf: (path: string, of: Of) => string): string {
    refusePicked(field);
    let [opened, start, rest] = ["", of.start, field.name];
    const many = field.manyAt ?? [];
    many.forEach((path, index) => {
        const taken = path.length - (field.name.length - rest.length);
        opened += `${start}${slashed(rest.slice(0, taken))}/any(x${of.depth + index}:`;
        rest = rest.slice(taken + 1);
        start = `x${of.depth + index}/`;
    });
    return opened + conditionOf(start + slashed(rest), {start, depth: of.depth + many.length}) + ")".repeat(many.length);
}

/** As {@link within}, on a value: whether there is a reference is whether what it refers to has an id. */
const onValue = (field: FieldInfo, of: Of, conditionOf: (path: string) => string): string =>
    within(field, of, path => conditionOf(field.kind !== "relation" ? path : path.endsWith("/") ? `${path}id` : `${path}/id`));

function onlyOne(field: FieldInfo, what: string, of = ENTITY): string {
    if (field.manyAt) {
        throw new Error(`OData has no ${what} ${field.name}, as an entity has many of it`);
    }
    refusePicked(field);
    return of.start + slashed(field.name);
}

const OPERATORS = {"=": "eq", "!=": "ne", "<": "lt", "<=": "le", ">": "gt", ">=": "ge"} as const;

/** A condition as OData has it in `$filter`: `paid eq false and customer/id eq 7`. */
export const filterOf = (condition: Condition, version: ODataOptions["version"]): string => written(condition, version, ENTITY);

function written(condition: Condition, version: ODataOptions["version"], of: Of): string {
    const part = (one: Condition): string =>
        one.kind === "every" || one.kind === "some" ? `(${written(one, version, of)})` : written(one, version, of);
    switch (condition.kind) {
        case "every":
            return condition.of.map(part).join(" and ");
        case "some":
            return condition.of.map(part).join(" or ");
        case "any":
            return within(condition.field, of, (_path, one) => written(condition.of, version, one));
        case "compare": {
            const {field, operator, value} = condition;
            refusePicked(field);
            if (value === null && field.manyAt?.at(-1) === field.name) {
                if (field.manyAt.length > 1) {
                    throw new Error(`Whether there are any ${field.name} cannot be asked through what there are many of`);
                }
                return `${operator === "=" ? "not " : ""}${of.start}${slashed(field.name)}/any()`;
            }
            return onValue(field, of, path => {
                const compared = `${path} ${OPERATORS[operator]} ${literal(value, field)}`;
                // To OData no value is another one than 5, and to JuiS it is none at all
                return operator === "!=" && value !== null ? `(${compared} and ${path} ne null)` : compared;
            });
        }
        case "compareFields": {
            const [one, other] = [condition.field, condition.other].map(field => onlyOne(field, "comparison with", of));
            return `(${one} ${OPERATORS[condition.operator]} ${other} and ${one} ne null and ${other} ne null)`;
        }
        case "in": {
            const {field, values} = condition;
            const some = values.filter(value => value !== null).map(value => literal(value, field));
            return onValue(field, of, path => {
                const alternatives = version === "4.0" ? some.map(value => `${path} eq ${value}`)
                    : some.length > 0 ? [`${path} in (${some.join(",")})`] : [];
                const all = [...alternatives, ...some.length < values.length ? [`${path} eq null`] : []];
                return all.length > 1 ? `(${all.join(" or ")})` : all[0]!;
            });
        }
        case "contains": {
            const {field, value} = condition;
            const text = quoted(String(value).toLowerCase());
            return onValue(field, of, path => `contains(${field.kind === "number" ? `cast(${path},Edm.String)` : `tolower(${path})`},${text})`);
        }
        case "month":
        case "day":
            return onValue(condition.field, of, path => `${condition.kind}(${path}) eq ${condition.value}`);
    }
}

/** An entity of which only the id came is not one whose fields are all empty. */
const unlessBare = (row: Row): Json => Object.keys(row).length === 1 && "id" in row ? row.id : row;

type Reference = NonNullable<ModelField["reference"]>;
const referencesOf = (model: ModelInfo): [string, Reference][] =>
    model.fields.flatMap(({name, reference}) => reference ? [[name, reference]] : []);

/** What an entity owns comes with it, and of what it refers to only the id. */
function expandOf(model: ModelInfo, owners: readonly string[] = []): string {
    return referencesOf(model).map(([name, {to, owned}]) => {
        const inner = owned && !owners.includes(to.name) ? expandOf(to, [...owners, model.name]) : undefined;
        return name + (inner === undefined ? "($select=id)" : inner && `($expand=${inner})`);
    }).join(",");
}

/** Without what OData tells about an entity beside its values, and with an id where only the id was asked for. */
function rowOf(model: ModelInfo, json: JsonObject, inPlace: boolean): Row {
    const references = new Map(referencesOf(model));
    const referred = ({to, owned}: Reference, value: Json): Json =>
        typeof value !== "object" || value === null || Array.isArray(value) ? value
            : owned || inPlace ? unlessBare(rowOf(to, value, inPlace)) : value.id ?? null;
    return Object.fromEntries(Object.entries(json).filter(([name]) => !name.includes("@")).map(([name, value]) => {
        const reference = references.get(name);
        return [name, !reference ? value
            : Array.isArray(value) ? value.map(one => referred(reference, one)) : referred(reference, value)];
    })) as Row;
}

/** Something that OData tells about an answer, which had a longer name before 4.01. */
const told = (answer: JsonObject, name: string): Json | undefined => answer[`@${name}`] ?? answer[`@odata.${name}`];

/** Fails for a part of a request that would otherwise be left out in silence. */
function refuseOthers(extras: object): void {
    const others = Object.entries(extras).filter(([, value]) => value !== undefined).map(([name]) => name);
    if (others.length > 0) {
        throw new Error(`The OData adapter does nothing with ${others.join(", ")}. Put an operation of your own in its `
            + "place, as in {...odata(…), change: …}");
    }
}

/**
 * The adapter for an OData service: `connect(odata({url: "/api", version: "4.01"}))`. It is a plain object, so an
 * application puts another operation in the place of one that its server does in another way: `{...odata(…), list}`.
 *
 * The key of every entity type has to be a property `id`, a number or a text. A field that JuiS calls `customer` is the
 * navigation property `customer`, so names are the same on both sides.
 */
export function odata({
    url, version, lists, keys = "parentheses", references = "expanded", headers, send = (address, init) => fetch(address, init),
}: ODataOptions): Required<Omit<Adapter, "afterWrite">> {
    const root = url.replace(/\/+$/, "");
    const inPlace = references === "in place";
    const keyed = (model: ModelInfo, id: EntityId): string => keys === "segments" ? `${model.path}/${encodeURIComponent(id)}`
        : `${model.path}(${encodeURIComponent(typeof id === "string" ? quoted(id) : id)})`;
    const expand = (model: ModelInfo) => ({$expand: inPlace ? undefined : expandOf(model) || undefined});

    function addressOf(path: string, query: Record<string, string | number | undefined> = {}): string {
        const options = Object.entries(query).filter(([, value]) => value !== undefined)
            .map(([name, value]) => `${name.startsWith("$") ? name : encodeURIComponent(name)}=${encodeURIComponent(value!)}`);
        return `${root}/${path}${options.length > 0 ? "?" : ""}${options.join("&")}`;
    }

    async function ask(method: ODataRequest["method"], address: string, body?: JsonObject | File): Promise<Response> {
        const own = Object.entries(headers?.() ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined);
        const response = await send(address, {
            method,
            headers: {
                "Accept": version === "4.0" ? "application/json;odata.metadata=minimal" : "application/json;metadata=minimal",
                "OData-MaxVersion": version,
                ...body && {
                    "Content-Type": body instanceof File ? body.type || "application/octet-stream" : "application/json",
                    "OData-Version": version, "Prefer": "return=representation",
                },
                ...Object.fromEntries(own),
            },
            ...body && {body: body instanceof File ? body : JSON.stringify(body)},
        });
        if (!response.ok) {
            const answer = await response.json().catch(() => undefined) as { error?: { code?: string; message?: string } } | undefined;
            throw new ODataError(response.status, answer?.error?.message || `Request failed. Response status ${response.status}.`,
                answer?.error?.code);
        }
        return response;
    }

    const read = async (address: string): Promise<JsonObject> => await (await ask("GET", address)).json() as JsonObject;

    /** The rows from the address on. A server that gives fewer at once than there are says where the next are. */
    async function rowsFrom(model: ModelInfo, address: string, wanted: number): Promise<{ rows: Row[]; count: Json | undefined }> {
        const rows: Row[] = [];
        let count: Json | undefined;
        for (let next: string | undefined = address; next !== undefined;) {
            const page = await read(next);
            if (!Array.isArray(page.value)) {
                throw new Error(`${next} answered without a list in "value", so it is no list of OData`);
            }
            page.value.forEach(one => rows.push(rowOf(model, one as JsonObject, inPlace)));
            count ??= told(page, "count");
            const link = told(page, "nextLink");
            next = typeof link === "string" && rows.length < wanted ? following(next, link) : undefined;
        }
        return {rows, count};
    }

    /** The headers go along, so what the server links to has to be the server. */
    function following(address: string, link: string): string {
        const from = new URL(address, globalThis.location?.href ?? "http://localhost");
        const next = new URL(link, from);
        if (next.origin !== from.origin || next.href === from.href) {
            throw new Error(`${address} says that the next rows are at ${link}, which is `
                + (next.href === from.href ? "the same place" : "another server"));
        }
        return next.href;
    }

    async function aggregated(path: string, query: Record<string, string | number | undefined>, filter: string | undefined,
        aggregates: ListRequest["aggregates"]): Promise<(number | undefined)[]> {
        const asked = aggregates.map(({kind, field}, index) =>
            `${onlyOne(field, kind)} with ${kind === "sum" ? "sum" : "countdistinct"} as a${index}`).join(",");
        const {value} = await read(addressOf(path, {
            ...query, $apply: `${filter ? `filter(${filter})/` : ""}aggregate(${asked})`,
        })) as { value?: JsonObject[] };
        // The sum of nothing is no value to OData
        return aggregates.map((_, index) => {
            const result = value?.[0]?.[`a${index}`];
            return result === undefined ? undefined : Number(result ?? 0);
        });
    }

    async function one(model: ModelInfo, id: EntityId): Promise<Row | undefined> {
        try {
            return rowOf(model, await read(addressOf(keyed(model, id), expand(model))), inPlace);
        } catch (error) {
            if (error instanceof ODataError && error.status === 404) {
                return undefined;
            }
            throw error;
        }
    }

    async function saved(model: ModelInfo, id: EntityId): Promise<Row> {
        const row = await one(model, id);
        if (!row) {
            throw new Error(`${model.name} ${id} was saved, and is not there any more`);
        }
        return row;
    }

    /**
     * The row as it is after a write that the server has done. That it cannot be read does not make the write a failed one,
     * which would be done again, and so make another entity: the entity then has what was sent, and what is `known`.
     */
    async function readBack(model: ModelInfo, known: Row): Promise<Row> {
        try {
            return await saved(model, known.id);
        } catch (error) {
            loadFailed(error, `${model.name} ${known.id}`);
            return known;
        }
    }

    /** The id in the address that the server tells of an entity, which may be one that only reaches it from the inside. */
    function idIn(model: ModelInfo, address: string): EntityId | undefined {
        const last = address.replace(/[?#].*$/, "").split("/").at(-1)!;
        const key = /\((?:id=)?(.*)\)$/.exec(last)?.[1];
        try {
            const text = decodeURIComponent(key ?? last);
            if (model.fields[0]!.kind === "number") {
                return /^\d+$/.test(text) ? Number(text) : undefined;
            }
            return key === undefined ? keys === "segments" ? text : undefined : /^'(.*)'$/.exec(text)?.[1]!.replaceAll("''", "'");
        } catch {
            return undefined;
        }
    }

    /**
     * The values as OData has them in a body, where an entity that is there already is told by its address. They are changes
     * where `saved` is given. It has all of the entity as it is to be for a service that takes lists as a whole.
     */
    function bodyOf(model: ModelInfo, values: JsonObject, saved?: { readonly whole?: JsonObject | undefined }): JsonObject {
        const references = new Map(referencesOf(model));
        return Object.fromEntries(Object.entries(values).map(([name, value]) => {
            const reference = references.get(name);
            if (!reference) {
                return [name, value];
            }
            const {to, owned, many} = reference;
            if (version === "4.0" && saved && (owned || many)) {
                throw new Error(`OData 4.0 cannot change ${model.name}.${name} together with the entity, which 4.01 can. `
                    + "Put a change of your own in place of the one of the adapter.");
            }
            if (many && saved) {
                return listOf(model, name, reference, value as ListChanges, saved.whole?.[name] as Json[] | undefined);
            }
            if (owned) {
                const child = (one: Json) => !isObject(one) ? {id: one}
                    : bodyOf(to, one, saved && "id" in one ? {whole: saved.whole?.[name] as JsonObject | undefined} : undefined);
                return [name, Array.isArray(value) ? value.map(child) : value === null ? null : child(value)];
            }
            const address = (id: Json) => keyed(to, id as EntityId);
            if (version === "4.0") {
                return [`${name}@odata.bind`, Array.isArray(value) ? value.map(address) : value === null ? null : address(value)];
            }
            return [name, Array.isArray(value) ? value.map(id => ({"@id": address(id)})) : value === null ? null : {"@id": address(value)}];
        }));
    }

    /** What was done to a list, under the name that OData has for it. */
    function listOf(model: ModelInfo, name: string, {to, owned}: Reference, {added, changed, removed, order}: ListChanges,
                    whole: Json[] | undefined): [string, Json] {
        const path = `${model.name}.${name}`;
        const told = (id: EntityId): JsonObject => owned ? {id} : {"@id": keyed(to, id)};
        const changes = new Map(changed.map(row => [row.id, row]));
        if (whole) {
            return [name, whole.map(one => {
                if (isObject(one) && !("id" in one)) {
                    return bodyOf(to, one);
                }
                const id = (isObject(one) ? one.id : one) as EntityId;
                return changes.has(id) ? bodyOf(to, changes.get(id)!, {whole: one as JsonObject}) : told(id);
            })];
        }
        if (lists !== "delta") {
            throw new Error(`${path} was changed, and the adapter has not been told how the service takes a change of a list. Say `
                + `odata({lists: "delta"}) if it takes what was added, changed and removed, as ${name}@delta, or "whole" if it `
                + "only takes all of the list, and then removes what somebody else added in the meantime.");
        }
        if (order && added.length + changed.length + removed.length === 0) {
            throw new Error(`OData cannot say that what is in ${path} was moved. Declare a field of ${to.name} for its place, and sort by it.`);
        }
        return [`${name}@delta`, [
            ...removed.map(id => ({"@removed": {reason: owned ? "deleted" : "changed"}, ...told(id)})),
            ...added.filter(one => isObject(one) || !changes.has(one)).map(one => isObject(one) ? bodyOf(to, one) : told(one)),
            ...changed.map(row => bodyOf(to, row, {})),
        ]];
    }

    /** The answer to a write has what was asked for in 4.01 only, so what refers to others is read again before that. */
    const writeOptions = (model: ModelInfo) => version === "4.0" ? {} : expand(model);
    const isWhole = (model: ModelInfo): boolean => version !== "4.0" || inPlace || referencesOf(model).length === 0;

    return {
        // A property without a value is written as null, and one that is not there was not asked for
        absentFields: "unsent",

        async list(model, {filter, orderBy, search, firstRow, maxRows, aggregates, extras}) {
            const {path = model.path, query = {}, ...others} = extras;
            refuseOthers(others);
            const searched = search && `(${search.fields.map(field =>
                filterOf({kind: "contains", field, value: search.text}, version)).join(" or ")})`;
            const own = filter && (searched && filter.kind === "some" ? `(${filterOf(filter, version)})` : filterOf(filter, version));
            const $filter = [own, searched].filter(part => part !== undefined).join(" and ") || undefined;
            const order = [
                ...search ? search.orderBy.map(field =>
                    `startswith(tolower(${onlyOne(field, "order by")}),${quoted(search.text.toLowerCase())}) desc`) : [],
                ...orderBy.map(({field, descending}) => onlyOne(field, "order by") + (descending ? " desc" : "")),
            ];
            const [{rows, count}, results] = await Promise.all([
                rowsFrom(model, addressOf(path, {
                    ...query, $filter, $orderby: order.join(",") || undefined, $skip: firstRow || undefined, $top: maxRows,
                    $count: "true", ...expand(model),
                }), maxRows ?? 0),
                aggregates.length > 0 ? aggregated(path, query, $filter, aggregates) : [],
            ]);
            if (count === undefined) {
                throw new Error(`The list of ${model.name} came without a count, which $count=true asks for`);
            }
            return {rows: rows.slice(0, maxRows), total: Number(count), aggregates: results};
        },

        async get(model, ids) {
            if (ids.length === 1) {
                const row = await one(model, ids[0]!);
                return row ? [row] : [];
            }
            // An address has room for so many
            const parts = Array.from({length: Math.ceil(ids.length / 100)}, (_, index) => ids.slice(index * 100, (index + 1) * 100));
            const found = await Promise.all(parts.map(part => rowsFrom(model, addressOf(model.path, {
                $filter: filterOf({kind: "in", field: model.fields[0]!, values: part}, version), ...expand(model),
            }), Infinity)));
            return found.flatMap(({rows}) => rows);
        },

        async create(model, values, extras) {
            refuseOthers(extras);
            const response = await ask("POST", addressOf(model.path, writeOptions(model)), bodyOf(model, values));
            const text = await response.text();
            if (text === "") {
                const made = response.headers.get("Location") ?? response.headers.get("OData-EntityId");
                if (!made) {
                    throw new Error(`The server made a ${model.name} and says neither what it is nor where`);
                }
                const id = idIn(model, made) ?? (await read(following(addressOf(model.path), made))).id as EntityId;
                return readBack(model, {id});
            }
            const row = rowOf(model, JSON.parse(text) as JsonObject, inPlace);
            return isWhole(model) ? row : readBack(model, row);
        },

        async change(model, id, changes, extras, whole) {
            refuseOthers(extras);
            const hasLists = lists === "whole" && referencesOf(model).some(([name, {many, owned}]) => (many || owned) && name in changes);
            const body = bodyOf(model, changes, {whole: hasLists ? await whole() : undefined});
            const response = await ask("PATCH", addressOf(keyed(model, id), writeOptions(model)), body);
            const text = await response.text();
            const row = text === "" ? {id} : rowOf(model, JSON.parse(text) as JsonObject, inPlace);
            return text === "" || !isWhole(model) ? readBack(model, row) : row;
        },

        async delete(model, id) {
            try {
                await ask("DELETE", addressOf(keyed(model, id)));
            } catch (error) {
                if (!(error instanceof ODataError && error.status === 404)) {
                    throw error;
                }
            }
        },

        async upload(model, id, field, file) {
            await ask("PUT", addressOf(`${keyed(model, id)}/${field}`), file);
            return readBack(model, {id});
        },

        // A bound action, under the name that the server has for it, which many services want with their namespace
        async act(model, id, {name, gives}, values) {
            const answered = gives ?? model;
            const response = await ask("POST", addressOf(`${keyed(model, id)}/${name}`, writeOptions(answered)), values);
            const text = await response.text();
            if (text === "") {
                return undefined;
            }
            const row = rowOf(answered, JSON.parse(text) as JsonObject, inPlace);
            return isWhole(answered) ? row : gives ? readBack(gives, row) : undefined;
        },
    };
}
