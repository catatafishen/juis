import {beforeEach, test} from "node:test";
import assert from "node:assert/strict";
import {changedList} from "../examples/rest/server.ts";
import {effect} from "../src/core/signals.ts";
import {
    type Adapter, connect, type Entity, type EntityId, type Json, type JsonObject, Model, onLoadFailure, type Row,
} from "../src/data.ts";

/**
 * Two users of one server. Ann has the page that is JuiS, and Bo writes straight to the rows of the server. What one of them
 * has done is never undone by what the other does, in whatever order the requests and their answers come.
 */

interface Line extends Entity {
    name: string | null;
    price: number | null;
}

interface Bill extends Entity {
    name: string | null;
    note: string | null;
    lines: Line[];
    settings: unknown;
}

const Line = new Model<Line>("Line", "", {name: "string", price: "number"});
const Bill = new Model<Bill>("Bill", "bills", {
    name: "string", note: "string", lines: {to: "Line", many: true, owned: true}, settings: {json: "merged"},
});

const isObject = (one: unknown): one is JsonObject => typeof one === "object" && one !== null && !Array.isArray(one);

/** A JSON Merge Patch, as a server does it. */
function merged(value: Json | undefined, patch: Json): Json {
    if (!isObject(patch)) {
        return patch;
    }
    const entries = new Map(Object.entries(isObject(value) ? value : {}));
    Object.entries(patch).forEach(([key, change]) => change === null ? entries.delete(key) : entries.set(key, merged(entries.get(key), change)));
    return Object.fromEntries(entries);
}

const rows = new Map<EntityId, Row>();
let sent: JsonObject[] = [];
let lastId = 1_000_000;
/** What is between the page and the server: what a request does there is done when it lets it, and the answer comes after that. */
let over: <T>(work: () => T) => Promise<T>;
const rowOf = (id: EntityId) => rows.get(id)!;
const linesOf = (id: EntityId) => rowOf(id).lines as (Row & { name: string; price: number | null })[];
const settingsOf = (id: EntityId) => rowOf(id).settings as JsonObject;

const own: Adapter = {
    absentFields: "unsent",
    list: () => over(() => ({rows: [...rows.values()], total: rows.size})),
    get: (model, ids) => over(() => {
        assert.equal(model.name, "Bill", "a line has no address of its own");
        return ids.flatMap(id => rows.get(id) ?? []);
    }),
    create: () => Promise.reject(new Error("There are bills already")),
    change: (_model, id, changes) => {
        const json = JSON.parse(JSON.stringify(changes)) as JsonObject;
        return over(() => {
            sent.push(json);
            const {settings, lines, ...values} = json;
            const row = {...rowOf(id), ...values};
            if (settings !== undefined) {
                row.settings = merged(row.settings, settings);
            }
            if (lines !== undefined) {
                row.lines = changedList(row.lines as Json[], lines, one => ({name: null, price: null, ...one, id: ++lastId}));
            }
            rows.set(id, row);
            return row;
        });
    },
};
const adapter: Adapter = {...own};
connect(adapter);

const settled = () => new Promise(resolve => setTimeout(resolve));
const failures: string[] = [];

beforeEach(() => {
    rows.clear();
    sent = [];
    failures.length = 0;
    onLoadFailure((error, what) => failures.push(`${what}: ${String(error)}`));
    over = async work => structuredClone(work());
    Object.assign(adapter, own);
});

const put = (values: JsonObject = {}): number => {
    const id = ++lastId;
    rows.set(id, {id, name: "Lamps", note: null, settings: null, lines: [{id: ++lastId, name: "Coffee", price: 3}], ...values});
    return id;
};
const keyOf = (path: string) => Bill.findField(`settings.${path}`)!;

/** Has each request wait, on its way there and on its way back. Gives what lets the next one of those with the number go on. */
function holding(): { arrive(request: number): Promise<unknown>; answer(request: number): Promise<unknown> } {
    const steps: { arrive(): void; answer(): void }[] = [];
    over = async work => {
        let [arrive, answer] = [() => {}, () => {}];
        const [there, back] = [new Promise<void>(resolve => arrive = resolve), new Promise<void>(resolve => answer = resolve)];
        steps.push({arrive, answer});
        await there;
        const answered = structuredClone(work());
        await back;
        return answered;
    };
    const go = (step: "arrive" | "answer") => async (request: number) => {
        // It may be sent only after something that is waited for
        await settled();
        steps[request]![step]();
        await settled();
    };
    return {arrive: go("arrive"), answer: go("answer")};
}

test("an object in merged JSON that both make has the keys of both", async () => {
    for (const settings of [null, {}, {size: 1}] as (JsonObject | null)[]) {
        const id = put({settings});
        const bill = await Bill.fetch(id);
        keyOf("mail.from").set(bill, "ann");
        rowOf(id).settings = {...settings, mail: {to: "bo", hours: {from: 8}}};
        await bill.save();
        assert.deepEqual(sent.at(-1), {settings: {mail: {from: "ann"}}});
        assert.deepEqual(bill.settings, {...settings, mail: {to: "bo", hours: {from: 8}, from: "ann"}});
        assert.equal(bill.isDirty, false);
    }
    // It is shown before she has saved, too, and what is taken back leaves no empty object behind
    const id = put();
    const bill = await Bill.fetch(id);
    keyOf("mail.hours.from").set(bill, 8);
    rowOf(id).settings = {mail: {to: "bo"}};
    await bill.reload();
    assert.deepEqual(bill.settings, {mail: {to: "bo", hours: {from: 8}}});
    keyOf("mail.hours.from").revert(bill);
    assert.deepEqual([bill.settings, bill.isDirty], [{mail: {to: "bo"}}, false]);
    const other = await Bill.fetch(put());
    adapter.change = () => Promise.reject(new Error("offline"));
    await assert.rejects(other.saveChange(() => keyOf("mail.hours.from").set(other, 8)), /offline/);
    assert.deepEqual([other.settings, other.isDirty], [null, false]);
});

test("a key that is set back while its save is on its way is set back on the server too", async () => {
    const id = put({settings: {size: 1, color: "red"}});
    const bill = await Bill.fetch(id);
    const {arrive, answer} = holding();
    keyOf("size").set(bill, 2);
    const saving = bill.save();
    await arrive(0);
    keyOf("size").set(bill, 1);
    await answer(0);
    await saving;
    assert.deepEqual([settingsOf(id).size, bill.settings, bill.isDirty], [2, {size: 1, color: "red"}, true]);
    const again = bill.save();
    await arrive(1);
    await answer(1);
    await again;
    assert.deepEqual([settingsOf(id), bill.isDirty], [{size: 1, color: "red"}, false]);
});

test("an older answer that comes after a newer one while a save is on its way is not taken for a change of the user", async () => {
    const id = put({settings: {size: 1}});
    const bill = await Bill.fetch(id);
    const {arrive, answer} = holding();
    const [before, , after] = [bill.reload(), keyOf("size").set(bill, 2), bill.save(), bill.reload()];
    await arrive(0);
    await arrive(1);
    await arrive(2);
    for (const request of [2, 0, 1]) {
        await answer(request);
        assert.deepEqual(bill.settings, {size: 2});
    }
    await Promise.all([before, after]);
    assert.equal(bill.isDirty, false);
    await Promise.all([bill.save(), arrive(3), answer(3)]);
    assert.deepEqual(settingsOf(id), {size: 2});
});

test("what Ann sets between two changes of a click stays when the later one is refused", async () => {
    const id = put({settings: {size: 1}});
    const bill = await Bill.fetch(id);
    const size = keyOf("size");
    for (const set of [(to: number) => size.set(bill, to), (to: number) => bill.name = `name ${to}`]) {
        adapter.change = own.change!;
        const {arrive, answer} = holding();
        const first = bill.saveChange(() => set(2));
        await arrive(0);
        set(3);
        const second = assert.rejects(bill.saveChange(() => set(4)), /offline/);
        adapter.change = () => Promise.reject(new Error("offline"));
        await answer(0);
        await Promise.all([first, second]);
    }
    assert.deepEqual([bill.settings, bill.name, rowOf(id).settings, rowOf(id).name], [{size: 3}, "name 3", {size: 2}, "name 2"]);

    // Also when she has set it back to what there was before the one that is on its way
    adapter.change = own.change!;
    over = async work => structuredClone(work());
    const other = await Bill.fetch(put({settings: {size: 1}}));
    const {arrive, answer} = holding();
    size.set(other, 2);
    const saving = other.save();
    await arrive(0);
    size.set(other, 1);
    const refused = assert.rejects(other.saveChange(() => size.set(other, 4)), /offline/);
    adapter.change = () => Promise.reject(new Error("offline"));
    await answer(0);
    await Promise.all([saving, refused]);
    assert.deepEqual([settingsOf(other.id), other.settings, other.isDirty], [{size: 2}, {size: 1}, true]);
});

test("a new line that comes with a push before its save is answered is not made twice", async () => {
    for (const isRemoved of [false, true]) {
        const id = put();
        const bill = await Bill.fetch(id);
        const tea = Line.create({name: "Tea", price: 2});
        const {arrive, answer} = holding();
        bill.lines = [...bill.lines, tea];
        const saving = bill.save();
        await arrive(0);
        // Bo adds one too, and the server tells of it
        linesOf(id).push({id: ++lastId, name: "Bun", price: 5});
        Model.changed([{model: "Bill", id}]);
        await arrive(1);
        await answer(1);
        if (isRemoved) {
            bill.lines = bill.lines.filter(line => line !== tea);
        }
        await answer(0);
        await saving;
        assert.deepEqual([tea.isNew, bill.lines.includes(tea), bill.isDirty], [false, !isRemoved, isRemoved]);
        const again = bill.save();
        await arrive(2);
        await answer(2);
        await again;
        const names = isRemoved ? ["Coffee", "Bun"] : ["Coffee", "Tea", "Bun"];
        assert.deepEqual([linesOf(id).map(line => line.name), bill.lines.map(line => line.name)], [names, names]);
        over = async work => structuredClone(work());
    }
});

test("what was asked for before the server said that something changed does not win over what was asked for after it", async () => {
    const id = put({note: "old"});
    const bill = await Bill.fetch(id);
    const {arrive, answer} = holding();
    const reloading = bill.reload();
    await arrive(0);
    rowOf(id).note = "new";
    Model.changed([{model: "Bill", id}]);
    await settled();
    await arrive(1);
    await answer(1);
    await answer(0);
    await reloading;
    assert.equal(bill.note, "new");
    // Also in the other order, and where the first was still to be answered
    rowOf(id).note = "newer";
    Model.changed([{model: "Line", id: bill.lines[0]!.id}, {model: "Bill", id}]);
    await settled();
    await arrive(2);
    await answer(2);
    assert.equal(bill.note, "newer");
});

/** Numbers that look random and are the same each time. */
function numbersFrom(seed: number): () => number {
    return () => {
        seed = seed + 0x6D2B79F5 | 0;
        let mixed = Math.imul(seed ^ seed >>> 15, 1 | seed);
        mixed = mixed + Math.imul(mixed ^ mixed >>> 7, 61 | mixed) ^ mixed;
        return ((mixed ^ mixed >>> 14) >>> 0) / 4294967296;
    };
}

const [OF_ANN, OF_BO] = [["a1", "n.a2", "n.deep.a3", "m.a4"], ["b1", "n.b2", "n.deep.b3", "m.b4"]];
const at = (json: unknown, path: string): Json => path.split(".").reduce<Json | undefined>((one, key) => isObject(one) ? one[key] : undefined, json as Json) ?? null;
const patchOf = (path: string, value: Json) => path.split(".").reduceRight<Json>((inner, key) => ({[key]: inner}), value);

/** What a key was set to, on top of what was set before it. */
interface Setting {
    readonly path: string;
    readonly to: Json;
    readonly before?: Setting;
    isRefused?: true;
}

/**
 * What a key may be in the end. What is refused is as if it had never been. But a save that was waiting for its turn may have
 * taken it along before: then it is either of the two.
 */
const valuesOf = ({path, to, before, isRefused}: Setting): Json[] => !isRefused ? [to]
    : [...sent.some(({settings}) => at(settings, path) === to) ? [to] : [], ...valuesOf(before!)];

/** Ann and Bo do forty things, and every request takes as long as it takes. `FROM` and `RUNS` in the environment are for other runs, and more. */
async function playedFrom(seed: number): Promise<void> {
    const random = numbersFrom(seed);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
    const waiting: (() => void)[] = [];
    const goOn = () => waiting.splice(Math.floor(random() * waiting.length), 1)[0]?.();
    const step = () => new Promise<void>(resolve => waiting.push(resolve));
    const pause = () => new Promise(resolve => setImmediate(resolve));
    const quiet = async () => {
        for (let idle = 0; idle < 3; idle = waiting.length > 0 ? 0 : idle + 1) {
            goOn();
            await pause();
        }
    };
    let isRefusing = random() < 0.3;
    over = async work => {
        await step();
        const answer = structuredClone(work());
        await step();
        return answer;
    };
    adapter.change = (model, id, changes, extras, whole) => isRefusing && random() < 0.3 ? step().then(() => {
        throw new Error("refused");
    }) : own.change!(model, id, changes, extras, whole);
    // A list leaves out something else each time
    adapter.list = () => over(() => ({
        rows: [...rows.values()].map(({id, name, note, lines, settings}) => ({
            id, name: name!, ...random() < 0.3 && {settings: settings!}, ...random() < 0.3 && {note: note!},
            ...random() < 0.5 && {lines: (lines as Row[]).map(({price, ...line}) => ({...line, ...random() < 0.5 && {price: price!}}))},
        } as Row)),
        total: rows.size,
    }));

    rows.clear();
    sent = [];
    const start = pick<Json>([null, {}, {a1: 1, b1: 1}, {n: {a2: 1, b2: 1, deep: {b3: 1}}}, {m: {b4: 1}, n: {deep: {a3: 2}}}]);
    const id = put({settings: start});
    const set = new Map<string, Setting>([...OF_ANN, ...OF_BO].map(path => [path, {path, to: at(start, path)}]));
    const errors: unknown[] = [];
    const added = new Set<Line>();
    const removed = new Set<number>();
    const bos = new Set(linesOf(id).map(one => one.id as number));
    let value = 1;

    const listing = Bill.list();
    await quiet();
    const bill = (await listing).rows[0]!;
    let seen: unknown;
    const page = effect(() => seen = [bill.settings, bill.note, bill.lines.map(line => [line.id, line.name, line.price])]);
    /** Whoever reads it outside of an effect is told when it is not here. */
    const isHere = (read: () => unknown) => {
        try {
            read();
            return true;
        } catch {
            return false;
        }
    };
    const watched = (work: Promise<unknown>) => void work.catch((error: Error) => error.message === "refused" || errors.push(error));
    const setKey = (to: Json): Setting => {
        const path = pick(OF_ANN);
        const before = set.get(path)!;
        const setting: Setting = {path, to, before};
        keyOf(path).set(bill, setting.to);
        if (to !== valuesOf(before)[0]) {
            set.set(path, setting);
        }
        return setting;
    };
    const byBo = (values: (row: Row) => JsonObject) => {
        rows.set(id, {...rowOf(id), ...values(rowOf(id))});
        if (random() < 0.5) {
            Model.changed([pick([{model: "Bill", id}, {model: "Line", id: linesOf(id)[0]?.id ?? 0}])]);
        }
    };
    const doings: [number, () => unknown][] = [
        [20, () => isHere(() => bill.settings) && setKey(random() < 0.25 ? null : ++value)],
        [5, () => bill.name = `Name ${++value}`],
        [14, () => watched(bill.save())],
        [8, () => {
            if (!isHere(() => bill.settings)) {
                return;
            }
            let setting!: Setting;
            // What is set to the same value again is taken back too, so it is another one each time
            watched(bill.saveChange(() => setting = setKey(++value)).catch(error => {
                setting.isRefused = true;
                throw error;
            }));
        }],
        [5, () => {
            if (isHere(() => bill.lines)) {
                const line = Line.create({name: `Ann ${++value}`});
                added.add(line);
                bill.lines = [...bill.lines, line];
            }
        }],
        [2, () => {
            const line = isHere(() => bill.lines) ? pick(bill.lines) : undefined;
            if (line) {
                added.delete(line);
                removed.add(line.id);
                bill.lines = bill.lines.filter(one => one !== line);
            }
        }],
        [12, () => {
            const [path, to] = [pick(OF_BO), random() < 0.25 ? null : ++value];
            set.set(path, {path, to});
            byBo(({settings}) => ({settings: merged(settings, patchOf(path, to))}));
        }],
        [5, () => byBo(({lines}) => ({note: `Note ${++value}`, lines: (lines as Row[]).map((line, index) => index === 0 ? {...line, price: value} : line)}))],
        [2, () => byBo(({lines}) => {
            bos.add(++lastId);
            return {lines: [...lines as Row[], {id: lastId, name: "Bo", price: ++value}]};
        })],
        [3, () => watched(Bill.list())],
        [4, () => watched(bill.reload())],
        [20, () => {
            goOn();
            goOn();
            return pause();
        }],
    ];
    const all = doings.reduce((sum, [weight]) => sum + weight, 0);
    for (let turn = 0; turn < 40; turn++) {
        let left = random() * all;
        await doings.find(([weight]) => (left -= weight) < 0)![1]();
    }
    isRefusing = false;
    await quiet();
    watched(bill.save());
    await quiet();
    Model.changed([{model: "Bill", id}]);
    await quiet();

    const what = `run ${seed}`;
    assert.deepEqual([errors, failures, bill.isDirty], [[], [], false], what);
    const wrong = [...set.values()].filter(setting => !valuesOf(setting).includes(at(settingsOf(id), setting.path)));
    assert.deepEqual(wrong.map(setting => [setting.path, at(settingsOf(id), setting.path), valuesOf(setting)]), [], what);
    const lines = linesOf(id).map(line => line.id as number);
    // One that she removed may come back with an answer from before that, but none is lost and none is there twice
    assert.deepEqual([...bos].filter(line => !removed.has(line) && !lines.includes(line)), [], what);
    assert.deepEqual(lines.filter(line => !bos.has(line)).toSorted(), [...added].map(line => line.id).toSorted(), what);
    assert.deepEqual(seen, [rowOf(id).settings, rowOf(id).note, linesOf(id).map(({id, name, price}) => [id, name, price])], what);
    page.dispose();
}

test("whatever the two do, and in whatever order it comes, nothing is lost and the page shows what there is", async () => {
    const {FROM = 1, RUNS = 400} = process.env;
    for (let seed = Number(FROM); seed < Number(FROM) + Number(RUNS); seed++) {
        await playedFrom(seed);
    }
});
