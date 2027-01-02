import {beforeEach, test} from "node:test";
import assert from "node:assert/strict";
import {ApiError, rest} from "../examples/rest/adapter.ts";
import {headerOf, queryOf} from "../examples/rest/protocol.ts";
import {serve, type Table} from "../examples/rest/server.ts";
import {
    any, asc, connect, contains, countDistinct, desc, type Entity, eq, every, type Filter, Filter as Filters, ge, gt, idIn, inMonth, isIn, isNull,
    type Json, lt, Model, ne, NotFoundError, notNull, onDay, type Ref, type Row, some, sum,
} from "../src/data.ts";

/** The adapter and the server of `examples/rest`, one against the other. */

interface Customer extends Entity {
    name: string | null;
}

interface Item extends Entity {
    text: string | null;
    price: number | null;
    due: Date | null;
}

interface Bill extends Entity {
    number: number | null;
    date: Date | null;
    sentAt: Date | null;
    paid: boolean;
    note: string | null;
    customer: Ref<Customer> | null;
    items: Item[];
    settings: unknown;
    scan: string | null;
}

const Customer = new Model<Customer>("Customer", "customers", {name: "string"});
const Item = new Model<Item>("Item", "", {text: "string", price: "number", due: "date"});
const Bill = new Model<Bill>("Bill", "bills", {
    number: "number", date: "date", sentAt: "timestamp", paid: "boolean", note: "string", customer: {to: "Customer"},
    items: {to: "Item", many: true, owned: true}, settings: {json: "merged"}, scan: "string",
});
const send = Bill.action<{ to: string }>("send");

const tables = {
    customers: {columns: {name: "string"}, rows: new Map()},
    items: {columns: {text: "string", price: "number", due: "date"}},
    bills: {
        columns: {
            number: "number", date: "date", sentAt: "timestamp", paid: "boolean", note: "string", customer: {to: "customers"},
            items: {to: "items", many: true, owned: true}, settings: "json", scan: "string",
        },
        readOnly: ["sentAt"],
        long: ["note"],
        actions: {send: (row: Row, {to}) => ({...row, sentAt: "2026-12-31T10:00:00.000Z", note: `sent to ${String(to)}`})},
        rows: new Map(),
    },
} satisfies Record<string, Table>;

interface Exchange {
    request: Request;
    line: string;
    status: number;
}

let exchanges: Exchange[] = [];
let failing = 0;
let server = serve(tables);
globalThis.fetch = async (address, init) => {
    if (failing-- > 0) {
        throw new TypeError("offline");
    }
    const request = new Request(new URL(String(address), "https://example.org"), init);
    const response = await server(request.clone());
    exchanges.push({request, line: `${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`, status: response.status});
    return response;
};
const adapter = rest();
connect(adapter);

const lines = () => exchanges.map(({line, status}) => `${line} ${status}`);
/** What the last request asked for, as the server reads it. */
const asked = () => queryOf(exchanges.at(-1)!.request.headers.get("List-Query")!) as Record<string, Json>;
const bill = (id: number, values: Record<string, Json>): void => void tables.bills.rows.set(id, {
    id, number: id, date: null, sentAt: null, paid: false, note: null, customer: null, items: [], settings: null, scan: null, ...values,
});

beforeEach(() => {
    tables.customers.rows.clear();
    tables.bills.rows.clear();
    tables.customers.rows.set(1, {id: 1, name: "Ada"}).set(2, {id: 2, name: "Åke Ölund 🙂"});
    bill(11, {date: "2026-01-31", paid: true, customer: 1, note: "It's \"here\"\\", items: [{id: 101, text: "Coffee", price: 2, due: "2026-02-01"}, {id: 102, text: "Cake", price: 9, due: null}]});
    bill(12, {date: "2026-12-30", customer: 2, sentAt: "2026-12-30T08:00:00.000Z", items: [{id: 103, text: "Coffee", price: 7, due: "2026-12-31"}]});
    bill(13, {number: null, note: "=1+1", items: [{id: 104, text: "Tea", price: null, due: null}]});
    server = serve(tables);
    exchanges = [];
    failing = 0;
});

test("every condition is understood as JuiS means it", async () => {
    const {id, number, date, sentAt, paid, note, customer, items} = Bill.fields;
    const found = async (filter: Filter) => (await Bill.list({filter, orderBy: [asc(id)]})).rows.map(one => one.id);
    const expected: [Filter, number[]][] = [
        [Filters.all, [11, 12, 13]],
        [eq(paid, false), [12, 13]],
        [every(eq(paid, false), notNull(customer)), [12]],
        [some(eq(number, 11), eq(number, 12)), [11, 12]],
        // What has no value is not another one, nor less than one
        [ne(number, 11), [12]],
        [lt(number, 100), [11, 12]],
        [isNull(number), [13]],
        [ge(date, new Date(2026, 11, 30)), [12]],
        [gt(sentAt, new Date(0)), [12]],
        [eq(number, id), [11, 12]],
        [inMonth(date, 1), [11]],
        [onDay(date, 30), [12]],
        [contains(note, "IT'S \"h"), [11]],
        [contains(Bill.fieldAt("customer.name"), "ölund 🙂"), [12]],
        [isNull(Bill.fieldAt("customer.name")), [13]],
        [eq(customer, Customer.ingest(1)), [11]],
        [isNull(customer), [13]],
        [isIn(customer, [1, 2]), [11, 12]],
        [isIn(number, [11, null as never]), [11, 13]],
        [idIn([13, 12, 99]), [12, 13]],
        [eq(Bill.fieldAt("items.price"), 9), [11]],
        [isNull(Bill.fieldAt("items.due")), [11, 13]],
        [eq(Bill.fieldAt("items.due"), new Date(2026, 11, 31)), [12]],
        // Two items together have both of the first, and one has both of the second
        [every(eq(Bill.fieldAt("items.text"), "Coffee"), gt(Bill.fieldAt("items.price"), 5)), [11, 12]],
        [any(items, every(eq(Item.fields.text, "Coffee"), gt(Item.fields.price, 5))), [12]],
        [any(items, Filters.all), [11, 12, 13]],
    ];
    for (const [filter, ids] of expected) {
        assert.deepEqual(await found(filter), ids, JSON.stringify(filter.condition));
    }
    assert.ok(exchanges.every(({line, status}) => line === "GET /api/bills" && status === 200));
    exchanges = [];
    assert.deepEqual(await found(any(items, Filters.none)), []);
    assert.deepEqual(exchanges, []);
    assert.throws(() => any(items, eq(Customer.fields.name, "Ada")), /is of name, which Item has not/);
});

test("a list is asked for in one header, and the address says nothing of what is searched for", async () => {
    const {number, note, id} = Bill.fields;
    const [total, customers] = [sum(Bill.fields.number), countDistinct(Bill.fieldAt("customer.id"))];
    const page = await Bill.list({
        orderBy: [desc(Bill.fields.date), asc(id)], firstRow: 1, maxRows: 1, aggregates: [total, customers], search: {text: "Ö", fields: [Bill.fieldAt("customer.name"), note], orderBy: [number]},
    });
    assert.deepEqual(lines(), ["GET /api/bills 200"]);
    const header = exchanges[0]!.request.headers.get("List-Query")!;
    assert.match(header, /^"[\x20-\x7e]*"$/);
    assert.deepEqual(asked(), {
        sort: ["-date", "id"], search: {text: "Ö", fields: ["customer.name", "note"], sort: ["number"]}, skip: 1, limit: 1,
        aggregates: [["sum", "number"], ["countDistinct", "customer.id"]],
    });
    assert.deepEqual([page.rows.length, page.total, page.aggregates.get(total), page.aggregates.get(customers)], [0, 1, 12, 1]);
    const sorted = async (...orderBy: Parameters<typeof asc>[0][]) => (await Bill.list({orderBy: orderBy.map(desc) as never})).rows.map(one => one.id);
    assert.deepEqual(await sorted(number as never), [12, 11, 13]);
    // Those that start with it come first
    tables.customers.rows.set(3, {id: 3, name: "Bo Ada"});
    const matches = await Customer.list({search: {text: "ad", fields: [Customer.fields.name], orderBy: [Customer.fields.name]}, orderBy: [desc(Customer.fields.id)]});
    assert.deepEqual(matches.rows.map(one => one.id), [1, 3]);
});

test("a text in a header comes out as it was, and what is too long for one is the content of a QUERY", async () => {
    for (const text of ["a\"b\\c\n\t", "åäö 🙂 \u007f \u0000 日本", ""]) {
        const query = {where: ["=", "note", text]} as const;
        const header = headerOf({where: [...query.where]})!;
        assert.match(header, /^"[\x20-\x7e]*"$/);
        assert.deepEqual(queryOf(header), query);
    }
    const ids = Array.from({length: 400}, (_, index) => 1000 + index);
    assert.equal((await Bill.list({filter: some(idIn([11, ...ids]), eq(Bill.fields.note, "ö"))})).rows.length, 1);
    assert.deepEqual(lines(), ["QUERY /api/bills 200"]);
    assert.equal(exchanges[0]!.request.headers.has("List-Query"), false);
    assert.equal(exchanges[0]!.request.headers.get("Content-Type"), "application/json");
    await Bill.list({filter: some(idIn([11, ...ids]), eq(Bill.fields.note, "ö"))});
    assert.equal(lines().at(-1), "QUERY /api/bills 304");
});

test("a list that is as it was is not sent again, and one that is not is", async () => {
    const list = async () => (await Bill.list({orderBy: [asc(Bill.fields.id)], maxRows: 7})).rows.map(one => one.number);
    assert.deepEqual(await list(), [11, 12, null]);
    assert.deepEqual(await list(), [11, 12, null]);
    bill(13, {number: 14});
    assert.deepEqual(await list(), [11, 12, 14]);
    // Changed and changed back by somebody: the page has the value between those until the list says otherwise
    bill(13, {number: 15});
    await Bill.fetch(13);
    bill(13, {number: 14});
    assert.deepEqual(await list(), [11, 12, 14]);
    assert.deepEqual(lines(), ["GET /api/bills 200", "GET /api/bills 304", "GET /api/bills 200", "GET /api/bills/13 200", "GET /api/bills 304"]);
});

test("a list leaves out what is long, which is got when a page shows it, for many at once", async () => {
    const {rows} = await Bill.list({orderBy: [asc(Bill.fields.id)], maxRows: 2});
    assert.throws(() => rows[0]!.note, /has not sent it/);
    await Promise.all(rows.map(one => one.loadIfNeeded()));
    assert.deepEqual(rows.map(one => one.note), ["It's \"here\"\\", null]);
    assert.deepEqual(asked(), {where: ["in", "id", [11, 12]], limit: 2, whole: true});
    assert.equal(exchanges.length, 2);
});

test("an entity is made, changed, given a file, sent and deleted", async () => {
    const made = Bill.create({number: 20, customer: Customer.ingest(1), items: [Item.create({text: "Tea", price: 3})], settings: {mail: {to: "a", cc: "b"}}});
    await made.save();
    const row = () => tables.bills.rows.get(made.id) as Row & { items: Row[]; settings: Json };
    assert.equal(made.customer!.id, 1);
    // Somebody else adds one meanwhile, which stays
    row().items.push({id: 999, text: "Milk", price: 1, due: null});
    made.items[0]!.price = 4;
    made.items = [...made.items, Item.create({text: "Bun"})];
    made.settings = {mail: {to: "c"}};
    made.chooseFile(Bill.fields.scan, new File(["%PDF"], "scan.pdf", {type: "application/pdf"}));
    await made.save();
    assert.deepEqual(row().items.map(one => [one.text, one.price]), [["Tea", 4], ["Milk", 1], ["Bun", null]]);
    assert.deepEqual(row().settings, {mail: {to: "c"}});
    assert.deepEqual(made.items.map(one => one.text), ["Tea", "Milk", "Bun"]);
    const file = await fetch(made.scan!);
    assert.deepEqual([await file.text(), file.headers.get("Content-Type"), file.headers.get("Content-Security-Policy")], ["%PDF", "application/pdf", "sandbox"]);
    await send(made, {to: "Ada"});
    assert.deepEqual([made.sentAt?.getUTCDate(), made.note], [31, "sent to Ada"]);
    tables.bills.rows.delete(made.id);
    await made.delete();
    const address = `/api/bills/${made.id}`;
    assert.deepEqual(lines(), [
        "POST /api/bills 201", `PATCH ${address} 200`, `PUT ${address}/scan 200`, `GET ${made.scan} 200`, `POST ${address}/send 200`, `DELETE ${address} 404`,
    ]);
    await assert.rejects(Bill.fetch(12345), NotFoundError);
});

test("a server says what was wrong as a problem, and its words are those of the error", async () => {
    const one = await Bill.fetch(11);
    const refused = async (work: Promise<unknown>) => work.then(() => undefined, (error: ApiError) => [error.status, error.message]);
    Object.defineProperty(tables.bills, "readOnly", {value: ["sentAt", "number"], configurable: true, writable: true});
    one.number = 5;
    assert.deepEqual(await refused(one.save()), [422, "number cannot be set"]);
    one.revert();
    tables.bills.readOnly = ["sentAt"];
    const ask = async (method: string, path: string, headers: Record<string, string> = {}, body?: string) => {
        const response = await server(new Request(`https://example.org/api/${path}`, {method, headers, body: body ?? null}));
        return [response.status, (await response.json() as { detail: string }).detail];
    };
    const list = (query: unknown) => ask("GET", "bills", {"List-Query": JSON.stringify(JSON.stringify(query))});
    const json = {"Content-Type": "application/json"};
    assert.deepEqual(await list({where: ["=", "password", "a"]}), [400, "There is no field password"]);
    assert.deepEqual(await list({sort: ["customer.constructor"]}), [400, "There is no field customer.constructor"]);
    assert.deepEqual(await list({sort: ["number.x"]}), [400, "number.x goes through what is no reference"]);
    assert.deepEqual(await list({where: ["drop", "number", 1]}), [400, '"drop" is no condition']);
    assert.deepEqual(await list({where: ["=", "number", {field: "password"}]}), [400, "There is no field password"]);
    assert.deepEqual(await list({limit: "all"}), [400, "limit is a number of rows"]);
    assert.deepEqual(await list({everything: true}), [400, "There is no everything in a query"]);
    assert.deepEqual(await list({where: Array.from({length: 300}).reduce<unknown>(where => ["and", where], ["=", "id", 1])}), [400, "There may be 200 conditions"]);
    assert.deepEqual(await ask("GET", "bills", {"List-Query": "{}"}), [400, "The header List-Query is not JSON in a String of RFC 9651"]);
    // What the form of another site can send
    assert.equal((await ask("POST", "bills/11/send", {"Content-Type": "text/plain"}, "{}"))[0], 415);
    assert.deepEqual(await ask("PATCH", "bills/11", json, '{"id":12}'), [422, "id cannot be set"]);
    assert.deepEqual(await ask("PATCH", "bills/11", json, '{"items":{"added":[{"text":"a","owner":1}],"changed":[],"removed":[]}}'), [422, "owner cannot be set"]);
    assert.deepEqual(await ask("PATCH", "bills/11", json, "{"), [400, "The content is not JSON"]);
    assert.equal((await ask("DELETE", "bills"))[0], 405);
    assert.equal((await ask("GET", "constructor"))[0], 404);
    const {error} = console;
    console.error = () => undefined;
    try {
        // Nothing of the inside is told
        assert.deepEqual(await ask("PATCH", "bills/11", json, '{"items":{"added":5}}'), [500, "Something went wrong. It is in the log of the server."]);
    } finally {
        console.error = error;
    }
});

test("what reads is tried again when the network fails, and what writes is not", async context => {
    context.mock.timers.enable({apis: ["setTimeout"]});
    const passing = async <T>(work: Promise<T>): Promise<T> => {
        let isDone = false;
        const done = work.finally(() => isDone = true);
        done.catch(() => undefined);
        for (let round = 0; round < 50 && !isDone; round++) {
            await new Promise(resolve => setImmediate(resolve));
            context.mock.timers.tick(5000);
        }
        return done;
    };
    failing = 2;
    assert.equal((await passing(Bill.list())).rows.length, 3);
    failing = 3;
    await assert.rejects(passing(Bill.fetch(11)), /offline/);
    failing = 0;
    const one = await Bill.fetch(11);
    exchanges = [];
    failing = 1;
    one.number = 77;
    await assert.rejects(passing(one.save()), /offline/);
    assert.deepEqual(exchanges, []);
});

test("the rows of a list come as a file too", async () => {
    const columns = [Bill.fields.number, Bill.fields.note, Bill.fieldAt("customer.name"), Bill.fieldAt("items.text")];
    const file = await adapter.fileOf(Bill, columns as never, {orderBy: [asc(Bill.fields.id)]});
    assert.equal(await file.text(), [
        "number,note,customer.name,items.text",
        '11,"It\'s ""here""\\",Ada,Coffee Cake',
        "12,,Åke Ölund 🙂,Coffee",
        ",'=1+1,,Tea", "",
    ].join("\r\n"));
    assert.equal(exchanges[0]!.line, "GET /api/bills");
    assert.equal(await (await adapter.fileOf(Bill, [Bill.fields.number], {filter: Filters.none})).text(), "number\r\n");
});
