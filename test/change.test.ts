import {beforeEach, test} from "node:test";
import assert from "node:assert/strict";
import {effect} from "../src/core/signals.ts";
import {type Adapter, connect, type Entity, type JsonObject, Model, type Ref, type Row} from "../src/data.ts";
import {changedList} from "../examples/rest/server.ts";

interface Line extends Entity {
    text: string | null;
    locked: boolean | null;
}

interface Bill extends Entity {
    note: string | null;
    price: number | null;
    locked: boolean | null;
    extra: unknown;
    lines: Line[];
    owner: Ref<Bill> | null;
}

const Line = new Model<Line>("Line", "", {text: "string", locked: "boolean"});
const Bill = new Model<Bill>("Bill", "bills", {
    note: "string", price: "number", locked: "boolean", extra: {json: "merged"}, lines: {to: "Line", many: true, owned: true},
    owner: {to: "Bill"},
});

let calls: string[] = [];
let refusals: (Error | undefined)[] = [];
let gate: Promise<unknown> | undefined;
let lineId = 900;
const rows = new Map<number, Row>();
const own: Adapter = {
    absentFields: "unsent",
    async list() {
        return {rows: [...rows.keys()], total: rows.size};
    },
    async get(_model, ids) {
        calls.push(`get ${ids.join()}`);
        return ids.flatMap(id => rows.get(id as number) ?? []);
    },
    async create(_model, values) {
        return {id: 500, ...values} as Row;
    },
    async change(_model, id, changes) {
        calls.push(JSON.stringify(changes));
        await gate;
        const refusal = refusals.shift();
        if (refusal) {
            throw refusal;
        }
        const row = rows.get(id as number)!;
        const {lines, extra, ...plain} = changes;
        Object.assign(row, plain);
        if (extra) {
            row.extra = {...row.extra as object, ...extra as object};
        }
        if (lines) {
            row.lines = changedList(row.lines as JsonObject[], lines, values => ({id: lineId++, ...values}));
        }
        return structuredClone(row);
    },
};
const adapter: Adapter = {...own};
connect(adapter);

const settled = () => new Promise(resolve => setTimeout(resolve));
const no = new Error("Not now");
let nextId = 1;
function billOf(more: JsonObject = {}): Bill {
    const id = nextId;
    nextId += 10;
    const row = {
        id, note: null, price: 1, locked: false, extra: {a: 1, b: 1}, owner: null,
        lines: [{id: id + 1, text: "one", locked: false}, {id: id + 2, text: "two", locked: false}], ...more,
    } as Row;
    rows.set(id, row);
    return Bill.ingest(structuredClone(row));
}

beforeEach(() => {
    Object.assign(adapter, own);
    delete Bill.beforeSave;
    rows.clear();
    calls = [];
    refusals = [];
    gate = undefined;
});

/** Holds the answers of the server back until it is called. */
function hold(): () => void {
    let open = () => {};
    gate = new Promise<void>(resolve => open = resolve);
    return open;
}

test("a value that is put back while the other one is on its way is sent as well", async () => {
    const bill = billOf();
    const open = hold();
    bill.locked = true;
    const first = bill.save();
    await settled();
    bill.locked = false;
    const second = bill.save();
    open();
    await Promise.all([first, second]);
    assert.equal(bill.locked, false);
    assert.deepEqual(calls, ['{"locked":true}', '{"locked":false}']);
    // When the first one is refused, there is nothing left to send
    refusals = [no];
    calls = [];
    bill.locked = true;
    const refused = bill.save();
    bill.locked = false;
    await assert.rejects(refused);
    assert.equal(bill.isDirty, false);
});

test("an entity that was missing once is asked for again when a list has its id", async () => {
    await assert.rejects(Bill.fetch(4001));
    await Bill.ingest(4001).loadIfNeeded();
    rows.set(4001, {id: 4001, price: 3} as Row);
    assert.deepEqual((await Bill.list()).rows.map(bill => bill.price), [3]);
});

test("exactly what is set is sent, and it shows at once", async () => {
    const bill = billOf();
    bill.note = "typed";
    const saved = bill.saveChange(it => it.price = 2);
    assert.equal(bill.price, 2);
    assert.equal(await saved, bill);
    assert.deepEqual(calls, ['{"price":2}']);
    assert.deepEqual([bill.note, bill.isDirty, Bill.fields.price.isDirty(bill)], ["typed", true, false]);
    await bill.saveChange(it => it.price = 2);
    await bill.saveChange(() => {});
    assert.equal(calls.length, 1);
    // What the form has too is still what is decided
    await bill.saveChange(it => it.note = "typed");
    assert.deepEqual([calls[1], bill.isDirty], ['{"note":"typed"}', false]);
});

test("a refused change is taken back, and nothing else is", async () => {
    const bill = billOf();
    bill.note = "typed";
    bill.price = 5;
    refusals = [no];
    const shown: (number | null)[] = [];
    const watching = effect(() => shown.push(bill.price));
    await assert.rejects(bill.saveChange(it => {
        it.price = 2;
        it.locked = true;
    }), no);
    // The form had 5 there, which is not saved either
    assert.deepEqual([bill.note, bill.price, bill.locked], ["typed", 5, false]);
    assert.deepEqual(shown, [5, 2, 5]);
    watching.dispose();
    await settled();
    assert.deepEqual(calls, ['{"price":2,"locked":true}', `get ${bill.id}`]);
});

test("what the server saved without an answer coming is there after it is fetched again", async () => {
    const bill = billOf();
    adapter.change = async (...given) => {
        await own.change!(...given);
        throw new Error("The connection is gone");
    };
    await assert.rejects(bill.saveChange(it => it.price = 2));
    await settled();
    assert.deepEqual([bill.price, bill.isDirty], [2, false]);
    adapter.change = async () => {
        throw no;
    };
    adapter.get = async () => {
        throw new Error("Still gone");
    };
    await assert.rejects(bill.saveChange(it => it.price = 3), no);
    await settled();
    assert.equal(bill.price, 2);
});

test("a change is of what the entity owns too, as locking a bill with its lines", async () => {
    const bill = billOf();
    bill.lines[0]!.text = "typed";
    const [one, two] = bill.lines as [Line, Line];
    const lock = () => bill.saveChange(it => {
        it.locked = true;
        it.lines.forEach(line => line.locked = true);
    });
    refusals = [no];
    await assert.rejects(lock());
    assert.deepEqual([bill.locked, one.locked, two.locked, one.text], [false, false, false, "typed"]);
    calls = [];
    await lock();
    assert.equal(calls.at(-1), `{"locked":true,"lines":{"added":[],"changed":[{"id":${one.id},"locked":true},{"id":${two.id},"locked":true}],"removed":[]}}`);
    assert.deepEqual([bill.locked, one.locked, one.text, Line.fields.locked.isDirty(one)], [true, true, "typed", false]);
    calls = [];
    await two.saveChange(line => line.text = "2", {throughOwner: bill});
    assert.deepEqual(calls, [`{"lines":{"added":[],"changed":[{"id":${two.id},"text":"2"}],"removed":[]}}`]);
});

test("lines are added and removed, and come back when that is refused", async () => {
    const bill = billOf();
    const [one, two] = bill.lines as [Line, Line];
    const swap = () => bill.saveChange(it => it.lines = [two, Line.create({text: "new"})]);
    refusals = [no];
    await assert.rejects(swap());
    assert.deepEqual([bill.lines, bill.isDirty], [[one, two], false]);
    calls = [];
    await swap();
    assert.deepEqual(calls, [`{"lines":{"added":[{"text":"new"}],"changed":[],"removed":[${one.id}]}}`]);
    assert.deepEqual(bill.lines.map(line => line.text), ["two", "new"]);
    assert.equal(bill.isDirty, false);
});

test("of a merged field the keys are sent and taken back that were set", async () => {
    const bill = billOf();
    const a = Bill.findField("extra.a", "number")!;
    Bill.findField("extra.b", "number")!.set(bill, 7);
    refusals = [no];
    await assert.rejects(bill.saveChange(it => a.set(it, 2)));
    assert.equal(calls[0], '{"extra":{"a":2}}');
    assert.deepEqual(bill.extra, {a: 1, b: 7});
    await settled();
    await bill.saveChange(it => a.set(it, 3));
    assert.deepEqual([bill.extra, bill.isDirty], [{a: 3, b: 7}, true]);
});

test("changes that follow each other quickly end as the last one that the server took", async () => {
    // Each is refused or taken, with the last value set, what it ends as, and what was sent
    const cases: [(Error | undefined)[], number][] = [
        [[undefined, undefined], 3], [[no, undefined], 3], [[undefined, no], 2], [[no, no], 1],
    ];
    for (const [answers, end] of cases) {
        const bill = billOf();
        refusals = [...answers];
        const open = hold();
        const first = bill.saveChange(it => it.price = 2);
        await settled();
        const second = bill.saveChange(it => it.price = 3);
        assert.equal(bill.price, 3);
        open();
        await Promise.allSettled([first, second]);
        await settled();
        assert.deepEqual([bill.price, rows.get(bill.id)!.price, bill.isDirty], [end, end, false]);
    }
    // A switch that is put on and off again
    const bill = billOf();
    calls = [];
    const open = hold();
    const on = bill.saveChange(it => it.locked = true);
    await settled();
    const off = bill.saveChange(it => it.locked = false);
    open();
    await Promise.all([on, off]);
    assert.deepEqual([calls, bill.locked], [['{"locked":true}', '{"locked":false}'], false]);
});

test("what is typed while a change is on its way stays when it is refused", async () => {
    const bill = billOf();
    refusals = [no];
    const open = hold();
    const changed = bill.saveChange(it => it.price = 2);
    await settled();
    bill.price = 9;
    open();
    await assert.rejects(changed);
    assert.deepEqual([bill.price, bill.isDirty], [9, true]);
});

test("what a hook sets belongs to the change", async () => {
    const bill = billOf();
    Bill.beforeSave = (one, saving) => {
        one.note = `at ${one.price}`;
        saving.add(Bill.fields.note);
    };
    refusals = [no];
    await assert.rejects(bill.saveChange(it => it.price = 2));
    assert.deepEqual([calls[0], bill.note, bill.isDirty], ['{"note":"at 2","price":2}', null, false]);
    Bill.beforeSave = () => {
        throw new Error("Not like that");
    };
    calls = [];
    await assert.rejects(bill.saveChange(it => it.price = 2), /Not like that/);
    await settled();
    assert.deepEqual([calls, bill.price], [[], 1]);
});

test("what could not be saved with it is refused, and nothing is left behind", async () => {
    const [bill, other] = [billOf(), billOf()];
    const refused = async (make: (it: Bill) => void, reason: RegExp) => {
        await assert.rejects(bill.saveChange(make), reason);
        assert.deepEqual([bill.price, other.price, bill.isDirty, other.isDirty], [1, 1, false, false]);
    };
    await refused(it => {
        it.price = 2;
        other.price = 2;
    }, /set a field of Bill \d+, which Bill \d+ does not own/);
    await refused(async it => {
        it.price = 2;
        await undefined;
    }, /is async/);
    await refused(it => {
        it.price = 2;
        throw new Error("Oh");
    }, /Oh/);
    let inner: Promise<unknown> | undefined;
    await refused(it => {
        it.price = 2;
        inner = it.save();
    }, /inside the function given to saveChange/);
    assert.equal(inner, undefined);
    await refused(it => {
        it.price = 2;
        it.chooseFile(Bill.fields.note, new File([], "x"));
    }, /with save\(\)/);
    assert.deepEqual(calls, []);
    await assert.rejects(Bill.create().saveChange(it => it.price = 2), /is new, and saveChange/);
    await assert.rejects(bill.lines[0]!.saveChange(it => it.text = "x", {throughOwner: other}), /does not own it/);
});

test("what somebody else saved meanwhile stays, in other fields, keys and lines, and so does what is not saved here", async () => {
    const bill = billOf();
    const row = rows.get(bill.id)!;
    bill.note = "Ann's";
    bill.extra = {a: 2, b: 1};
    bill.lines[0]!.text = "Ann's";
    row.price = 7;
    row.extra = {a: 1, b: 5};
    (row.lines as JsonObject[])[1]!.text = "Sam's";
    await Bill.fetch(bill.id);
    assert.deepEqual([bill.note, bill.price, bill.extra, bill.lines.map(line => line.text)],
        ["Ann's", 7, {a: 2, b: 5}, ["Ann's", "Sam's"]], "his is shown, and hers is still there");
    row.price = 8;
    row.locked = true;
    (row.lines as JsonObject[])[1]!.text = "Sam's again";
    calls = [];
    await bill.save();
    assert.deepEqual(calls.map(call => JSON.parse(call) as unknown),
        [{note: "Ann's", extra: {a: 2}, lines: {added: [], changed: [{id: bill.lines[0]!.id, text: "Ann's"}], removed: []}}]);
    assert.deepEqual([row.price, row.locked, row.note], [8, true, "Ann's"]);
    assert.deepEqual([bill.price, bill.locked, bill.lines.map(line => line.text)], [8, true, ["Ann's", "Sam's again"]]);
});
