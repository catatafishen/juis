import {beforeEach, test} from "node:test";
import assert from "node:assert/strict";
import {effect} from "../src/core/signals.ts";
import {
    type Adapter, connect, type Entity, type EntityId, type Json, type JsonObject, type ListChanges, Model, type Row,
} from "../src/data.ts";
import {changedList} from "../examples/rest/server.ts";

interface Part extends Entity {
    name: string | null;
}

interface Line extends Entity {
    name: string | null;
    price: number | null;
    parts: Part[];
}

interface Tag extends Entity<string> {
    name: string | null;
}

interface Bill extends Entity {
    note: string | null;
    lines: Line[];
    tags: Tag[];
}

interface Step extends Entity<string> {
    name: string | null;
    due: Date | null;
    tag: Tag | null;
}

interface Plan extends Entity<string> {
    steps: Step[];
}

const Part = new Model<Part>("Part", "", {name: "string"});
const Line = new Model<Line>("Line", "", {name: "string", price: "number", parts: {to: "Part", many: true, owned: true}});
const Tag = new Model<Tag>("Tag", "tags", {id: "string", name: "string"});
const Bill = new Model<Bill>("Bill", "bills", {
    note: "string", lines: {to: "Line", many: true, owned: true}, tags: {to: "Tag", many: true},
});
const Step = new Model<Step>("Step", "", {id: "string", name: "string", due: "timestamp", tag: {to: "Tag"}});
const Plan = new Model<Plan>("Plan", "plans", {id: "string", steps: {to: "Step", many: true, owned: true}});

/** The server, which others write to as well: a test does so in `rows`. */
const rows = new Map<EntityId, Row>();
let sent: JsonObject[] = [];
let wholes: JsonObject[] = [];
let gate: Promise<unknown> | undefined;
let refusal: Error | undefined;
let nextId = 1_000_000;

/** The row with the changes, in its lists too. A list of a new row is there as it is to be. */
function changedRow(row: Row, changes: JsonObject): Row {
    return Object.fromEntries(Object.entries({...row, ...changes}).map(([name, value]) => {
        if (!(name in changes) || typeof value !== "object" || value === null || Array.isArray(value)) {
            return [name, value];
        }
        const before = (row[name] ?? []) as Json[];
        const {changed, ...others} = value as ListChanges;
        const now = changedList(before, {...others, changed: []}, made);
        return [name, now.map(one => typeof one === "object" ? changedRow(one as Row, changed.find(({id}) => id === (one as Row).id) ?? {}) : one)];
    })) as Row;
}

/** A new row has an id, and so has each in its lists. */
const made = (values: JsonObject): Row => {
    const id = nextId++;
    return Object.fromEntries(Object.entries({id, ...values}).map(([name, value]) =>
        [name, Array.isArray(value) ? value.map(one => typeof one === "object" ? made(one as JsonObject) : one) : value])) as Row;
};

const own: Adapter = {
    absentFields: "unsent",
    async list() {
        return {rows: [...rows.keys()], total: rows.size};
    },
    async get(_model, ids) {
        return structuredClone(ids.flatMap(id => rows.get(id) ?? []));
    },
    async create(_model, values) {
        sent.push(values);
        const row = made(values);
        rows.set(row.id, row);
        await gate;
        return structuredClone(row);
    },
    async change(_model, id, changes, _extras, whole) {
        sent.push(changes);
        wholes.push(await whole());
        await gate;
        if (refusal) {
            throw refusal;
        }
        const row = changedRow(rows.get(id)!, changes);
        rows.set(id, row);
        return structuredClone(row);
    },
};
const adapter: Adapter = {...own};
connect(adapter);

beforeEach(() => {
    Object.assign(adapter, own);
    [sent, wholes, gate, refusal] = [[], [], undefined, undefined];
});

const settled = () => new Promise(resolve => setTimeout(resolve));
/** Has the server wait with its answers until the function that this gives is called. */
function hold(): () => void {
    let open!: () => void;
    gate = new Promise<void>(resolve => open = resolve);
    return () => {
        gate = undefined;
        open();
    };
}

let lastBill = 0;
/** A bill with Coffee and Tea, as Ann has it on her page. */
function billOf(more: JsonObject = {}): Bill {
    const id = ++lastBill * 10;
    const row = {
        id, note: null, tags: [], ...more,
        lines: [{id: id + 1, name: "Coffee", price: 3, parts: []}, {id: id + 2, name: "Tea", price: 2, parts: []}],
    } as Row;
    rows.set(id, row);
    return Bill.ingest(structuredClone(row));
}
type ServerLine = Row & { name: string };
const linesOf = (bill: Bill) => rows.get(bill.id)!.lines as ServerLine[];
const add = (bill: Bill, name: string) => {
    linesOf(bill).push(made({name, price: 1, parts: []}) as ServerLine);
};
const names = (lines: readonly { name: string | null }[]) => lines.map(line => line.name).join(" ");
const line = (name: string) => Line.create({name});

test("what somebody else added to a list meanwhile stays, whatever is done to the list here", async () => {
    type Lines = [Line, Line];
    const cases: [string, (lines: Lines) => Line[], string, (lines: Lines) => JsonObject][] = [
        ["changes a price", lines => {
            lines[0].price = 5;
            return lines;
        }, "Coffee Tea Milk", ([coffee]) => ({added: [], changed: [{id: coffee.id, price: 5}], removed: []})],
        ["adds last", lines => [...lines, line("Juice")], "Coffee Tea Milk Juice", () =>
            ({added: [{name: "Juice"}], changed: [], removed: []})],
        ["moves", ([coffee, tea]) => [tea, coffee], "Tea Milk Coffee", ([coffee, tea]) =>
            ({added: [], changed: [], removed: [], order: [tea.id, coffee.id]})],
        ["adds first", lines => [line("Juice"), ...lines], "Juice Coffee Tea Milk", ([coffee, tea]) =>
            ({added: [{name: "Juice"}], changed: [], removed: [], order: [{added: 0}, coffee.id, tea.id]})],
        ["removes the first", ([, tea]) => [tea], "Tea Milk", ([coffee]) => ({added: [], changed: [], removed: [coffee.id]})],
        ["removes the last", ([coffee]) => [coffee], "Coffee Milk", ([, tea]) => ({added: [], changed: [], removed: [tea.id]})],
        ["removes all", () => [], "Milk", ([coffee, tea]) => ({added: [], changed: [], removed: [coffee.id, tea.id]})],
        ["all at once", ([, tea]) => {
            tea.price = 9;
            return [line("Juice"), tea, line("Water")];
        }, "Juice Tea Milk Water", ([coffee, tea]) => ({
            added: [{name: "Juice"}, {name: "Water"}], changed: [{id: tea.id, price: 9}], removed: [coffee.id],
            order: [{added: 0}, tea.id, {added: 1}],
        })],
    ];
    for (const [what, done, expected, changes] of cases) {
        // Milk is there before the save, and Ann sees it only with the answer, or already while her change is not saved
        for (const isSeen of [false, true]) {
            const bill = billOf();
            const before = [...bill.lines] as Lines;
            const now = done(before);
            bill.lines = now;
            const expectedChanges = changes(before);
            add(bill, "Milk");
            if (isSeen) {
                await Bill.fetch(bill.id);
                assert.equal(names(bill.lines), expected, `${what}, seen`);
                assert.ok(now.every(one => bill.lines.includes(one)) && bill.isDirty, what);
            }
            sent = [];
            await bill.save();
            if (!isSeen || !("order" in expectedChanges)) {
                assert.deepEqual(sent, [{lines: expectedChanges}], what);
            }
            assert.deepEqual([names(linesOf(bill)), names(bill.lines), bill.isDirty], [expected, expected, false], what);
            assert.ok(now.every(one => bill.lines.includes(one) && !one.isNew), `${what}: hers are the objects that they were`);
        }
    }
});

test("what somebody else moved or removed is so here too, and is not undone by the next save", async () => {
    const bill = billOf();
    const [coffee, tea] = bill.lines as [Line, Line];
    bill.lines = [coffee, tea, line("Juice")];
    linesOf(bill).reverse();
    await Bill.fetch(bill.id);
    assert.equal(names(bill.lines), "Tea Coffee Juice");
    coffee.price = 7;
    linesOf(bill).pop();
    await Bill.fetch(bill.id);
    assert.equal(names(bill.lines), "Tea Juice");
    await bill.save();
    assert.deepEqual(sent, [{lines: {added: [{name: "Juice"}], changed: [], removed: []}}]);
    assert.deepEqual([names(linesOf(bill)), names(bill.lines), bill.isDirty], ["Tea Juice", "Tea Juice", false]);

    // Both have removed the same one, which leaves nothing to save
    bill.lines = bill.lines.slice(1);
    linesOf(bill).shift();
    await Bill.fetch(bill.id);
    assert.deepEqual([names(bill.lines), bill.isDirty], ["Juice", false]);
});

test("a change of a list that is refused is taken back alone, and what others added on the way stays", async () => {
    const bill = billOf();
    const [coffee, tea] = bill.lines as [Line, Line];
    for (const change of [() => [tea, coffee], () => [line("Juice"), coffee], () => []]) {
        const open = hold();
        refusal = new Error("Not now");
        const saving = bill.saveChange(it => it.lines = change());
        add(bill, "Milk");
        await settled();
        await Bill.fetch(bill.id);
        assert.ok(names(bill.lines).includes("Milk") && bill.isDirty);
        open();
        await assert.rejects(saving, /Not now/);
        await settled();
        assert.deepEqual([bill.lines.slice(0, 2), bill.isDirty], [[coffee, tea], false]);
        assert.equal(names(bill.lines), names(linesOf(bill)));
    }
    assert.equal(names(bill.lines), "Coffee Tea Milk Milk Milk");
});

test("what is done to a list while it is saved is saved by the next one", async () => {
    const without = (name: string) => (lines: Line[]) => lines.filter(one => one.name !== name);
    const last = (name: string) => (lines: Line[]) => [...lines, line(name)];
    const turned = (lines: Line[]) => [...lines].reverse();
    // What is done first, what is done while that is on its way, and how it ends when Milk was not seen, or was, by then
    const cases: [(lines: Line[]) => Line[], (lines: Line[]) => Line[], string, string][] = [
        [last("Juice"), without("Juice"), "Coffee Tea Milk", "Coffee Tea Milk"],
        [last("Juice"), last("Water"), "Coffee Tea Milk Juice Water", "Coffee Tea Milk Juice Water"],
        [without("Coffee"), last("Water"), "Tea Milk Water", "Tea Milk Water"],
        [without("Coffee"), without("Tea"), "Milk", "Milk"],
        [turned, turned, "Coffee Tea Milk", "Coffee Milk Tea"],
    ];
    for (const isSeen of [false, true]) {
        for (const [first, then, ...ends] of cases) {
            const bill = billOf();
            add(bill, "Milk");
            bill.lines = first(bill.lines);
            const open = hold();
            const saving = bill.save();
            await settled();
            if (isSeen) {
                await Bill.fetch(bill.id);
                assert.ok(names(bill.lines).includes("Milk"));
            }
            const now = bill.lines = then(bill.lines);
            open();
            await saving;
            assert.ok(bill.isDirty && now.every(one => bill.lines.includes(one)));
            await bill.save();
            const end = ends[isSeen ? 1 : 0]!;
            assert.deepEqual([names(linesOf(bill)), names(bill.lines), bill.isDirty], [end, end, false]);
        }
    }
    // A new one that is taken out again on the way has been made, and is removed by its id
    const bill = billOf();
    bill.lines = [...bill.lines, line("Juice")];
    const open = hold();
    const saving = bill.save();
    await settled();
    bill.lines = bill.lines.slice(0, 2);
    open();
    await saving;
    const juice = linesOf(bill)[2]!.id;
    await bill.save();
    assert.deepEqual(sent.at(-1), {lines: {added: [], changed: [], removed: [juice]}});
});

test("new ones are known again in the answer beside those that somebody else made, also where ids are texts", async () => {
    const bill = billOf();
    const [empty, other] = [line("Juice"), line("Juice")];
    bill.lines = [...bill.lines, empty, other];
    add(bill, "Juice");
    add(bill, "Milk");
    adapter.change = async (...given) => {
        // Somebody is quicker than the answer, too
        await own.change!(...given);
        add(bill, "Water");
        return structuredClone(rows.get(bill.id)!);
    };
    await bill.save();
    const ids = linesOf(bill).map(({id}) => id);
    assert.deepEqual([empty.id, other.id], [ids[4], ids[5]], "of those that are the same, the last");
    assert.equal(names(bill.lines), "Coffee Tea Juice Milk Juice Juice Water");

    const plan = Plan.ingest({id: "p", steps: [{id: "a", name: "Plan", due: null, tag: null}]});
    const step = Step.create({name: "Build", due: new Date(Date.UTC(2026, 0, 2)), tag: Tag.ingest("t")});
    plan.steps = [step, ...plan.steps];
    adapter.change = async () => ({
        id: "p", steps: [
            {id: "x", name: "Build", due: "2026-01-02T00:00:00Z", tag: {id: "u"}}, {id: "z", name: "Build", due: "2026-01-02T00:00:00Z", tag: {id: "t"}},
            {id: "a"}, {id: "y", name: "Build", due: null, tag: "t"},
        ] as Json[],
    });
    await plan.save();
    assert.deepEqual([step.id, plan.steps.map(one => one.id), plan.isDirty], ["z", ["x", "z", "a", "y"], false]);
});

test("a list in what is owned is changed in the same way, and new ones in it stay the objects that they were", async () => {
    const bill = billOf();
    const coffee = bill.lines[0]!;
    linesOf(bill)[0]!.parts = [{id: 901, name: "Cup"}];
    await Bill.fetch(bill.id);
    const [spoon, tray] = [Part.create({name: "Spoon"}), Part.create({name: "Tray"})];
    coffee.parts = [...coffee.parts, spoon];
    const cake = Line.create({name: "Cake", parts: [tray]});
    bill.lines = [...bill.lines, cake];
    (linesOf(bill)[0]!.parts as Row[]).push({id: 902, name: "Saucer"});
    await bill.save();
    assert.deepEqual(sent, [{
        lines: {
            added: [{name: "Cake", parts: [{name: "Tray"}]}],
            changed: [{id: coffee.id, parts: {added: [{name: "Spoon"}], changed: [], removed: []}}],
            removed: [],
        },
    }]);
    assert.equal(names(coffee.parts), "Cup Saucer Spoon");
    assert.deepEqual([coffee.parts[2], cake.parts[0], spoon.isNew, tray.isNew, bill.isDirty], [spoon, tray, false, false, false]);
});

test("a list of references says what was added and removed, and all of it is there for a server that wants that", async () => {
    const bill = billOf({tags: ["a", "b"]});
    const [a, b, c] = ["a", "b", "c"].map(id => Tag.ingest(id)) as [Tag, Tag, Tag];
    bill.tags = [b, c];
    (rows.get(bill.id)!.tags as string[]).push("sam");
    await bill.save();
    assert.deepEqual(sent, [{tags: {added: ["c"], changed: [], removed: ["a"]}}]);
    assert.deepEqual([wholes[0]!.tags, (wholes[0]!.lines as Json[]).length], [["b", "c"], 2]);
    assert.deepEqual([bill.tags.map(tag => tag.id), bill.isDirty], [["b", "sam", "c"], false]);
    bill.tags = [c, ...bill.tags.slice(0, 2)];
    await bill.save();
    assert.deepEqual(sent[1], {tags: {added: [], changed: [], removed: [], order: ["c", "b", "sam"]}});
    bill.tags = [...bill.tags, Tag.create({name: "New"})];
    await assert.rejects(bill.save(), /Bill\.tags refers to Tag .* which is new/);
    bill.revert();

    // What a list was set to says what is out of it also where it was not known here: it is fetched first
    rows.set(5000, {id: 5000, tags: ["x"]});
    const unknown = Bill.ingest({id: 5000, note: null});
    unknown.tags = [a];
    await unknown.save();
    assert.deepEqual([sent.at(-1), unknown.tags.map(tag => tag.id)], [{tags: {added: ["a"], changed: [], removed: ["x"]}}, ["a"]]);
    // A new one is made with its lists as they are
    await Bill.create({tags: [b, a], lines: [line("Coffee")]}).save();
    assert.deepEqual(sent.at(-1), {lines: [{name: "Coffee"}], tags: ["b", "a"]});
});

test("what is moved to the list of another entity is added there by its id, with its changes beside it", async () => {
    const [from, to] = [billOf(), billOf()];
    const coffee = from.lines[0]!;
    coffee.price = 8;
    to.lines = [coffee, ...to.lines];
    adapter.change = async (_model, id, changes) => {
        sent.push(changes);
        return {id} as Row;
    };
    await to.save();
    assert.deepEqual(sent, [{
        lines: {added: [coffee.id], changed: [{id: coffee.id, price: 8}], removed: [], order: to.lines.map(one => one.id)},
    }]);
    assert.deepEqual([to.isDirty, coffee.isDirty], [false, false]);
});

test("an effect that reads a list runs for what others did to it, and not for an answer that says what was known", async () => {
    const bill = billOf();
    bill.lines = [...bill.lines, line("Juice")];
    const seen: string[] = [];
    const reading = effect(() => void seen.push(names(bill.lines)));
    await Bill.fetch(bill.id);
    add(bill, "Milk");
    await Bill.fetch(bill.id);
    bill.lines = bill.lines.slice(1);
    add(bill, "Water");
    await Bill.fetch(bill.id);
    assert.deepEqual(seen, ["Coffee Tea Juice", "Coffee Tea Milk Juice", "Tea Milk Juice", "Tea Milk Water Juice"]);
    reading.dispose();
});

test("two who change one list at random lose nothing that neither of them removed, and see what the server has", async () => {
    let seed = 7;
    const random = (below: number) => {
        seed = (seed * 48271) % 2147483647;
        return seed % below;
    };
    for (let round = 0; round < 200; round++) {
        const bill = billOf();
        const [everyone, removed] = [new Set(["Coffee", "Tea"]), new Set<string>()];
        let count = 0;
        const place = <T>(list: readonly T[], item: T) => list.toSpliced(random(2) ? list.length : random(list.length + 1), 0, item);
        const takeOne = <T extends { name: string | null }>(list: readonly T[], isGone: boolean): [T | undefined, T[]] => {
            const one = list[random(list.length || 1)];
            if (one && isGone) {
                removed.add(one.name!);
            }
            return [one, list.filter(other => other !== one)];
        };
        const ann = () => {
            const what = random(4);
            const [one, others] = takeOne(bill.lines, what === 1);
            if (what === 0) {
                everyone.add(`Ann${++count}`);
                bill.lines = place(bill.lines, line(`Ann${count}`));
            } else if (what === 1) {
                bill.lines = others;
            } else if (one && what === 2) {
                bill.lines = place(others, one);
            } else if (one) {
                one.price = random(100);
            }
        };
        const sam = () => {
            const row = rows.get(bill.id)!;
            const what = random(3);
            const [one, others] = takeOne(linesOf(bill), what === 1);
            if (what === 0) {
                everyone.add(`Sam${++count}`);
                row.lines = place(linesOf(bill), made({name: `Sam${count}`, price: 1, parts: []}) as ServerLine);
            } else if (what === 1) {
                row.lines = others;
            } else if (one) {
                row.lines = place(others, one);
            }
        };
        const saves: Promise<unknown>[] = [];
        const refused = async () => {
            await Promise.all(saves);
            const open = hold();
            refusal = new Error("Not now");
            const before = [...bill.lines];
            const saving = bill.saveChange(it => it.lines = random(2) ? place(it.lines.slice(1), line("Refused")) : [...it.lines].reverse().slice(1));
            const takenOut = before.filter(one => !bill.lines.includes(one));
            sam();
            await settled();
            await Bill.fetch(bill.id);
            open();
            // When it makes the list what the server has, there is nothing to send or to refuse, and it is done
            await saving.then(() => takenOut.forEach(one => removed.add(one.name!)), (error: Error) => assert.equal(error, refusal));
            refusal = undefined;
        };
        for (let step = 0; step < 12; step++) {
            await [ann, ann, ann, sam, sam, () => void Bill.fetch(bill.id), () => void saves.push(bill.save()), settled, refused][random(9)]!();
            if (random(3) === 0) {
                await settled();
            }
        }
        await Promise.all(saves);
        await bill.save();
        await Bill.fetch(bill.id);
        assert.deepEqual([bill.isDirty, bill.lines.map(one => one.id), names(bill.lines)],
            [false, linesOf(bill).map(({id}) => id), names(linesOf(bill))], `round ${round}`);
        assert.deepEqual(names(bill.lines).split(" ").filter(Boolean).sort(), [...everyone].filter(name => !removed.has(name)).sort(),
            `round ${round}`);
    }
});
