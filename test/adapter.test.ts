import {beforeEach, test} from "node:test";
import assert from "node:assert/strict";
import {effect, signal} from "../src/core/signals.ts";
import {
    type Adapter, type Condition, type ConditionValue, connect, contains, type Entity, eq, every, Filter, ge, idIn, isIn, isNull,
    type Json, type ListRequest, lt, Model, ne, NotFoundError, onLoadFailure, Query, type ReadOnlyEntity, ReadOnlyModel, type Ref,
    type Row, some, sum,
} from "../src/data.ts";
import {changedList} from "../examples/rest/server.ts";

interface Author extends Entity<string> {
    name: string | null;
}

interface Chapter extends Entity {
    title: string | null;
}

interface Book extends Entity {
    title: string | null;
    pages: number | null;
    out: Date | null;
    printedAt: Date | null;
    author: Ref<Author> | null;
    chapters: Chapter[];
    cover: string | null;
}

interface Shelf extends ReadOnlyEntity {
    readonly books: number;
}

const Author = new Model<Author>("Author", "authors", {id: "string", name: "string"});
const Chapter = new Model<Chapter>("Chapter", "", {title: "string"});
const Book = new Model<Book>("Book", "books", {
    title: "string", pages: "number", out: "date", printedAt: "timestamp", author: {to: "Author"},
    chapters: {to: "Chapter", many: true, owned: true}, cover: "string",
});
const Shelf = new ReadOnlyModel<Shelf>("Shelf", "shelves", {books: "number"}, {basedOn: [Book]});

// Before there is an adapter, so it is asked for ahead of the tests
const asked = await Book.list().then(() => undefined, (error: Error) => error);

/** A server in memory, which does what it says of an adapter and nothing more. */
const tables = new Map<string, Map<string | number, Row>>();
const calls: string[] = [];
const tableOf = (name: string) => tables.get(name) ?? tables.set(name, new Map()).get(name)!;
let nextId = 100;

const valueAt = (row: Json, path: string): Json =>
    path.split(".").reduce<Json>((value, key) =>
        typeof value === "object" && value !== null ? (value as Record<string, Json>)[key] ?? null : key === "id" ? value : null, row);
const compare = (a: ConditionValue, operator: string, b: ConditionValue): boolean => {
    if (operator === "=" || operator === "!=") {
        // What has no value is not another value
        return (a === b) === (operator === "=") && (a !== null || b === null);
    }
    return a !== null && b !== null && (operator.startsWith("<") ? a < b : a > b || false) || (operator.endsWith("=") && a === b);
};

function fits(row: Row, condition: Condition): boolean {
    if (condition.kind === "every" || condition.kind === "some") {
        return condition.of[condition.kind]((one: Condition) => fits(row, one));
    }
    const value = valueAt(row, condition.field.name) as ConditionValue;
    switch (condition.kind) {
        case "compare":
            return compare(value, condition.operator, condition.value);
        case "compareFields":
            return compare(value, condition.operator, valueAt(row, condition.other.name) as ConditionValue);
        case "in":
            return condition.values.includes(value);
        case "contains":
            return String(value ?? "").toLowerCase().includes(String(condition.value).toLowerCase());
        case "month":
            return Number(String(value).slice(5, 7)) === condition.value;
        case "day":
            return Number(String(value).slice(8, 10)) === condition.value;
        case "any":
            return (value as unknown as Row[]).some(one => fits(one, condition.of));
    }
}

const withIds = (values: Record<string, Json>): Row => ({
    ...values,
    ...Array.isArray(values.chapters) && {
        chapters: values.chapters.map(chapter => typeof chapter === "object" ? {id: nextId++, ...chapter as object} : chapter),
    },
}) as Row;

const inMemory: Required<Omit<Adapter, "afterWrite">> = {
    absentFields: "unsent",

    async list(model, {filter, firstRow = 0, maxRows = Infinity, aggregates}) {
        calls.push(`list ${model.name}`);
        const rows = [...tableOf(model.name).values()].filter(row => !filter || fits(row, filter));
        return {
            rows: rows.slice(firstRow, firstRow + maxRows),
            total: rows.length,
            aggregates: aggregates.map(({field}) => rows.reduce((all, row) => all + Number(row[field.name] ?? 0), 0)),
        };
    },
    async get(model, ids) {
        calls.push(`get ${model.name} ${ids.join()}`);
        return ids.flatMap(id => tableOf(model.name).get(id) ?? []);
    },
    async create(model, values) {
        calls.push(`create ${model.name} ${JSON.stringify(values)}`);
        const row = withIds({id: nextId++, ...values});
        tableOf(model.name).set(row.id, row);
        return row;
    },
    async change(model, id, changes) {
        calls.push(`change ${model.name} ${id} ${JSON.stringify(changes)}`);
        const known = tableOf(model.name).get(id)!;
        const row = {...known, ...changes, ...changes.chapters && {
            chapters: changedList(known.chapters as Json[], changes.chapters, values => ({id: nextId++, ...values})),
        }} as Row;
        tableOf(model.name).set(id, row);
        return row;
    },
    async delete(model, id) {
        calls.push(`delete ${model.name} ${id}`);
        tableOf(model.name).delete(id);
    },
    async upload(model, id, field, file) {
        calls.push(`upload ${model.name} ${id} ${field} ${file.name}`);
        const row = {...tableOf(model.name).get(id)!, [field]: `/files/${file.name}`};
        tableOf(model.name).set(id, row);
        return row;
    },
    async act(model, id, {name}, values) {
        calls.push(`act ${model.name} ${id} ${name} ${JSON.stringify(values)}`);
        return tableOf(model.name).get(id);
    },
};

/** The one adapter of this page. A test puts another operation in its place, or none, until the next one begins. */
const adapter: Adapter = {...inMemory};
connect(adapter);

const settled = () => new Promise(resolve => setTimeout(resolve));
const put = (model: string, ...rows: Row[]) => rows.forEach(row => tableOf(model).set(row.id, row));

beforeEach(() => {
    Object.assign(adapter, inMemory);
    tables.clear();
    calls.length = 0;
});

test("what is asked for before there is an adapter says that one is missing, and there is one only", () => {
    assert.match(asked!.message, /Book was asked for before there was a way to the server\. Call connect\(adapter\)/);
    assert.throws(() => connect(inMemory), /called a second time.*one adapter for the whole application/);
});

test("an entity is created, changed, given a file and deleted through the adapter", async () => {
    const book = Book.create({title: "Emma", out: new Date(1815, 11, 23), chapters: [Chapter.create({title: "One"})]});
    await book.save();
    assert.equal(book.id, 100);
    assert.equal(book.chapters[0]!.id, 101);
    book.pages = 400;
    book.chapters[0]!.title = "First";
    book.chapters = [...book.chapters, Chapter.create({title: "Two"})];
    book.chooseFile(Book.fields.cover, new File(["png"], "emma.png"));
    await book.save();
    assert.equal(book.cover, "/files/emma.png");
    assert.equal(book.chapters[1]!.title, "Two");
    assert.ok(!book.isDirty);
    await book.delete();
    assert.deepEqual(calls, [
        `create Book {"title":"Emma","out":"1815-12-23","chapters":[{"title":"One"}]}`,
        `change Book 100 {"pages":400,"chapters":{"added":[{"title":"Two"}],"changed":[{"id":101,"title":"First"}],"removed":[]}}`,
        "upload Book 100 cover emma.png",
        "delete Book 100",
    ]);
});

test("references that are needed at the same moment are got in one call, and one that does not exist stays empty", async () => {
    put("Author", {id: "jane", name: "Jane"}, {id: "leo", name: "Leo"});
    const books = [["jane", 1], ["leo", 2], ["jane", 3], ["nobody", 4]].map(([author, id]) => Book.ingest({id: id!, author: author!}));
    const names: unknown[] = [];
    const reading = effect(() => void (names[0] = books.map(book => book.author?.loaded?.name)));
    await settled();
    reading.dispose();
    assert.deepEqual(names[0], ["Jane", "Leo", "Jane", undefined]);
    assert.deepEqual(calls, ["get Author jane,leo,nobody"]);
});

test("one that does not exist is an error for who asked for it, and an answer for who follows it", async () => {
    await assert.rejects(Shelf.fetch(9), (error: Error) => error instanceof NotFoundError && /no Shelf 9/.test(error.message));
    const failures: unknown[] = [];
    onLoadFailure(error => failures.push(error));
    const shelf = Shelf.follow(() => 9, {effect});
    await settled();
    assert.equal(shelf.loading.value, false);
    assert.equal(shelf.value, undefined);
    assert.equal(shelf.error.value, undefined);
    assert.deepEqual(failures, []);
});

test("a filter is a tree that says what the fields are, with days as days", async () => {
    let request: ListRequest | undefined;
    adapter.list = (model, given) => {
        request = given;
        return inMemory.list(model, given);
    };
    put("Book",
        {id: 1, title: "Emma", pages: 400, out: "1815-12-23", author: "jane"},
        {id: 2, title: "War and Peace", pages: 1200, out: "1869-01-01", author: "leo"},
        {id: 3, title: "Untitled", pages: null, out: null, author: null});
    const {title, pages, out, author, printedAt} = Book.fields;
    const found = async (filter: Filter) => (await Book.list({filter})).rows.map(book => book.id);

    assert.deepEqual(await found(ge(out, new Date(1869, 0, 1))), [2]);
    assert.deepEqual(request!.filter, {kind: "compare", field: {name: "out", kind: "date"}, operator: ">=", value: "1869-01-01"});
    assert.deepEqual(await found(eq(author, Author.ingest("jane"))), [1]);
    assert.deepEqual(request!.filter, {kind: "compare", field: {name: "author.id", kind: "string"}, operator: "=", value: "jane"});
    assert.deepEqual(await found(isNull(author)), [3]);
    assert.deepEqual(await found(every(contains(title, "E"), lt(pages, 500))), [1]);
    assert.deepEqual(await found(every(every(ne(title, "Emma"), ge(pages, 1)), isIn(author, ["leo"]))), [2]);
    assert.equal(request!.filter?.kind === "every" && request!.filter.of.length, 3);
    assert.deepEqual(await found(some(eq(title, "Emma"), idIn([3]))), [1, 3]);
    await found(lt(printedAt, new Date(0)));
    assert.equal(request!.filter?.kind === "compare" && request!.filter.value, "1970-01-01T00:00:00.000Z");

    // Every row is asked for without a filter, and no row is not asked for at all
    for (const all of [Filter.all, every(), every(Filter.all, Filter.all), some(Filter.all, eq(pages, 1))]) {
        assert.equal((await found(all)).length, 3);
        assert.ok(!("filter" in request!));
    }
    calls.length = 0;
    for (const none of [Filter.none, some(), isIn(pages, []), idIn([]), every(eq(pages, 1), Filter.none)]) {
        assert.deepEqual(await Book.list({filter: none, aggregates: [sum(pages)]}), {rows: [], total: 0, aggregates: new Map()});
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(await found(some(Filter.none, eq(pages, 400))), [1]);
});

test("sums come back for what they were asked of, and the total is of every row", async () => {
    put("Book", {id: 1, pages: 400}, {id: 2, pages: 1200});
    const pages = sum(Book.fields.pages);
    const page = await Book.list({maxRows: 1, aggregates: [pages]});
    assert.equal(page.rows.length, 1);
    assert.equal(page.total, 2);
    assert.equal(page.aggregates.get(pages), 1600);
});

test("a list may have ids in the place of rows, and those that are not known are got in one call", async () => {
    Book.ingest({id: 51, title: "Emma"});
    put("Book", {id: 52, title: "Persuasion"}, {id: 53, title: "Sanditon"});
    adapter.list = async () => ({rows: [53, 51, 52], total: 3});
    const {rows, total} = await Book.list();
    assert.deepEqual(rows.map(book => book.title), ["Sanditon", "Emma", "Persuasion"]);
    assert.equal(total, 3);
    await Book.list();
    assert.deepEqual(calls, ["get Book 53,52"]);
});

test("an id among rows is not asked for when the entity is written out later in the answer", async () => {
    interface Part extends Entity {
        name: string | null;
        whole: Ref<Part> | null;
    }

    const Part = new Model<Part>("Part", "parts", {name: "string", whole: {to: "Part"}});
    adapter.list = async () => ({rows: [1, {id: 2, name: "Wheel", whole: {id: 1, name: "Car", whole: null}}], total: 2});
    assert.deepEqual((await Part.list()).rows.map(part => part.name), ["Car", "Wheel"]);
    assert.deepEqual(calls, []);
});

test("an id in a list that does not exist is left out, and the list goes on where the server was", async () => {
    put("Book", {id: 61, title: "Emma"}, {id: 63, title: "Sanditon"});
    const all = [61, 62, 63];
    const asked: unknown[] = [];
    adapter.list = async (_model, {firstRow = 0, maxRows}) => {
        asked.push([firstRow, maxRows]);
        return {rows: all.slice(firstRow, firstRow + 2), total: all.length};
    };
    const {rows, more} = await Book.list({maxRows: 3});
    assert.deepEqual(rows.map(book => book.id), [61, 63]);
    assert.deepEqual(asked, [[0, 3], [2, 1]]);
    assert.equal(more, undefined);
});

test("a list fails when the entities of its ids cannot be got", async () => {
    adapter.list = async () => ({rows: [71], total: 1});
    adapter.get = () => Promise.reject(new Error("The server is away"));
    await assert.rejects(Book.list(), /The server is away/);
    put("Book", {id: 71, title: "Emma"});
    adapter.get = inMemory.get;
    assert.equal((await Book.list()).rows[0]!.title, "Emma");
});

test("what the application adds goes to the adapter as it is", async () => {
    const extras: unknown[] = [];
    adapter.list = (model, request) => {
        extras.push(request.extras);
        return inMemory.list(model, request);
    };
    adapter.create = (model, values, given) => {
        extras.push(given);
        return inMemory.create(model, values, given);
    };
    await Book.list({maxRows: 5, path: "books/new", query: {year: 7}});
    await Book.create({title: "Copy"}).save({only: [], createAt: "books/copy/1"});
    assert.deepEqual(extras, [{path: "books/new", query: {year: 7}}, {createAt: "books/copy/1"}]);
});

test("nothing follows what the adapter reads", async () => {
    const token = signal("a");
    adapter.list = (model, request) => {
        calls.push(token.value);
        return inMemory.list(model, request);
    };
    const running: { dispose(): void }[] = [];
    new Query(Book, () => ({}), {effect: body => running.push(effect(body))});
    await settled();
    token.value = "b";
    await settled();
    running.forEach(one => one.dispose());
    assert.deepEqual(calls, ["a", "list Book"]);
});

test("an answer that is not what an adapter gives is refused where it comes in, with the operation and the model", async () => {
    const broken = (operations: { [Name in keyof Adapter]?: () => unknown }) =>
        Object.assign(adapter, inMemory, Object.fromEntries(Object.entries(operations).map(([name, answer]) => [name, async () => answer()])));
    broken({list: () => ({data: []})});
    await assert.rejects(Book.list(), /list of the adapter gave undefined for Book and not a list of rows/);
    broken({list: () => undefined});
    await assert.rejects(Book.list(), /gave undefined for Book/);
    broken({list: () => ({rows: []})});
    await assert.rejects(Book.list(), /gave undefined as the total of Book/);
    broken({list: () => ({rows: [{title: "Emma"}], total: 1})});
    await assert.rejects(Book.list(), /gave \{"title":"Emma"\} for Book, where a row has an id that is a number/);
    broken({list: () => ({rows: ["7"], total: 1})});
    await assert.rejects(Book.list(), /gave "7" for Book, where a row has an id that is a number/);
    broken({get: () => [7]});
    await assert.rejects(Book.fetch(7), /get of the adapter gave 7 for Book/);
    broken({list: () => ({rows: [], total: 0})});
    await assert.rejects(Book.list({aggregates: [sum(Book.fields.pages)]}), /asked for 1 aggregates of Book and gave undefined/);
    broken({get: () => [{id: 8}]});
    await assert.rejects(Book.fetch(7), /asked for Book 7 and gave 8/);
    broken({get: () => [{id: "7"}]});
    await assert.rejects(Book.fetch(7), /id that is a number/);
    broken({create: () => ({title: "Emma"}), change: () => ({id: 8})});
    await assert.rejects(Book.create({title: "Emma"}).save(), /create of the adapter gave/);
    const book = Book.ingest({id: 7, title: "Emma"});
    book.title = "Persuasion";
    await assert.rejects(book.save(), /change of the adapter was given Book 7 and answered with 8/);
    assert.ok(book.isDirty);
});

test("an adapter that only reads says so when something is saved", async () => {
    Object.assign(adapter, {create: undefined, change: undefined, delete: undefined, upload: undefined});
    const book = Book.ingest({id: 7, title: "Emma"});
    book.title = "Persuasion";
    await assert.rejects(book.save(), /The adapter has no change, which Book needs/);
    await assert.rejects(Book.create({title: "Emma"}).save(), /has no create/);
    await assert.rejects(book.delete(), /has no delete/);
    // Before the fields are saved, as the save would otherwise be half done
    assert.throws(() => book.chooseFile(Book.fields.cover, new File([], "a.png")), /has no upload/);
});
