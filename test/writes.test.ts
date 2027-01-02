import "./dom.ts";
import {beforeEach, test} from "node:test";
import assert from "node:assert/strict";
import {effect} from "../src/core/signals.ts";
import {
    type Adapter, connect, type Entity, eq, type JsonObject, Model, NotFoundError, onLoadFailure, Query, type ReadOnlyEntity,
    ReadOnlyModel, type Ref, type Row,
} from "../src/data.ts";
import {Component, h, keyed} from "../src/ui/component.ts";

interface Customer extends Entity {
    name: string | null;
    note: string | null;
}

interface Item extends Entity {
    name: string | null;
    photo: string | null;
}

interface Bill extends Entity {
    number: number | null;
    date: Date | null;
    customer: Ref<Customer> | null;
    items: Item[];
    extra: unknown;
}

interface Payment extends Entity {
    amount: number | null;
    bill: Ref<Bill> | null;
}

interface Report extends ReadOnlyEntity {
    readonly total: number | null;
}

const Customer = new Model<Customer>("Customer", "customers", {name: "string", note: "string"});
const Item = new Model<Item>("Item", "items", {name: "string", photo: "string"});
const Bill = new Model<Bill>("Bill", "bills", {
    number: "number", date: "date", customer: {to: "Customer"}, items: {to: "Item", many: true, owned: true}, extra: "json",
});
const Stock = new Model<Customer>("Stock", "stocks", {name: "string", note: "string"});
const Payment = new Model<Payment>("Payment", "payments", {amount: "number", bill: {to: "Bill"}});
const ItemReport = new ReadOnlyModel<Report>("ItemReport", "reports/items", {total: "number"}, {basedOn: [Item]});
const StockReport = new ReadOnlyModel<Report>("StockReport", "reports/stocks", {total: "number"}, {basedOn: [Stock]});
const send = Bill.action("send");

let calls: string[] = [];
let failures: string[] = [];
let nextId = 1000;
const rowOf = (id: number, values: JsonObject): Row => ({
    id, ...Object.fromEntries(Object.entries(values).map(([name, value]) => [name, Array.isArray(value)
        ? value.map(item => typeof item === "object" ? {id: nextId++, ...item as JsonObject} : item) : value])),
});
const own: Adapter = {
    absentFields: "unsent",
    async list() {
        return {rows: [], total: 0};
    },
    async get(model, ids) {
        calls.push(`get ${model.name}`);
        return ids.map(id => ({id}));
    },
    async create(model, values) {
        calls.push(`create ${model.name} ${JSON.stringify(values)}`);
        return rowOf(nextId++, values);
    },
    async change(model, id, changes, _extras, whole) {
        calls.push(`change ${model.name} ${JSON.stringify(changes)}`);
        return rowOf(id as number, {...changes, ...changes.items && {items: (await whole()).items!}});
    },
    async delete(model) {
        calls.push(`delete ${model.name}`);
    },
    async upload(model, id, field, file) {
        calls.push(`upload ${model.name}.${field} ${file.name}`);
        return {id, [field]: `/files/${file.name}`};
    },
    async act() {
        return undefined;
    },
};
const adapter: Adapter = {...own};
connect(adapter);
onLoadFailure((_error, what) => failures.push(what));

beforeEach(() => {
    Object.assign(adapter, own);
    delete Customer.beforeSave;
    delete Payment.affects;
    Payment.affectsListsOf = [];
    calls = [];
    failures = [];
});

const wait = (milliseconds = 0) => new Promise(resolve => setTimeout(resolve, milliseconds));
const offline = async (): Promise<Row[]> => {
    throw new Error("offline");
};

test("a write that the server has done is done, whatever becomes of what is fetched after it", async () => {
    Payment.affects = payment => [payment.bill];
    const bill = Bill.ingest({id: 1, number: 1});
    const payment = Payment.ingest({id: 1, amount: 1, bill: 1});
    // The server has removed the bill with its last payment, which is an answer and no failure
    adapter.get = async () => [];
    await assert.rejects(bill.reload(), NotFoundError);
    await payment.delete();
    assert.deepEqual(failures, []);

    const other = Payment.ingest({id: 2, amount: 1, bill: 1});
    adapter.get = offline;
    other.amount = 2;
    await other.save();
    assert.equal(other.isDirty, false);
    assert.deepEqual(failures, ["Bill 1"]);

    const lists = Bill.revision.peek();
    await send(bill);
    assert.deepEqual(failures, ["Bill 1", "Bill 1"]);
    assert.equal(Bill.revision.peek(), lists + 1);
});

test("what an action makes an end of here is gone before anything is asked about it, and may come back", async () => {
    let isMember = true;
    adapter.get = async (model, ids) => {
        calls.push(`get ${model.name}`);
        return isMember ? ids.map(id => ({id, name: "readers", note: null})) : [];
    };
    adapter.list = async model => {
        calls.push(`list ${model.name}`);
        if (model.name === "ItemReport" && !isMember) {
            throw new Error("no access");
        }
        return {rows: [], total: 0};
    };
    adapter.act = async () => {
        isMember = false;
        return undefined;
    };
    const leave = Item.action("leave");
    const page = h("div");
    const followed = Item.follow(() => 71, page);
    page.add(keyed(() => followed.value, item => {
        if (!item) {
            return h("p", "not here");
        }
        const part = h("p", () => item.name);
        void new Query(ItemReport, () => ({}), part);
        return part;
    }));
    Component.mount(page);
    await wait();
    assert.equal(page.el.textContent, "readers");
    const item = Item.peek(71)!;
    calls = [];
    await leave(item);
    await wait();
    assert.equal(page.el.textContent, "not here");
    assert.deepEqual([calls.filter(call => call.startsWith("list")), failures], [[], []]);

    // As when the user joins again: the server has the same one
    isMember = true;
    Item.ingest({id: 71, name: "readers again"});
    Model.changed(["Item"]);
    await wait();
    assert.equal(page.el.textContent, "readers");

    // That the server could not be asked does not say that it is gone
    adapter.act = async () => undefined;
    adapter.get = offline;
    await leave(item);
    assert.equal(followed.value, item);
    page.destroy();
});

test("what is followed can be fetched again, and waits for its page to be shown", async () => {
    const page = h("div");
    const followed = Customer.follow(() => 72, page);
    page.onLeave(() => followed.reload());
    const root = Component.mount(h("div", page));
    await wait();
    calls = [];
    root.detach(page);
    await wait();
    assert.deepEqual(calls, []);
    root.add(page);
    await wait();
    assert.deepEqual(calls, ["get Customer"]);
    followed.reload();
    await wait();
    assert.deepEqual(calls, ["get Customer", "get Customer"]);
    root.destroy();
});

test("with reloadOnReturn a list and what is followed are fetched again when the user comes back, and once at first", async () => {
    adapter.list = async model => {
        calls.push(`list ${model.name}`);
        return {rows: [], total: 0};
    };
    const page = h("div");
    const query = new Query(Customer, () => ({}), page, {reloadOnReturn: true});
    const followed = Customer.follow(() => 73, page, {reloadOnReturn: true});
    new Query(Item, () => ({}), page);
    const root = Component.mount(h("div", page));
    await wait();
    assert.deepEqual(calls.splice(0).sort(), ["get Customer", "list Customer", "list Item"]);
    const rows = query.rows.value;
    for (const _ of ["first", "second"]) {
        root.detach(page);
        await wait();
        assert.deepEqual(calls, []);
        root.add(page);
        // What was there is shown until the answer is here
        assert.deepEqual([query.loading.value, query.isAnswered.value, query.rows.value, followed.loading.value], [true, true, rows, true]);
        await wait();
        assert.deepEqual(calls.splice(0).sort(), ["get Customer", "list Customer"]);
    }
    root.destroy();
});

test("what the user types while a hook waits is neither blamed on the hook nor lost", async () => {
    const customer = Customer.ingest({id: 1, name: "old", note: null});
    Customer.beforeSave = async (entity, saving) => {
        await wait(10);
        entity.note = `${entity.note}!`;
        saving.add(Customer.fields.note);
    };
    const typing = () => void setTimeout(() => customer.name = "typed", 2);
    typing();
    await customer.saveChange(it => it.note = "a");
    assert.deepEqual([customer.name, customer.note, calls], ["typed", "a!", [`change Customer {"note":"a!"}`]]);

    customer.name = "old";
    typing();
    customer.note = "b";
    await customer.save({only: [Customer.fields.note]});
    assert.deepEqual([customer.name, customer.isDirty], ["typed", true]);

    // When it fails, what it set itself is taken back, and only that
    adapter.change = async () => {
        throw new Error("refused");
    };
    customer.revert();
    Customer.beforeSave = async entity => {
        entity.note = `${entity.note}!`;
        await wait(10);
    };
    typing();
    await assert.rejects(customer.saveChange(it => it.note = "c"), /refused/);
    assert.deepEqual([customer.name, customer.note], ["typed", "b!"]);
    await wait();
});

test("a hook that changes another field without saying so is an error as before, also when it waits afterwards", async () => {
    const customer = Customer.ingest({id: 2, name: "old", note: null});
    Customer.beforeSave = async entity => {
        entity.name = "by the hook";
        await wait();
    };
    await assert.rejects(customer.saveChange(it => it.note = "a"), /Customer\.beforeSave changed name, which the save is not of/);
    assert.deepEqual([customer.name, customer.note, calls], ["old", null, []]);
});

test("a value in a list inside JSON is changed in the list", () => {
    const bill = Bill.ingest({id: 2, extra: {list: [{n: 1}, {n: 2}]}});
    Bill.findField("extra.list.0.n", "number")!.set(bill, 5);
    assert.deepEqual(bill.extra, {list: [{n: 5}, {n: 2}]});
    Bill.findField("extra.list.3", "number")!.set(bill, 7);
    assert.deepEqual(bill.extra, {list: [{n: 5}, {n: 2}, null, 7]});
    assert.throws(() => Bill.findField("extra.list.n", "number")!.set(bill, 5), /none at "n"/);
});

test("reverting takes back what was changed in a child before it was taken out of its list", () => {
    const bill = Bill.ingest({id: 3, items: [{id: 31, name: "a"}, {id: 32, name: "b"}]});
    for (const revert of [() => bill.revert(), () => Bill.fields.items.revert(bill)]) {
        const [first, second] = bill.items;
        first!.name = "edited";
        bill.items = [second!];
        revert();
        assert.deepEqual([bill.items.map(item => item.name), bill.isDirty], [["a", "b"], false]);
    }
});

test("a file that was chosen for what an entity owns is sent when the entity is saved", async () => {
    const bill = Bill.ingest({id: 4, number: 1, date: null, customer: null, extra: null, items: [{id: 41, name: "a", photo: null}]});
    const known = bill.items[0]!;
    const made = Item.create({name: "b"});
    known.chooseFile(Item.fields.photo, new File(["x"], "known.png"));
    made.chooseFile(Item.fields.photo, new File(["x"], "made.png"));
    bill.items = [known, made];
    // A save that is not of the items leaves them and their files
    bill.number = 2;
    await bill.save({only: [Bill.fields.number]});
    assert.deepEqual(calls, [`change Bill {"number":2}`]);
    calls = [];
    await bill.save();
    assert.deepEqual(calls, [`change Bill {"items":{"added":[{"name":"b"}],"changed":[],"removed":[]}}`, "upload Item.photo known.png", "upload Item.photo made.png"]);
    assert.deepEqual([known.photo, made.photo, made.isNew, bill.isDirty], ["/files/known.png", "/files/made.png", false, false]);

    known.chooseFile(Item.fields.photo, new File(["x"], "again.png"));
    await known.save({throughOwner: bill});
    assert.deepEqual([known.photo, known.isDirty], ["/files/again.png", false]);

    // An answer that does not say what the new one is leaves nowhere to send the file, and that is said
    const lost = Item.create({name: "c"});
    lost.chooseFile(Item.fields.photo, new File(["x"], "lost.png"));
    bill.items = [...bill.items, lost];
    adapter.change = async (_model, id) => ({id});
    await assert.rejects(bill.save(), /The file for Item\.photo was not sent/);
    assert.deepEqual([bill.items.includes(lost), lost.isNew, lost.name], [true, true, "c"]);
});

test("an entity that refers to one that is not saved yet is not sent", async () => {
    const customer = Customer.create({name: "new"});
    const bill = Bill.create({customer});
    await assert.rejects(bill.save(), /Bill\.customer refers to Customer -\d+, which is new, .* Save it first/);
    assert.deepEqual(calls, []);
    await customer.save();
    await bill.save();
    assert.equal(calls.at(-1), `create Bill {"customer":${customer.id}}`);
});

test("a child may refer to the new entity that it is sent with, and not to another new one beside it", async () => {
    interface Node extends Entity {
        name: string | null;
        parent: Ref<Node> | null;
        children: Node[];
    }

    const Node = new Model<Node>("Node", "nodes", {
        name: "string", parent: {to: "Node"}, children: {to: "Node", many: true, owned: true},
    });
    const top = Node.create({name: "top"});
    const first = Node.create({name: "first", parent: top});
    top.children = [first];
    await top.save();
    assert.deepEqual(calls, [`create Node {"name":"top","children":[{"name":"first"}]}`]);
    assert.deepEqual([first.parent, first.isNew, top.isDirty], [top, false, false]);
    const sibling = Node.create({name: "one"});
    top.children = [first, sibling, Node.create({name: "two", parent: sibling})];
    await assert.rejects(top.save(), /Node\.parent refers to Node -\d+, which is new/);
});

test("an effect that fails on a write does not keep what the write affects from being fetched", async () => {
    Payment.affects = payment => [payment.bill];
    const payment = Payment.create({amount: 1, bill: Bill.ingest({id: 9, number: 1})});
    const lists = Payment.revision.peek();
    const reader = effect(() => {
        if (Payment.revision.value > lists) {
            throw new Error("broken");
        }
    });
    const {error} = console;
    console.error = () => undefined;
    try {
        await payment.save();
    } finally {
        console.error = error;
        reader.dispose();
    }
    assert.equal(calls.at(-1), "get Bill");
});

test("what is worked out from what a save changes besides the entity is fetched again too", async () => {
    const changed = async (write: () => Promise<unknown>) => {
        const of = () => [Item.revision, ItemReport.revision, Stock.revision, StockReport.revision, Item.writes].map(count => count.peek());
        const before = of();
        await write();
        return of().map((count, index) => count > before[index]!);
    };
    const bill = Bill.ingest({id: 5, number: 1, date: null, customer: null, extra: null, items: [{id: 51, name: "a", photo: null}]});
    bill.number = 2;
    assert.deepEqual(await changed(() => bill.save()), [false, false, false, false, false]);
    bill.items[0]!.name = "b";
    assert.deepEqual(await changed(() => bill.save()), [false, true, false, false, true]);
    bill.items = [...bill.items, Item.create({name: "c"})];
    assert.deepEqual(await changed(() => bill.save()), [true, true, false, false, true]);
    assert.deepEqual(await changed(() => bill.delete()), [true, true, false, false, true]);
    Payment.affectsListsOf = [Stock];
    assert.deepEqual(await changed(() => Payment.create({amount: 1}).save()), [false, false, true, true, false]);
});

test("the lists of a model are fetched again for a save of what is in them only where that is declared, and once", async () => {
    let asked: string[] = [];
    adapter.list = async model => {
        asked.push(model.name);
        return {rows: [], total: 0};
    };
    const owner = Component.mount(h("div"), document.body);
    new Query(Stock, () => ({filter: eq(Stock.fields.name, "a")}), owner);
    new Query(StockReport, () => ({}), owner);
    const askedFor = async (write: () => unknown) => {
        await wait();
        asked = [];
        await write();
        await wait();
        return asked.toSorted();
    };
    const stock = Stock.ingest({id: 1, name: "a", note: null});
    const putAway = () => stock.saveChange(it => it.note = `${it.note}.`);
    const count = Stock.action("count");
    // What is based on it is fetched again for each write, its own lists only when there may be more or fewer
    assert.deepEqual(await askedFor(putAway), ["StockReport"]);
    assert.deepEqual(await askedFor(() => Stock.create({name: "b"}).save()), ["Stock", "StockReport"]);
    assert.deepEqual(await askedFor(() => count(stock)), ["Stock", "StockReport"]);
    Stock.affectsListsOf = [Stock];
    assert.deepEqual(await askedFor(putAway), ["Stock", "StockReport"]);
    assert.deepEqual(await askedFor(() => Stock.create({name: "c"}).save()), ["Stock", "StockReport"]);
    Stock.affectsListsOf = [];
    // What a model affects is for what is written here. What is based on a model follows it however it has changed
    Payment.affectsListsOf = [Stock];
    assert.deepEqual(await askedFor(() => Payment.create({amount: 1}).save()), ["Stock", "StockReport"]);
    assert.deepEqual(await askedFor(() => Model.changed(["Payment"])), []);
    assert.deepEqual(await askedFor(() => Model.changed(["Stock"])), ["Stock", "StockReport"]);
    // Said by hand after a write, it is all asked for again
    assert.deepEqual(await askedFor(async () => {
        await count(stock);
        await wait();
        Model.changed(["Stock"]);
    }), ["Stock", "Stock", "StockReport", "StockReport"]);
    owner.destroy();
});

test("what reads whether an entity is new, or its id, runs again when it is saved, and not for every change", async () => {
    const bill = Bill.create({number: 1});
    const seen: unknown[] = [];
    const reader = effect(() => void seen.push(bill.isNew ? "new" : bill.id));
    bill.number = 2;
    await bill.save();
    assert.deepEqual(seen, ["new", bill.id]);
    reader.dispose();
});

test("a year has four digits, and is the one that it says", () => {
    const early = new Date(2000, 1, 29);
    early.setFullYear(4);
    assert.equal(Bill.fields.date.toJson(early), "0004-02-29");
    const read = Bill.fields.date.fromJson("0004-02-29") as Date;
    assert.deepEqual([read.getFullYear(), read.getMonth(), read.getDate()], [4, 1, 29]);
});
