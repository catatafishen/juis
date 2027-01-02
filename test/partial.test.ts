import {beforeEach, test} from "node:test";
import assert from "node:assert/strict";
import {effect} from "../src/core/signals.ts";
import {
    type Adapter, connect, type Entity, type JsonObject, Model, onLoadFailure, Query, type Ref, type Row,
} from "../src/data.ts";

/**
 * What JuiS makes of rows that do not have all of an entity, and of what a server has that looks like something of JuiS: ids
 * below zero and a field that is called "deleted".
 */

interface Shop extends Entity {
    name: string | null;
    deleted: Date | null;
}

interface Part extends Entity {
    name: string | null;
    weight: number | null;
}

interface Product extends Entity {
    name: string | null;
    description: string | null;
    price: number | null;
    shop: Ref<Shop> | null;
    parts: Part[];
    settings: unknown;
    extra: unknown;
}

const Shop = new Model<Shop>("Shop", "shops", {name: "string", deleted: "timestamp"});
const Part = new Model<Part>("Part", "", {name: "string", weight: "number"});
const Product = new Model<Product>("Product", "products", {
    name: "string", description: "string", price: "number", shop: {to: "Shop"}, parts: {to: "Part", many: true, owned: true},
    settings: {json: "merged"}, extra: "json",
});

const rows = new Map<number, Row>();
let calls: string[] = [];
let gate: Promise<void> | undefined;
/** What the lists of the server have of a row. */
const listed = ({id, name, price}: Row): Row => ({id, name: name!, price: price!});
const own: Adapter = {
    absentFields: "unsent",
    async list(model) {
        calls.push(`list ${model.name}`);
        return {rows: [...rows.values()].map(listed), total: rows.size};
    },
    async get(model, ids) {
        calls.push(`get ${model.name} ${ids.join()}`);
        const found = structuredClone(ids.flatMap(id => rows.get(id as number) ?? []));
        await gate;
        return found;
    },
    async create(_model, values) {
        calls.push(`create ${JSON.stringify(values)}`);
        const row = {id: 900 + rows.size, ...values} as Row;
        rows.set(row.id as number, row);
        return row;
    },
    async change(_model, id, changes) {
        calls.push(`change ${id} ${JSON.stringify(changes)}`);
        rows.set(id as number, {...rows.get(id as number)!, ...changes});
        return listed(rows.get(id as number)!);
    },
    async delete(model, id) {
        calls.push(`delete ${model.name} ${id}`);
        rows.delete(id as number);
    },
};
const adapter: Adapter = {...own};
connect(adapter);

let nextId = 1;
const put = (values: JsonObject = {}): number => {
    const id = nextId++;
    rows.set(id, {id, name: "Lamp", description: "It shines", price: 5, shop: null, parts: [], settings: null, extra: null, ...values});
    return id;
};
const settled = () => new Promise(resolve => setTimeout(resolve));

beforeEach(() => {
    rows.clear();
    calls = [];
    gate = undefined;
    Object.assign(adapter, own);
});

test("what a list left out is fetched when it is read, of all the rows at once, and is not read as empty", async () => {
    put();
    put({description: null});
    const {rows: products} = await Product.list();
    assert.deepEqual(products.map(one => [one.isLoaded, one.name]), [[true, "Lamp"], [true, "Lamp"]]);
    const [first, second] = products as [Product, Product];
    assert.throws(() => first.description, /Product\.description was read, and the server has not sent it for \d+/);
    assert.deepEqual(calls, ["list Product"]);
    const seen: unknown[] = [];
    const reading = effect(() => void seen.push(products.map(one => one.description)));
    await settled();
    assert.deepEqual(seen.at(-1), ["It shines", null]);
    assert.deepEqual(calls, ["list Product", `get Product ${first.id},${second.id}`]);
    // One that has none has been asked for, so it is known that it has none
    assert.equal(second.description, null);
    await settled();
    assert.equal(calls.length, 2);
    reading.dispose();
});

test("loadIfNeeded fetches what a list left out, and nothing when all of it is here", async () => {
    const id = put({parts: [{id: 1, name: "Bulb", weight: 2}]});
    const [product] = (await Product.list()).rows as [Product];
    await product.loadIfNeeded();
    await product.loadIfNeeded();
    assert.deepEqual([product.description, product.parts[0]!.weight], ["It shines", 2]);
    assert.deepEqual(calls, ["list Product", `get Product ${id}`]);
    // A later list that has less does not take anything away
    await Product.list();
    assert.equal(product.description, "It shines");
});

test("a server that is sent the whole entity gets what was left out too, and not null for it", async () => {
    const id = put({parts: [{id: 2, name: "Bulb", weight: 2}]});
    let whole: JsonObject = {};
    adapter.change = async (_model, _id, changes, _extras, all) => {
        whole = await all();
        return {id, ...changes};
    };
    const [product] = (await Product.list()).rows as [Product];
    product.price = 6;
    await product.save();
    assert.deepEqual(whole, {
        id, name: "Lamp", description: "It shines", price: 6, shop: null, parts: [{id: 2, name: "Bulb", weight: 2}], settings: null, extra: null,
    });
    assert.deepEqual(calls, ["list Product", `get Product ${id}`]);
});

test("emptying what was left out is a change, as it may have a value there", async () => {
    const id = put();
    const [product] = (await Product.list()).rows as [Product];
    product.description = null;
    assert.ok(product.isDirty);
    await product.save();
    assert.deepEqual(calls, ["list Product", `change ${id} {"description":null}`]);
    assert.equal(product.description, null);
    assert.ok(!product.isDirty);
});

test("what was left out comes also when a save was answered while it was fetched, which keeps what was saved", async () => {
    put();
    const [product] = (await Product.list()).rows as [Product];
    let open = () => {};
    gate = new Promise(resolve => open = resolve);
    const seen: unknown[] = [];
    const reading = effect(() => void seen.push(product.description));
    await settled();
    product.name = "Torch";
    await product.save();
    open();
    await settled();
    assert.deepEqual([product.name, seen.at(-1)], ["Torch", "It shines"]);
    reading.dispose();
});

test("an entity of the server is not new, whatever its id is, and a new one is", async () => {
    const product = Product.ingest({id: -5, name: "Old", description: null, price: 1, shop: null, parts: [], settings: null, extra: null});
    assert.equal(product.isNew, false);
    product.price = 2;
    rows.set(-5, {id: -5, name: "Old"});
    await product.save();
    assert.deepEqual(calls, ['change -5 {"price":2}']);
    const made = [Product.create({name: "New"}), Product.create({name: "Other"})];
    assert.ok(made.every(one => one.isNew));
    assert.equal(Product.ingest({id: -6, name: "Another"}).isNew, false);
    await made[0]!.save();
    assert.equal(made[0]!.isNew, false);
});

test("whether an entity is deleted is asked of it, and a field with that name is a field", async () => {
    const id = put({name: "Corner", deleted: "2026-05-01T10:00:00.000Z"});
    const shop = await Shop.fetch(id);
    assert.equal(shop.deleted!.toISOString(), "2026-05-01T10:00:00.000Z");
    assert.equal(shop.isDeleted, false);
    const seen: boolean[] = [];
    const reading = effect(() => void seen.push(shop.isDeleted));
    await shop.delete();
    assert.deepEqual(seen, [false, true]);
    assert.equal(shop.deleted!.toISOString(), "2026-05-01T10:00:00.000Z");
    reading.dispose();
});

test("a merged field is changed key by key at any depth, and a key that is taken away is sent as null", async () => {
    const settings = {mail: {from: "a@b.c", tries: 3, hours: {from: 8, to: 16}}, theme: "dark"};
    const id = put({settings});
    const product = await Product.fetch(id);
    calls = [];
    product.settings = {mail: {tries: 3, hours: {from: 9, to: 16}}, theme: "dark", tags: ["x"]};
    await product.save();
    assert.deepEqual(calls, [`change ${id} {"settings":{"mail":{"hours":{"from":9},"from":null},"tags":["x"]}}`]);
    assert.ok(!product.isDirty);

    // What somebody else has changed in another key stays, and is not sent back
    Product.ingest({id, settings});
    (Product.findField("settings.mail.hours.to")!).set(product, 17);
    Product.ingest({id, settings: {mail: {from: "new@b.c", tries: 4, hours: {from: 7, to: 16}}, theme: "light"}});
    assert.deepEqual(product.settings, {mail: {from: "new@b.c", tries: 4, hours: {from: 7, to: 17}}, theme: "light"});
    calls = [];
    await product.save();
    assert.deepEqual(calls, [`change ${id} {"settings":{"mail":{"hours":{"to":17}}}}`]);
});

test("what was sent of a merged field is saved, whether the answer has it, writes it in another way or leaves it out", async () => {
    const id = put({settings: {mail: {from: "a", to: "x"}, size: 1}});
    const product = await Product.fetch(id);
    const [from, size] = [Product.findField("settings.mail.from")!, Product.findField("settings.size", "number")!];
    let answer = (_row: Row) => {};
    adapter.change = () => new Promise(resolve => answer = resolve);
    from.set(product, "b");
    const saving = product.save();
    await settled();
    size.set(product, 2);
    answer({id, settings: {mail: {from: "B", to: "y"}, size: 1}});
    await saving;
    // What was changed since it was sent is still to be saved
    assert.deepEqual([product.settings, from.isDirty(product), size.isDirty(product)], [{mail: {from: "B", to: "y"}, size: 2}, false, true]);
    adapter.change = async (_model, changed) => ({id: changed});
    await product.save({only: [size]});
    assert.deepEqual([product.settings, product.isDirty], [{mail: {from: "B", to: "y"}, size: 2}, false]);

    adapter.create = async () => ({id: 777});
    const made = Product.create({name: "New", settings: {size: 3}});
    await made.save();
    assert.deepEqual([made.settings, made.name, made.isDirty], [{size: 3}, "New", false]);

    // Of one whose settings are not here, what was sent is not all that there is
    const unknown = Product.ingest({id: put({settings: {size: 1, mail: {from: "a"}}}), name: "Lamp"});
    assert.throws(() => size.set(unknown, 5), /settings was read, and the server has not sent it/);
    unknown.settings = {size: 5};
    await unknown.save();
    assert.ok(!unknown.isDirty);
    await unknown.loadIfNeeded();
    assert.deepEqual(unknown.settings, {size: 1, mail: {from: "a"}});
});

test("a change of one key that cannot be saved is taken back in that key alone", async () => {
    const id = put({settings: {mail: {from: "a", tries: 3}}});
    const product = await Product.fetch(id);
    const [from, tries] = [Product.findField("settings.mail.from")!, Product.findField("settings.mail.tries", "number")!];
    adapter.change = async () => {
        throw new Error("offline");
    };
    const saving = product.saveChange(() => tries.set(product, 4));
    from.set(product, "b");
    await assert.rejects(saving, /offline/);
    assert.deepEqual([product.settings, from.isDirty(product), tries.isDirty(product)], [{mail: {from: "b", tries: 3}}, true, false]);
});

test("one key of a JSON field that is not merged is sent with the rest of the field", async () => {
    const id = put({extra: {color: "red", size: 1}});
    const product = await Product.fetch(id);
    calls = [];
    const color = Product.findField("extra.color")!;
    color.set(product, "blue");
    await product.save({only: [color]});
    assert.deepEqual(calls, [`change ${id} {"extra":{"color":"blue","size":1}}`]);
    assert.ok(!product.isDirty);
});

test("an entity that the server says was changed is fetched again wherever it is shown, and its lists are", async () => {
    const shown = [put(), put(), put()] as [number, number, number];
    const products = await Promise.all(shown.slice(0, 2).map(id => Product.fetch(id)));
    const running: { dispose(): void }[] = [];
    new Query(Product, () => ({}), {effect: body => running.push(effect(body))});
    await settled();
    calls = [];
    rows.get(shown[0])!.description = "It is dark";
    rows.delete(shown[1]);
    // The third one is in the list, and one that is not here at all is not asked for
    Model.changed([{model: "Product", id: shown[0]}, {model: "Product", id: shown[1]}, {model: "Product", id: 12345}, {model: "Unheard", id: 1}, "Shop"]);
    await settled();
    assert.deepEqual(calls.toSorted(), [`get Product ${shown[0]},${shown[1]}`, "list Product"]);
    assert.deepEqual([products[0]!.description, ...products.map(one => one.isDeleted)], ["It is dark", false, true]);
    calls = [];
    Model.changed(["Shop"]);
    await settled();
    assert.deepEqual(calls, []);
    // What is unsaved here stays
    products[0]!.name = "Mine";
    rows.get(shown[0])!.name = "Theirs";
    Model.changed([{model: "Product", id: shown[0]}]);
    await settled();
    assert.deepEqual([products[0]!.name, Product.fields.name.savedValue(products[0]!)], ["Mine", "Theirs"]);
    const failures: string[] = [];
    onLoadFailure((_error, what) => failures.push(what));
    adapter.get = () => Promise.reject(new Error("offline"));
    Model.changed([{model: "Product", id: shown[0]}]);
    await settled();
    assert.deepEqual(failures, [`Product ${shown[0]}`]);
    running.forEach(one => one.dispose());
});

/** Has the server keep the keys of merged JSON that a change does not name, and answer with `answered` of the row. */
function mergeSettings(answered: (row: Row) => Row = row => row): void {
    const merged = (value: unknown, patch: unknown): unknown => typeof patch !== "object" || patch === null || Array.isArray(patch) ? patch
        : Object.entries(patch).reduce<object>((all, [key, one]) => {
            const {[key]: old, ...others} = all as JsonObject;
            return one === null ? others : {...others, [key]: merged(old, one)};
        }, typeof value === "object" && value !== null ? value : {});
    adapter.change = async (_model, id, changes) => {
        calls.push(`change ${id} ${JSON.stringify(changes)}`);
        const row = rows.get(id as number)!;
        rows.set(id as number, {...row, ...changes, ..."settings" in changes && {settings: merged(row.settings, changes.settings) as JsonObject}});
        return structuredClone(answered(rows.get(id as number)!));
    };
}

test("what a list left out of something that an entity owns comes with the entity, as the owned has no address", async () => {
    const id = put({parts: [{id: 701, name: "Bulb", weight: 2}]});
    adapter.list = async () => ({rows: [{...rows.get(id)!, parts: [{id: 701, name: "Bulb"}]}], total: 1});
    const [product] = (await Product.list()).rows as [Product];
    const [part] = product.parts as [Part];
    assert.equal(product.description, "It shines");
    assert.throws(() => part.weight, /Part\.weight was read/);
    const seen: unknown[] = [];
    const reading = effect(() => void seen.push(part.weight));
    await settled();
    reading.dispose();
    assert.deepEqual([seen.at(-1), part.isDeleted, calls], [2, false, [`get Product ${id}`]]);

    // All of the one that owns it is not here as long as that is not
    for (const load of [(one: Product) => one.loadIfNeeded(), (one: Product) => one.parts[0]!.loadIfNeeded()]) {
        const other = Product.ingest({...rows.get(put())!, parts: [{id: 710 + nextId, name: "Glass"}]});
        rows.set(other.id, {...rows.get(other.id)!, parts: [{id: other.parts[0]!.id, name: "Glass", weight: 9}]});
        calls = [];
        await load(other);
        await load(other);
        assert.deepEqual([other.parts[0]!.weight, calls], [9, [`get Product ${other.id}`]]);
    }
    // And a push that names it has the owner fetched
    rows.get(id)!.parts = [{id: 701, name: "Bulb", weight: 3}];
    calls = [];
    Model.changed([{model: "Part", id: 701}]);
    await settled();
    assert.deepEqual([part.weight, calls], [3, [`get Product ${id}`]]);
});

test("an entity that the server did not have is asked for again when it is there", async () => {
    const id = put();
    const row = rows.get(id)!;
    rows.delete(id);
    const product = Product.ingest(id);
    const seen: unknown[] = [];
    const reading = effect(() => void seen.push([product.loaded?.name, product.isDeleted]));
    await settled();
    assert.deepEqual(seen.at(-1), [undefined, true]);
    // It is told of by a push, and by a list that leaves something out
    rows.set(id, row);
    Model.changed([{model: "Product", id}]);
    await settled();
    assert.deepEqual(seen.at(-1), ["Lamp", false]);
    reading.dispose();

    const other = put();
    const otherRow = rows.get(other)!;
    rows.delete(other);
    await assert.rejects(Product.fetch(other));
    rows.set(other, otherRow);
    const listed = (await Product.list()).rows.find(one => one.id === other)!;
    const read: unknown[] = [];
    const showing = effect(() => void read.push(listed.description));
    await settled();
    assert.deepEqual([read.at(-1), listed.isDeleted], ["It shines", false]);
    showing.dispose();
});

test("a list that is set before it is here is saved as it was set, and what was in it is out", async () => {
    const id = put({parts: [{id: 801, name: "Bulb", weight: 2}, {id: 802, name: "Cord", weight: 1}]});
    const [product] = (await Product.list()).rows as [Product];
    product.parts = [Part.ingest(802)];
    // It is not fetched for a save that the list is not in
    product.name = "Torch";
    await product.save({only: [Product.fields.name]});
    assert.deepEqual([calls, product.isDirty], [["list Product", `change ${id} {"name":"Torch"}`], true]);
    calls = [];
    let changes: unknown;
    adapter.change = async (_model, _id, given) => {
        changes = given;
        rows.get(id)!.parts = [{id: 802, name: "Cord", weight: 1}];
        return rows.get(id)!;
    };
    await product.save();
    assert.deepEqual(changes, {parts: {added: [], changed: [], removed: [801]}});
    assert.deepEqual([product.parts.map(one => one.id), product.isDirty, calls], [[802], false, [`get Product ${id}`]]);
});

test("a merged field that is set before it is here changes its own keys, whether the others come before the save or not", async () => {
    const waits: (((product: Product) => unknown) | undefined)[] = [undefined, product => product.loadIfNeeded(), async product => {
        const reading = effect(() => void product.settings);
        await settled();
        reading.dispose();
    }];
    mergeSettings();
    for (const wait of waits) {
        const id = put({settings: {size: 1, mail: {from: "a"}}});
        const product = (await Product.list()).rows.find(one => one.id === id)!;
        product.settings = {size: 5};
        await wait?.(product);
        await product.save();
        await product.loadIfNeeded();
        assert.deepEqual([rows.get(id)!.settings, product.settings, product.isDirty], [{size: 5, mail: {from: "a"}}, {size: 5, mail: {from: "a"}}, false]);
    }
    // Who has seen the others, and leaves one out, takes it away
    const product = await Product.fetch(put({settings: {size: 1, mail: {from: "a"}}}));
    product.settings = {size: 5};
    await product.save();
    assert.deepEqual(rows.get(product.id)!.settings, {size: 5});
});

test("an answer from before a save of what was not here does not say what was saved", async () => {
    const id = put({settings: {size: 1}});
    const [product] = (await Product.list()).rows as [Product];
    mergeSettings(listed);
    let open = () => {};
    gate = new Promise(resolve => open = resolve);
    const reading = effect(() => void product.description);
    await settled();
    product.settings = {size: 5};
    await product.save();
    open();
    await settled();
    await product.loadIfNeeded();
    assert.deepEqual([product.settings, product.description, product.isDirty], [{size: 5}, "It shines", false]);
    assert.deepEqual(calls, ["list Product", `get Product ${id}`, `change ${id} {"settings":{"size":5}}`, `get Product ${id}`]);
    reading.dispose();
});

test("a key inside of JSON that is not here is not changed, and can be reverted", async () => {
    put({settings: {size: 1, color: "red"}, extra: {color: "red", size: 1}});
    const [product] = (await Product.list()).rows as [Product];
    for (const size of [Product.findField("settings.size", "number")!, Product.findField("extra.size", "number")!]) {
        assert.equal(size.isDirty(product), false);
        size.revert(product);
    }
    await product.save();
    product.settings = {size: 5, color: "blue"};
    const size = Product.findField("settings.size")!;
    assert.ok(size.isDirty(product));
    size.revert(product);
    assert.deepEqual([size.isDirty(product), product.settings], [false, {color: "blue"}]);
});

test("an object with nothing in it is a change where there is none, and one with only null in it is no change", async () => {
    mergeSettings();
    const product = await Product.fetch(put());
    product.settings = {mail: null, hours: {from: null}};
    assert.equal(product.isDirty, false);
    product.settings = {};
    assert.ok(product.isDirty);
    calls = [];
    await product.save();
    assert.deepEqual([calls, product.settings, product.isDirty], [[`change ${product.id} {"settings":{}}`], {}, false]);
    product.settings = {mail: null};
    await product.save();
    assert.equal(product.isDirty, false);
});

test("a key may be called what every object has", async () => {
    mergeSettings();
    const settings = JSON.parse('{"constructor": 1, "toString": {"valueOf": 2}, "size": 3}') as JsonObject;
    const product = await Product.fetch(put({settings}));
    const inner = Product.findField("settings.toString.valueOf", "number")!;
    assert.equal(inner.get(product), 2);
    assert.equal(Product.findField("settings.hasOwnProperty")!.get(product), null);
    product.settings = {size: 3};
    calls = [];
    await product.save();
    assert.deepEqual(calls, [`change ${product.id} {"settings":{"constructor":null,"toString":null}}`]);
    assert.deepEqual([product.settings, product.isDirty], [{size: 3}, false]);
});
