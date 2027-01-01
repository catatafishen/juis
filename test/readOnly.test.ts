import {afterEach, test} from "node:test";
import assert from "node:assert/strict";
import {building, effect, signal} from "../src/core/signals.ts";
import type {Json} from "../src/data/json.ts";
import {onLoadFailure} from "../src/data/failures.ts";
import {type Entity, Model, readOnly, type ReadOnlyEntity, ReadOnlyModel, type Ref} from "../src/data/model.ts";
import {Query} from "../src/data/query.ts";
import "./rest.ts";
import {mayDelete, mayEdit, present} from "../src/present/present.ts";

interface Bill extends Entity {
    total: number | null;
}

interface Total extends ReadOnlyEntity<string> {
    readonly sum: number;
    readonly largest: Ref<Bill> | null;
}

interface Forecast extends ReadOnlyEntity {
    readonly sum: number;
}

interface Weather extends ReadOnlyEntity {
    readonly degrees: number;
}

const Bill = new Model<Bill>("Bill", "bills", {total: "number"});
const Total = new ReadOnlyModel<Total>("Total", "totals", {id: "string", sum: "number", largest: {to: "Bill"}}, {basedOn: [Bill]});
const Forecast = new ReadOnlyModel<Forecast>("Forecast", "forecasts", {sum: "number"}, {basedOn: [Total]});
const Weather = new ReadOnlyModel<Weather>("Weather", "weather", {degrees: "number"}, {basedOn: "anything"});
const all = [Bill, Total, Forecast, Weather];

const settled = () => new Promise(resolve => setTimeout(resolve));

/** Answers each address with what is there now, or says that there is nothing. Gives the addresses asked for. */
function serving(resources: Record<string, Json>): string[] {
    const asked: string[] = [];
    globalThis.fetch = (url, init) => {
        const address = String(url).replace("/api/", "");
        asked.push(`${init!.method} ${address}`);
        const found = resources[address];
        return Promise.resolve(found === undefined ? new Response(JSON.stringify({error: "Not there"}), {status: 404})
            : new Response(JSON.stringify({data: found, metadata: {}})));
    };
    return asked;
}

/** An owner that is shown for as long as the test runs. */
const running: { dispose(): void }[] = [];
const owner = {effect: (body: () => void) => running.push(effect(body))};
afterEach(() => running.splice(0).forEach(one => one.dispose()));

/** Not asked in place, where the compiler would take it that the value stays what it was found to be. */
const isGone = (followed: { readonly value: unknown }): boolean => followed.value === undefined;
const revisions = () => all.map(model => model.revision.peek());
const changedSince = (before: number[]) => all.filter((model, index) => model.revision.peek() !== before[index]).map(model => model.name);

test("what is only read cannot be written, by the types and while the program runs", async () => {
    const total = Total.ingest({id: "2026", sum: 5, largest: null});
    // @ts-expect-error a field of it is readonly
    assert.throws(() => total.sum = 6, /Total is a ReadOnlyModel, so Total 2026 cannot be changed/);
    // @ts-expect-error there is no such method
    assert.throws(() => total.save(), /cannot be saved/);
    // @ts-expect-error there is no such method
    assert.throws(() => total.delete(), /cannot be deleted/);
    // @ts-expect-error there is no such method
    assert.throws(() => Total.create(), TypeError);
    assert.equal(total.sum, 5);
    assert.ok(!Total.fields.sum.isWritable);
    present(Total, {});
    assert.ok(!mayEdit(Total, total) && !mayDelete(Total, total));
});

test("a read-only model says at compile time what is wrong with its entity", () => {
    interface Assignable extends ReadOnlyEntity {
        sum: number;
    }

    // @ts-expect-error the field has to be readonly
    new ReadOnlyModel<Assignable>("Assignable", "a", {sum: "number"}, {basedOn: []});
    // @ts-expect-error an entity that can be saved belongs to a Model
    new ReadOnlyModel<Bill>("Saved", "b", {total: "number"}, {basedOn: []});
    // @ts-expect-error an entity that is only read belongs to a ReadOnlyModel
    new Model<Total>("Read", "c", {id: "string", sum: "number", largest: {to: "Bill"}});
    // @ts-expect-error what it is based on has to be said
    assert.throws(() => new ReadOnlyModel<Weather>("Unsaid", "d", {degrees: "number"}));
    assert.throws(() => new ReadOnlyModel<Weather>("Early", "e", {degrees: "number"}, {basedOn: [undefined as never]}),
        /Early is based on something that is no model yet/);
});

test("a row without an id is refused by a read-only model, which would make another entity of it each time", () => {
    assert.throws(() => Weather.ingest({degrees: 4}), /sent a Weather without an id/);
});

test("changed has the named models fetched again, and what is based on them", () => {
    let before = revisions();
    Model.changed(["Bill"]);
    assert.deepEqual(changedSince(before), ["Bill", "Total", "Forecast", "Weather"]);
    before = revisions();
    Model.changed(["Forecast"]);
    assert.deepEqual(changedSince(before), ["Forecast", "Weather"]);
    before = revisions();
    Model.changed(["SomethingOfTheServer"]);
    assert.deepEqual(changedSince(before), ["Weather"]);
    before = revisions();
    Model.changed([]);
    assert.deepEqual(changedSince(before), []);
    before = revisions();
    Model.changed("everything");
    assert.deepEqual(changedSince(before), all.map(model => model.name));
    assert.deepEqual(all.map(model => model.revision.peek()), before.map(count => count + 1));
});

test("a save and a delete here have what is based on the model fetched again", async () => {
    serving({"bills/1": {id: 1, total: 8}});
    const bill = Bill.ingest({id: 1, total: 7});
    let before = revisions();
    bill.total = 8;
    await bill.save();
    assert.deepEqual(changedSince(before), ["Total", "Forecast", "Weather"]);
    before = revisions();
    await bill.delete();
    assert.deepEqual(changedSince(before), ["Bill", "Total", "Forecast", "Weather"]);
});

test("a followed entity follows its id and its model, and never shows the one before", async () => {
    const resources: Record<string, Json> = {"weather/1": {id: 1, degrees: 10}, "weather/2": {id: 2, degrees: 20}};
    const asked = serving(resources);
    const id = signal<number | undefined>(undefined);
    const weather = Weather.follow(() => id.value, owner);
    assert.ok(isGone(weather));
    assert.ok(!weather.loading.value);
    id.value = 1;
    assert.ok(weather.loading.value);
    await settled();
    assert.equal(weather.value?.degrees, 10);
    assert.ok(!weather.loading.value);
    id.value = 2;
    assert.ok(isGone(weather));
    await settled();
    assert.equal(weather.value!.degrees, 20);
    resources["weather/2"] = {id: 2, degrees: 21};
    Model.changed(["Bill"]);
    assert.equal(weather.value!.degrees, 20);
    await settled();
    assert.equal(weather.value!.degrees, 21);
    assert.deepEqual(asked, ["GET weather/1", "GET weather/2", "GET weather/2"]);
    assert.throws(() => building(() => weather.value), /was read while a view was built/);
});

test("a followed entity that the page has is there at once, and one that the server no longer has is gone", async () => {
    const failures: string[] = [];
    onLoadFailure((_, what) => failures.push(what));
    const resources: Record<string, Json> = {"weather/3": {id: 3, degrees: 1}};
    serving(resources);
    Weather.ingest({id: 3, degrees: 1});
    const weather = Weather.follow(() => 3, owner);
    assert.equal(weather.value?.degrees, 1);
    await settled();
    // A failure that passes leaves what is shown
    globalThis.fetch = () => Promise.resolve(new Response("{}", {status: 500}));
    Model.changed(["Weather"]);
    await settled();
    assert.equal(weather.value?.degrees, 1);
    assert.ok(weather.error.value);
    serving(resources);
    delete resources["weather/3"];
    Model.changed(["Weather"]);
    await settled();
    assert.ok(isGone(weather));
    resources["weather/3"] = {id: 3, degrees: 2};
    Model.changed(["Weather"]);
    await settled();
    assert.equal(weather.value!.degrees, 2);
    assert.equal(weather.error.value, undefined);
    // That there is none any more is an answer and no failure
    assert.deepEqual(failures, ["Weather 3"]);
});

test("an action on what is only read has fetched again what it changes besides, and nothing else does", async () => {
    interface Member extends ReadOnlyEntity {
        readonly name: string;
        readonly world: Ref<World> | null;
    }
    interface World extends ReadOnlyEntity {
        readonly players: number;
    }
    const World = new ReadOnlyModel<World>("World", "worlds", {players: "number"}, {basedOn: []});
    const Member = new ReadOnlyModel<Member>("Member", "members", {name: "string", world: {to: "World"}}, {basedOn: "anything"});
    // Based on members, it would follow all that they are based on
    const Crowd = new ReadOnlyModel<World>("Crowd", "crowds", {players: "number"}, {basedOn: [Member]});
    const leave = Member.action("leave");
    const fetchedAgain = async (write: () => unknown) => {
        const before = [World, Member, Crowd].map(model => model.revision.peek());
        await write();
        return [World, Member, Crowd].filter((model, index) => model.revision.peek() !== before[index]).map(model => model.name);
    };
    const resources: Record<string, Json> = {
        "members/1": {id: 1, name: "a", world: 8}, "members/1/leave": {id: 1, name: "a", world: 8},
        "worlds/8": {id: 8, players: 4}, "bills/71": {id: 71, total: 1},
    };
    const asked = serving(resources);
    const member = Member.ingest({id: 1, name: "a", world: 8});
    const world = World.ingest({id: 8, players: 5});
    assert.deepEqual(await fetchedAgain(() => leave(member)), ["Member", "Crowd"]);
    Member.affectsListsOf = [World];
    assert.deepEqual(await fetchedAgain(() => leave(member)), ["World", "Member", "Crowd"]);
    const bill = Bill.ingest({id: 71, total: 0});
    bill.total = 1;
    assert.deepEqual(await fetchedAgain(() => bill.save()), ["Member", "Crowd"]);
    // One that is known is here when the action is done
    assert.equal(world.players, 5);
    Member.affects = it => [it.world];
    asked.length = 0;
    await leave(member);
    assert.equal(world.players, 4);
    assert.deepEqual(asked, ["POST members/1/leave", "GET worlds/8"]);
});

test("the lists of what an action gives are fetched again too, and what is based on that", async () => {
    interface Note extends ReadOnlyEntity {
        readonly sum: number;
    }
    const Note = new ReadOnlyModel<Note>("Note", "notes", {sum: "number"}, {basedOn: []});
    const NoteReport = new ReadOnlyModel<Note>("NoteReport", "note-reports", {sum: "number"}, {basedOn: [Note]});
    const credit = Bill.action<Note>("credit", {gives: Note});
    const counts = () => [Bill, Note, NoteReport].map(model => model.revision.peek());
    const notes: Json[] = [];
    const asked = serving({"bills/72/credit": {id: 9, sum: -5}, "bills/72": {id: 72, total: 5}, notes});
    const shown = new Query(Note, () => ({}), owner);
    await settled();
    assert.equal(shown.rows.value.length, 0);
    const before = counts();
    asked.length = 0;
    notes.push({id: 9, sum: -5});
    const note = await credit(Bill.ingest({id: 72, total: 5}));
    await settled();
    // Each is fetched once
    assert.deepEqual(counts().map((count, index) => count - before[index]!), [1, 1, 1]);
    assert.ok(shown.rows.value[0] === note);
    assert.deepEqual(asked, ["POST bills/72/credit", "GET bills/72", "GET notes"]);
});

test("a followed entity that is deleted here is gone without being asked for again", async () => {
    const asked = serving({"bills/5": {id: 5, total: 1}});
    const bill = Bill.follow(() => 5, owner);
    await settled();
    await bill.value!.delete();
    await settled();
    assert.ok(isGone(bill));
    assert.equal(bill.error.value, undefined);
    assert.deepEqual(asked, ["GET bills/5", "DELETE bills/5"]);
});

test("an id that is none is refused before anything is asked for", async () => {
    const failures: unknown[] = [];
    onLoadFailure(error => failures.push(error));
    const asked = serving({});
    await assert.rejects(Weather.fetch(Number("abc")), /is not the id of a Weather, whose ids are numbers/);
    await assert.rejects(Total.fetch(""), /is not the id of a Total, whose ids are texts/);
    const weather = Weather.follow(() => Number("abc"), owner);
    await settled();
    assert.ok(isGone(weather));
    assert.match(String(weather.error.value), /is not the id of a Weather/);
    assert.equal(failures.length, 1);
    assert.deepEqual(asked, []);
});

test("a query tells an empty answer from no answer", async () => {
    serving({weather: []});
    const query = new Query(Weather, () => ({}), owner);
    assert.ok(!query.isAnswered.value);
    await settled();
    assert.ok(query.isAnswered.value);
    assert.deepEqual(query.rows.value, []);
});

test("what is written can be based on others too, for what the server works out of it", async () => {
    interface Account extends Entity {
        limit: number;
        readonly balance: number;
    }
    const Account = new Model<Account>("Account", "accounts", {limit: "number", balance: readOnly("number")}, {basedOn: [Bill]});
    interface AccountSum extends ReadOnlyEntity {
        readonly sum: number;
    }
    const AccountSum = new ReadOnlyModel<AccountSum>("AccountSum", "account-sums", {sum: "number"}, {basedOn: [Account]});
    assert.deepEqual(Bill.basedOn, []);
    assert.throws(() => new Model<Bill>("Late", "late", {total: "number"}, {basedOn: [undefined as never]}), /no model yet/);

    const resources: Record<string, Json> = {"accounts/1": {id: 1, limit: 5, balance: 10}, "bills/70": {id: 70, total: 1}};
    const asked = serving(resources);
    const account = Account.follow(() => 1, owner);
    await settled();
    const bill = Bill.ingest({id: 70, total: 0});
    bill.total = 1;
    resources["accounts/1"] = {id: 1, limit: 5, balance: 9};
    const sums = AccountSum.revision.peek();
    await bill.save();
    await settled();
    assert.equal(account.value?.balance, 9);
    assert.notEqual(AccountSum.revision.peek(), sums);

    // Its own save has the answer, so it is not asked for again
    asked.length = 0;
    await account.value.saveChange(it => it.limit = 5.5);
    await settled();
    assert.equal(asked.filter(one => one.startsWith("GET")).length, 0);
});
