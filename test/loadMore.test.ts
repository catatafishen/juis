import {beforeEach, test} from "node:test";
import assert from "node:assert/strict";
import {effect, signal} from "../src/core/signals.ts";
import {
    type Adapter, connect, type Entity, eq, type Json, type JsonObject, type ListRequest, Model, onLoadFailure, Query,
    type Ref, type Row, some,
} from "../src/data.ts";

/**
 * An adapter for a server with the REST guidelines that many companies publish: names in snake_case, ids that are texts,
 * cursors and no counts, what has no value is left out, a change is a JSON Merge Patch, and an error is a problem.
 */
const snake = (name: string) => name.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);

type Info = Parameters<Adapter["list"]>[0];

function rowOf(model: Info, json: JsonObject): Row {
    return Object.fromEntries(model.fields.flatMap(({name, reference}) => {
        const value = json[snake(name) + (reference && !reference.owned ? "_id" : "")];
        return value === undefined ? []
            : [[name, reference?.owned ? (value as JsonObject[]).map(one => rowOf(reference.to, one)) : value]];
    })) as Row;
}

function bodyOf(model: Info, values: JsonObject): JsonObject {
    return Object.fromEntries(model.fields.filter(({name}) => name in values).map(({name, reference}) => {
        const value = values[name]!;
        return reference?.owned ? [snake(name), (value as JsonObject[]).map(one => bodyOf(reference.to, one))]
            : [snake(name) + (reference ? "_id" : ""), value];
    }));
}

/** Only what is all to be fulfilled, by equal values: the guidelines have no form for more. */
function parametersOf(filter: ListRequest["filter"]): string[] {
    if (!filter) {
        return [];
    }
    if (filter.kind === "every") {
        return filter.of.flatMap(parametersOf);
    }
    if (filter.kind === "compare" && filter.operator === "=" && filter.value !== null) {
        return [`${snake(filter.field.name.replace(".", "_"))}=${filter.value}`];
    }
    throw new Error(`The server cannot filter by ${filter.kind}`);
}

async function ask(method: string, address: string, body?: JsonObject): Promise<JsonObject> {
    calls.push(`${method} ${address}${body ? ` ${JSON.stringify(body)}` : ""}`);
    await undefined;
    return serve(method, address, body);
}

const guided: Adapter = {
    absentFields: "empty",
    async list(model, {filter, orderBy, after, maxRows}) {
        const {items, next} = await ask("GET", after ?? `/${model.path}?${[...parametersOf(filter),
            ...orderBy.length > 0 ? [`sort=${orderBy.map(({field, descending}) => (descending ? "-" : "+") + snake(field.name)).join()}`] : [],
            ...maxRows ? [`limit=${maxRows}`] : []].join("&")}`) as { items: JsonObject[]; next?: string };
        return {rows: items.map(one => rowOf(model, one)), next};
    },
    async get(model, ids) {
        return Promise.all(ids.map(async id => rowOf(model, await ask("GET", `/${model.path}/${id}`))));
    },
    async change(model, id, changes, _extras, whole) {
        // The patch has a list as it is to be, and not what is changed in it
        const all = await whole();
        const patch = Object.fromEntries(model.fields.filter(({name}) => name in changes)
            .map(({name, reference}) => [name, (reference?.owned ? all : changes)[name]!]));
        return rowOf(model, await ask("PATCH", `/${model.path}/${id}`, bodyOf(model, patch)));
    },
};

let calls: string[] = [];
let serve: (method: string, address: string, body?: JsonObject) => JsonObject = () => ({});
const adapter: Adapter = {...guided};
connect(adapter);

interface Track extends Entity<string> {
    title: string | null;
    playTime: number | null;
}

interface Album extends Entity<string> {
    title: string | null;
    soldOutAt: Date | null;
    label: Ref<Track> | null;
    tracks: Track[];
}

const Track = new Model<Track>("Track", "tracks", {id: "string", title: "string", playTime: "number"});
const Album = new Model<Album>("Album", "albums", {
    id: "string", title: "string", soldOutAt: "timestamp", label: {to: "Track"}, tracks: {to: "Track", many: true, owned: true},
});

/** The server has albums a0, a1, …, and gives at most three at once. */
let titles: string[] = [];
const has = (count: number) => titles = Array.from({length: count}, (_, index) => `a${index}`);
function pages(_method: string, address: string): JsonObject {
    const query = new URL(address, "http://x").searchParams;
    const from = Number(query.get("cursor") ?? 0);
    const until = from + Math.min(Number(query.get("limit") ?? 3), 3);
    return {
        items: titles.slice(from, until).map(id => ({id})),
        ...until < titles.length && {next: `/albums?cursor=${until}`},
    };
}

const counted: Adapter["list"] = async (_model, {firstRow = 0, maxRows = 3}) => {
    calls.push(`${firstRow}+${maxRows}`);
    return {rows: titles.slice(firstRow, firstRow + Math.min(maxRows, 3)).map(id => ({id})), total: titles.length};
};

const settled = () => new Promise(resolve => setTimeout(resolve));
const shown = (query: Query<Album>) => query.rows.value.map(album => album.id).join(" ");
let running: { dispose(): void }[] = [];
const owner = {effect: (body: () => void) => running.push(effect(body))};

beforeEach(() => {
    running.forEach(one => one.dispose());
    running = [];
    Object.assign(adapter, guided);
    serve = pages;
    calls = [];
});

test("a server without counts is read by its cursors, on until there are as many rows as were asked for", async () => {
    has(8);
    const page = await Album.list({maxRows: 4, filter: eq(Album.fields.title, "x")});
    assert.equal(page.rows.length, 6);
    assert.equal(page.total, undefined);
    assert.deepEqual(calls, ["GET /albums?title=x&limit=4", "GET /albums?cursor=3"]);
    const last = await page.more!();
    assert.deepEqual(last.rows.map(one => one.id), ["a6", "a7"]);
    assert.equal(last.more, undefined);
    await assert.rejects(Album.list({filter: some(eq(Album.fields.title, "x"), eq(Album.fields.title, "y"))}), /cannot filter by some/);
});

test("a query loads more, and keeps it when it is fetched again until its options are others", async () => {
    has(8);
    const sort = signal("x");
    const query = new Query(Album, () => ({filter: eq(Album.fields.title, sort.value), maxRows: 3}), owner);
    assert.equal(query.hasMore.value, false);
    query.loadMore();
    await settled();
    assert.equal(shown(query), "a0 a1 a2");
    assert.equal(query.total.value, undefined);
    assert.equal(query.hasMore.value, true);
    query.loadMore();
    query.loadMore();
    await settled();
    assert.equal(shown(query), "a0 a1 a2 a3 a4 a5");
    assert.equal(calls.length, 2);
    titles.unshift("new");
    Model.changed(["Album"]);
    await settled();
    assert.equal(shown(query), "new a0 a1 a2 a3 a4");
    query.loadMore();
    await settled();
    assert.equal(shown(query), "new a0 a1 a2 a3 a4 a5 a6 a7");
    assert.equal(query.hasMore.value, false);
    sort.value = "y";
    await settled();
    assert.equal(shown(query), "new a0 a1");
});

test("a server that only counts is asked by the place in the list", async () => {
    adapter.list = counted;
    has(7);
    const query = new Query(Album, () => ({}), owner);
    await settled();
    // A row that is new at the start moves one that is here to the next page
    titles.unshift("new");
    query.loadMore();
    await settled();
    assert.equal(shown(query), "a0 a1 a2 a3 a4");
    assert.equal(query.total.value, 8);
    query.reload();
    await settled();
    assert.equal(shown(query), "new a0 a1 a2 a3 a4");
    assert.deepEqual(calls, ["0+3", "3+3", "0+6", "3+3"]);
    calls = [];
    has(2);
    assert.equal((await Album.list({maxRows: 50})).more, undefined);
    assert.deepEqual(calls, ["0+50"]);
});

test("more is not lost when the list is fetched again at the same time, whichever came first", async () => {
    has(8);
    const query = new Query(Album, () => ({maxRows: 3}), owner);
    await settled();
    query.loadMore();
    query.reload();
    await settled();
    assert.equal(shown(query), "a0 a1 a2 a3 a4 a5");
    query.reload();
    titles.unshift("new");
    query.loadMore();
    await settled();
    assert.equal(shown(query), "new a0 a1 a2 a3 a4 a5 a6 a7");
});

test("more that fails leaves the rows, is told, and can be asked for again", async () => {
    has(5);
    const failures: unknown[] = [];
    onLoadFailure(error => failures.push(error));
    const query = new Query(Album, () => ({maxRows: 3}), owner);
    await settled();
    serve = () => {
        throw new Error("down");
    };
    query.loadMore();
    await settled();
    assert.equal(shown(query), "a0 a1 a2");
    assert.equal(query.loading.value, false);
    assert.equal(failures.length, 1);
    serve = pages;
    query.loadMore();
    await settled();
    assert.equal(shown(query), "a0 a1 a2 a3 a4");
    assert.equal(query.error.value, undefined);
});

test("a query whose options are gone while more is on its way can load more later", async () => {
    has(8);
    const isAsked = signal(true);
    const query = new Query(Album, () => isAsked.value ? {maxRows: 3} : undefined, owner);
    await settled();
    query.loadMore();
    isAsked.value = false;
    await settled();
    assert.equal(query.loading.value, false);
    isAsked.value = true;
    await settled();
    query.loadMore();
    await settled();
    assert.equal(query.rows.value.length, 8);
});

test("a field that the row lacks is empty or as it was, as the adapter says", async () => {
    const album = Album.ingest({id: "x", title: "Blue", soldOutAt: "2026-01-01T00:00:00Z", label: "l", tracks: [{id: "t", title: "One", playTime: 3}]});
    const label = Track.ingest({id: "l", title: "Label"});
    serve = () => ({id: "x", label_id: "l", tracks: [{id: "t", title: "One"}]});
    Object.assign(adapter, {absentFields: "unsent"});
    await Album.fetch("x");
    assert.equal(album.title, "Blue");
    assert.equal(album.tracks[0]!.playTime, 3);
    Object.assign(adapter, {absentFields: "empty"});
    await Album.fetch("x");
    assert.equal(album.title, null);
    assert.equal(album.soldOutAt, null);
    assert.equal(album.tracks[0]!.playTime, null);
    assert.equal(album.tracks[0]!.title, "One");
    assert.equal(label.title, "Label");
    // @ts-expect-error it has to be said
    const silent: Adapter = {list: guided.list, get: guided.get};
    assert.throws(() => connect(silent), /does not say in `absentFields`/);
});

test("a save can have all of what an entity owns, with what is saved of it and nothing else", async () => {
    const album = Album.ingest({
        id: "y", title: "Blue", soldOutAt: null, label: "l", tracks: [{id: "1", title: "One", playTime: 1}, {id: "2", title: "Two", playTime: 2}],
    });
    const [first, second] = album.tracks as [Track, Track];
    first.playTime = 9;
    second.title = "Second";
    album.title = "Bluer";
    album.tracks = [...album.tracks, Track.create({title: "Three"})];
    let whole: Json;
    adapter.change = async (...given) => {
        whole = await given[4]();
        return guided.change!(...given);
    };
    serve = (_method, _address, body) => ({id: "y", title: "Blue", ...body});
    await first.save({only: [Track.fields.playTime], throughOwner: album});
    // What is changed and not in the save is not in it, but a list goes as it is
    assert.deepEqual(whole!, {
        id: "y", title: "Blue", soldOutAt: null, label: "l",
        tracks: [{id: "1", title: "One", playTime: 9}, {id: "2", title: "Two", playTime: 2}, {title: "Three"}],
    });
    assert.equal(calls[0], 'PATCH /albums/y {"tracks":[{"id":"1","title":"One","play_time":9},{"id":"2","title":"Two","play_time":2},{"title":"Three"}]}');
    // What is not here of it is fetched before, as a server that puts it in the place of what it has would empty that
    whole = null;
    calls = [];
    const listed = Album.ingest({id: "w", title: "Told", tracks: [{id: "3", title: "Three"}]});
    listed.title = "New";
    const has: JsonObject = {id: "w", title: "Told", sold_out_at: "2026-01-02T00:00:00.000Z", tracks: [{id: "3", title: "Three", play_time: 3}, {id: "4", title: "Four"}]};
    serve = (method, _address, body) => method === "GET" ? has : {...has, ...body};
    await listed.save();
    assert.deepEqual(whole, {
        id: "w", title: "New", soldOutAt: "2026-01-02T00:00:00.000Z", label: null,
        tracks: [{id: "3", title: "Three", playTime: 3}, {id: "4", title: "Four", playTime: null}],
    });
    assert.deepEqual(calls, ["GET /albums/w", 'PATCH /albums/w {"title":"New"}']);
});

test("a list has to say how many there are or where the next are", async () => {
    adapter.list = (async () => ({rows: []})) as never;
    await assert.rejects(Album.list(), /gave undefined as the total of Album.*give `next`/);
    adapter.list = async (_model, {after}) => ({rows: [{id: "q"}], next: after ?? "same"});
    await assert.rejects(Album.list({maxRows: 5}), /gave "same" as `next`/);
    adapter.list = async () => ({rows: [], next: ""});
    await assert.rejects(Album.list(), /as `next`/);
});
