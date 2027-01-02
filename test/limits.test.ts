import {beforeEach, test} from "node:test";
import assert from "node:assert/strict";
import {effect} from "../src/core/signals.ts";
import {
    type Adapter, connect, type Entity, type JsonObject, Model, Query, readOnly, type ReadOnlyEntity, ReadOnlyModel, type Ref, type Row,
    setOnCreate,
} from "../src/data.ts";
import {mayEditField} from "../src/present.ts";

/** A queue whose server decides nearly everything: what is queued is chosen once, a note at any time, and the rest is told. */
interface Job extends Entity {
    readonly position: number;
    readonly owner: Ref<Owner> | null;
    readonly subject: string;
    readonly options: unknown;
    note: string | null;
    readonly parts: Part[];
}

interface Part extends Entity {
    name: string | null;
    readonly price: number | null;
}

interface Owner extends Entity {
    name: string | null;
}

interface Receipt extends ReadOnlyEntity<string> {
    readonly paid: number;
}

interface Load extends ReadOnlyEntity {
    readonly jobs: number;
}

const Owner = new Model<Owner>("Owner", "owners", {name: "string"});
const Part = new Model<Part>("Part", "", {name: "string", price: readOnly("number")});
const Job = new Model<Job>("Job", "jobs", {
    position: readOnly("number"), owner: readOnly({to: "Owner"}), subject: setOnCreate("string"), options: setOnCreate("json"),
    note: "string", parts: {to: "Part", many: true, owned: true},
});
const Receipt = new ReadOnlyModel<Receipt>("Receipt", "receipts", {id: "string", paid: "number"}, {basedOn: []});
const Load = new ReadOnlyModel<Load>("Load", "load", {jobs: "number"}, {basedOn: [Job]});
const moveUp = Job.action("move-up");
const pay = Job.action<Receipt, { amount: number; from: Ref<Owner>; note?: string }>("pay", {gives: Receipt});

let calls: string[] = [];
let answer: Row | undefined;
const rows = new Map<number, Row>();
const own: Adapter = {
    absentFields: "unsent",
    async list(model) {
        calls.push(`list ${model.name}`);
        return {rows: model.name === "Job" ? [...rows.values()] : [], total: 0};
    },
    async get(model, ids) {
        calls.push(`get ${model.name} ${ids.join()}`);
        return ids.flatMap(id => rows.get(id as number) ?? []);
    },
    async create(_model, values) {
        calls.push(`create ${JSON.stringify(values)}`);
        const row = {
            id: rows.size + 1, position: rows.size + 1, owner: null, subject: null, options: null, note: null, parts: [], ...values,
        } as Row;
        rows.set(row.id as number, row);
        return row;
    },
    async change(_model, id, changes, _extras, whole) {
        calls.push(`change ${JSON.stringify(changes)} of ${JSON.stringify(await whole())}`);
        rows.set(id as number, {...rows.get(id as number)!, ...changes});
        return rows.get(id as number)!;
    },
    async delete(_model, id) {
        rows.delete(id as number);
    },
    async act(model, id, {name, gives}, values) {
        calls.push(`act ${model.name} ${id} ${name}${gives ? ` for ${gives.name}` : ""} ${JSON.stringify(values)}`);
        return answer;
    },
};
const adapter: Adapter = {...own};
connect(adapter);

let running: { dispose(): void }[] = [];
const view = {effect: (body: () => void) => running.push(effect(body))};
const settled = () => new Promise(resolve => setTimeout(resolve));
const jobOf = (id: number, more: JsonObject = {}): Job => {
    const row = {id, position: id, owner: 9, subject: "mill", options: {size: 1}, note: null, parts: [], ...more} as Row;
    rows.set(id, row);
    return Job.ingest(row);
};

beforeEach(() => {
    running.forEach(one => one.dispose());
    running = [];
    delete adapter.afterWrite;
    Object.assign(adapter, own);
    rows.clear();
    calls = [];
    answer = undefined;
});

test("a field that only the server sets is not set here, and one that is set on creating is not afterwards", async () => {
    // @ts-expect-error it is readonly in the interface
    assert.throws(() => Job.create().position = 3, /Job.position is declared with readOnly.*Job.action/s);
    assert.throws(() => Job.create({position: 3}), /only the server sets it/);
    const job = Job.create({subject: "mill", note: "a"});
    await job.save();
    assert.equal(calls[0], 'create {"subject":"mill","note":"a"}');
    assert.equal(job.position, 1);
    // @ts-expect-error it is readonly in the interface
    assert.throws(() => job.subject = "farm", /setOnCreate.*Job.create/s);
    assert.throws(() => Job.fieldAt("options").set(job, {}), /setOnCreate/);
    assert.equal(job.isDirty, false);
    job.note = "b";
    await job.save();
    // What the server decides is not sent back to it as if it were chosen here
    assert.match(calls[1]!, /^change \{"note":"b"\} of \{"id":1,"subject":"mill","options":null,"note":"b"/);
    assert.doesNotMatch(calls[1]!, /position/);
});

test("a form knows which fields can be set, in this entity and at a path", () => {
    const [saved, fresh] = [jobOf(1), Job.create({subject: "x"})];
    const {position, subject, note} = Job.fields;
    assert.deepEqual([position, subject, note].map(field => field.isWritable), [false, true, true]);
    assert.deepEqual([position, subject, note].map(field => field.isWritableIn(saved)), [false, false, true]);
    assert.deepEqual([position, subject, note].map(field => field.isWritableIn(fresh)), [false, true, true]);
    assert.equal(mayEditField(subject, saved), false);
    const inside = Job.findField("options.size", "number")!;
    assert.deepEqual([inside.isWritableIn(saved), inside.isWritableIn(fresh)], [false, true]);
    assert.equal(Part.fields.price.isWritable, false);
});

test("another one like it has what was chosen of it, and nothing of what the server gave it", () => {
    const job = jobOf(1, {note: "n", parts: [{id: 5, name: "p", price: 3}]});
    const copy = Job.copy(job);
    assert.deepEqual([copy.subject, copy.note, copy.position, copy.parts[0]!.name, copy.parts[0]!.price], ["mill", "n", null, "p", null]);
    assert.equal(Job.create({...Job.valuesOf(job), parts: []}).subject, "mill");
});

test("the declaration and the interface have to agree", () => {
    // @ts-expect-error a readonly field says who sets it
    new Model<Part>("PartPlain", "", {name: "string", price: "number"});
    // @ts-expect-error a field that is set here is not readOnly
    new Model<Part>("PartLimited", "", {name: readOnly("string"), price: readOnly("number")});
    // @ts-expect-error the kind is still that of the value
    new Model<Part>("PartOther", "", {name: "string", price: readOnly("string")});
    assert.throws(() => readOnly({to: "Part", owned: true}), /not for what an entity owns/);
});

test("an action is sent for the entity, and its answer is taken in", async () => {
    const [job, first] = [jobOf(2), jobOf(1)];
    const lists = [new Query(Job, () => ({}), view), new Query(Load, () => ({}), view)];
    await settled();
    calls = [];
    job.note = "not saved";
    answer = {id: 2, position: 1};
    rows.set(1, {id: 1, position: 2});
    rows.set(2, {id: 2, position: 1});
    assert.equal(await moveUp(job), job);
    await settled();
    assert.deepEqual([job.position, first.position, job.note, job.isDirty], [1, 2, "not saved", true]);
    // The list of the others, and what is worked out from them
    assert.deepEqual(calls, ["act Job 2 move-up {}", "list Job", "list Load"]);
    assert.equal(lists.length, 2);
    // A server that says nothing is asked
    answer = undefined;
    rows.set(2, {id: 2, position: 7});
    await moveUp(job);
    assert.equal(job.position, 7);
});

test("an action can give something else, and sends an entity as its id", async () => {
    const job = jobOf(1);
    rows.set(1, {id: 1, position: 4});
    answer = {id: "r1", paid: 30};
    const receipt: Receipt = await pay(job, {amount: 30, from: Owner.ingest(9)});
    assert.equal(receipt.paid, 30);
    assert.equal(calls[0], 'act Job 1 pay for Receipt {"amount":30,"from":9}');
    assert.equal(job.position, 4);
    answer = undefined;
    await assert.rejects(pay(job, {amount: 1, from: Owner.ingest(9)}), /act of the adapter gave undefined for Receipt/);
    await assert.rejects(async () => pay(job, {amount: 1, from: Owner.create()}), /Save it first/);
    // @ts-expect-error the values are needed
    const missing = () => pay(job);
    assert.ok(missing);
});

test("an action takes its turn with a save, and is of what the server has", async () => {
    const job = jobOf(1);
    answer = {id: 1, position: 1};
    job.note = "first";
    await Promise.all([job.save(), moveUp(job)]);
    assert.deepEqual(calls.filter(call => /^(change|act)/.test(call)).map(call => call.split(" ")[0]), ["change", "act"]);
    await assert.rejects(moveUp(Job.create()), /is new, so save it before the action move-up/);
    await job.delete();
    await assert.rejects(moveUp(job), /has been deleted/);
    const refusing = jobOf(3);
    adapter.act = async () => {
        throw new Error("It is first already");
    };
    await assert.rejects(moveUp(refusing), /first already/);
    delete adapter.act;
    await assert.rejects(moveUp(refusing), /The adapter has no act/);
});

test("where the server tells what has changed, that is fetched and nothing is guessed", async () => {
    const seen: string[] = [];
    const job = jobOf(61);
    new Query(Job, () => ({}), view);
    new Query(Load, () => ({}), view);
    await settled();
    adapter.afterWrite = () => {
        seen.push(`note ${job.note}, dirty ${job.isDirty}`);
        Model.changed(["Load"]);
    };
    calls = [];
    job.note = "x";
    await job.save();
    answer = {id: 61, position: 3};
    await moveUp(job);
    await Job.create({subject: "s"}).save();
    await job.delete();
    await settled();
    assert.deepEqual(calls.filter(call => call.startsWith("list")), Array(4).fill("list Load"));
    // It is told when the answer is taken in
    assert.equal(seen[0], "note x, dirty false");
});
