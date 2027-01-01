import {test} from "node:test";
import assert from "node:assert/strict";
import {building, computed, effect, once} from "../src/core/signals.ts";
import type {Json} from "../src/data/json.ts";
import {eq, every, ge, isIn} from "../src/data/filter.ts";
import {asc, count, desc, type Entity, type Field, type ListOptions, loadAndRead, Model, onUnknownField, type Ref, readsUnsaved, sum} from "../src/data/model.ts";
import {exportRows, sent} from "./rest.ts";

interface Contact extends Entity {
    name: string | null;
}

interface BillItem extends Entity {
    text: string | null;
    price: number | null;
}

interface Bill extends Entity {
    number: number | null;
    date: Date | null;
    contact: Ref<Contact> | null;
    items: BillItem[];
}

const Contact = new Model<Contact>("Contact", "contacts", {name: "string"});
const BillItem = new Model<BillItem>("BillItem", "bill-items", {text: "string", price: "number"});
const Bill = new Model<Bill>("Bill", "bills", {
    number: "number",
    date: "date",
    contact: {to: "Contact"},
    items: {to: "BillItem", many: true, owned: true},
});

interface Call {
    method: string;
    url: string;
    headers: Record<string, string>;
    body: Json | undefined;
    form?: FormData;
}

/** What the server answers for an entity that it does not have. */
const missing = {error: "Not there"};

/** Answers the requests with the given responses, in order, and records what was asked. */
function serverAnswering(...responses: Json[]): Call[] {
    const calls: Call[] = [];
    globalThis.fetch = (url, init) => {
        calls.push({
            method: init!.method!,
            url: String(url),
            headers: Object.fromEntries((init!.headers as Headers).entries()),
            body: typeof init!.body === "string" ? JSON.parse(init!.body) as Json : undefined,
            ...init!.body instanceof FormData && {form: init!.body},
        });
        const response = responses.shift();
        return Promise.resolve(new Response(JSON.stringify(response), {status: response === missing ? 404 : 200}));
    };
    return calls;
}

const tick = () => new Promise(resolve => setTimeout(resolve));

test("spreading an entity fails and says how its values are copied", () => {
    const contact = Contact.ingest({id: 30, name: "Bo"});
    const bill = Bill.ingest({id: 31, number: 3, contact: 30, items: []});
    assert.throws(() => ({...bill}), /An entity cannot be spread or cloned: Bill\.valuesOf\(entity\)/);
    assert.throws(() => Object.assign({}, bill), /cannot be spread/);
    const copy = Bill.create({...Bill.valuesOf(bill), number: 4});
    assert.ok(copy.isNew);
    assert.equal(copy.number, 4);
    assert.equal(copy.contact, contact);
    assert.equal(bill.number, 3);
});

test("a field that is read while a view is built is named in the error", () => {
    const contact = Contact.ingest({id: 32, name: "Bo"});
    assert.throws(() => building(() => contact.name), /^Error: Contact\.name, a value that can change, was read while/);
    assert.equal(building(() => once(() => contact.name)), "Bo");
});

test("a new entity has empty lists for its relations to many, which are sent only when filled", async () => {
    const bill = Bill.create({number: 9});
    assert.deepEqual(bill.items, []);
    assert.notEqual(bill.items, Bill.create().items);
    const calls = serverAnswering({data: {id: 90, number: 9, items: []}}, {
        data: {
            id: 91,
            number: 10,
            items: [{id: 92, price: 2}]
        }
    });
    await bill.save();
    assert.deepEqual(calls[0]!.body, {number: 9});
    const filled = Bill.create({number: 10});
    filled.items = [...filled.items, BillItem.create({price: 2})];
    await filled.save();
    assert.deepEqual(calls[1]!.body, {number: 10, items: [{price: 2}]});
});

test("a copy of an entity shares what it refers to and has copies of what it owns", async () => {
    const bill = Bill.ingest({
        id: 60,
        number: 6,
        contact: {id: 61, name: "Eva"},
        items: [{id: 62, text: "Work", price: 5}]
    });
    const copy = Bill.copy(bill, ["number", "price"]);
    assert.ok(copy.isNew);
    assert.equal(copy.number, null);
    assert.equal(copy.contact, bill.contact);
    assert.notEqual(copy.items[0], bill.items[0]);
    assert.ok(copy.items[0]!.isNew);
    const calls = serverAnswering({data: {id: 63, number: 7, contact: 61, items: [{id: 64, text: "Work"}]}});
    await copy.save();
    assert.deepEqual(calls[0]!.body, {contact: 61, items: [{text: "Work"}]});
    assert.equal(bill.items[0]!.id, 62);
});

test("an entity is one object however often the server sends it", () => {
    const bill = Bill.ingest({id: 1, number: 7, contact: {id: 10, name: "Ada"}, items: []});
    const other = Bill.ingest({id: 2, number: 8, contact: 10, items: []});
    assert.equal(bill.contact, other.contact);
    assert.equal(Bill.ingest(1), bill);
    assert.equal(bill.contact?.loaded?.name, "Ada");
});

test("a field that the server leaves out reads as empty, and writing empty to it is no change", () => {
    const bill = Bill.ingest({id: 4});
    assert.equal(bill.number, null);
    assert.equal(bill.contact, null);
    assert.deepEqual(bill.items, []);
    assert.equal(bill.items, bill.items);
    bill.number = null;
    assert.ok(!bill.isDirty);
});

test("values are converted to their types on the way in", () => {
    const bill = Bill.ingest({
        id: 3,
        number: 9,
        date: "2026-12-28",
        contact: null,
        items: [{id: 30, text: "Work", price: 50}]
    });
    assert.equal(bill.date?.getFullYear(), 2026);
    assert.equal(bill.items[0]?.text, "Work");
    assert.equal(bill.items[0], BillItem.peek(30));
    assert.equal(bill.contact, null);
});

test("a save sends only what changed, with references as ids", async () => {
    const bill = Bill.ingest({
        id: 4,
        number: 1,
        date: "2026-01-01",
        contact: 10,
        items: [{id: 40, text: "A", price: 1}, {id: 41, text: "B", price: 2}]
    });
    const calls = serverAnswering({data: {id: 4, number: 2, contact: 11, items: [40, {id: 41, text: "B", price: 3}]}});
    bill.number = 2;
    bill.contact = Contact.ingest({id: 11, name: "Grace"});
    bill.items[1]!.price = 3;
    assert.equal(bill.isDirty, true);
    await bill.save();
    assert.deepEqual(calls, [{
        method: "PATCH",
        url: "/api/bills/4",
        headers: {"content-type": "application/json"},
        body: {id: 4, number: 2, contact: 11, items: {added: [], changed: [{id: 41, price: 3}], removed: []}},
    }]);
    assert.equal(bill.isDirty, false);
    assert.equal(bill.items[1]!.price, 3);
});

test("a value set back to what the server has is not a change", () => {
    const bill = Bill.ingest({id: 5, number: 1, contact: null, items: []});
    bill.number = 2;
    bill.number = 1;
    assert.equal(bill.isDirty, false);
    bill.number = 3;
    bill.revert();
    assert.equal(bill.number, 1);
});

test("a new entity is posted, gets its id and changes the revision of its model", async () => {
    const calls = serverAnswering({data: {id: 60, name: "Linus"}});
    const revision = Contact.revision.peek();
    const contact = Contact.create({name: "Linus"});
    assert.equal(contact.isNew, true);
    await contact.save();
    assert.equal(calls[0]!.method, "POST");
    assert.deepEqual(calls[0]!.body, {name: "Linus"});
    assert.equal(contact.id, 60);
    assert.equal(Contact.peek(60), contact);
    assert.equal(Contact.revision.peek(), revision + 1);
    const writes = Contact.writes.peek();
    serverAnswering({data: {id: 60, name: "Linus T"}}, {});
    contact.name = "Linus T";
    await contact.save();
    assert.equal(Contact.revision.peek(), revision + 1);
    assert.equal(Contact.writes.peek(), writes + 1);
    await contact.delete();
    assert.equal(Contact.writes.peek(), writes + 2);
});

test("references read in the same tick are loaded in one request, and the reader runs again", async () => {
    const bills = [Bill.ingest({id: 70, contact: 700, items: []}), Bill.ingest({id: 71, contact: 701, items: []})];
    const calls = serverAnswering({
        data: [{id: 700, name: "Ken"}, {id: 701, name: "Dennis"}],
        metadata: {totalCount: 2}
    });
    const seen: (string | undefined)[][] = [];
    effect(() => void seen.push(bills.map(bill => bill.contact?.loaded?.name ?? undefined)));
    await tick();
    assert.equal(calls.length, 1);
    assert.equal(decodeURI(calls[0]!.headers.where!), `{"f1":"id","o":"in","v":[700,701]}`);
    assert.deepEqual(seen.at(-1), ["Ken", "Dennis"]);
    assert.deepEqual(seen[0], [undefined, undefined]);
});

test("a list sends paging, order and filter in headers and returns entities", async () => {
    const calls = serverAnswering({data: [{id: 80, name: "Ada"}], metadata: {totalCount: 41}});
    const ada = Contact.ingest({id: 80, name: "Old name"});
    const page = await Contact.list({
        filter: every(eq(Contact.fields.name, "Ada"), isIn(Contact.fields.id, [80, 81])),
        orderBy: [desc(Contact.fields.name), asc(Contact.fields.id)],
        maxRows: 20,
        firstRow: 40,
        query: {"app-id": 7},
    });
    assert.equal(calls[0]!.url, "/api/contacts?app-id=7");
    assert.equal(calls[0]!.headers["max-rows"], "20");
    assert.equal(calls[0]!.headers["first-row"], "40");
    assert.equal(decodeURI(calls[0]!.headers["order-by"]!), "name desc, id");
    // @ts-expect-error a list is not sorted by a reference, but by a field of what it refers to
    assert.equal(asc(Bill.fields.contact).descending, false);
    // @ts-expect-error contacts are not sorted by a field of bills
    const ofBills: ListOptions<Contact> = {orderBy: [asc(Bill.fields.number)]};
    assert.equal(ofBills.orderBy?.length, 1);
    assert.equal(decodeURI(calls[0]!.headers.where!),
        `{"l":{"f1":"name","o":"=","v":"Ada"},"o":"and","r":{"f1":"id","o":"in","v":[80,81]}}`);
    assert.deepEqual(page.rows, [ada]);
    assert.equal(page.total, 41);
    assert.equal(ada.name, "Ada");
});

test("a filter on a relation compares the id", () => {
    const contact = Contact.ingest({id: 90, name: "Ada"});
    assert.deepEqual(sent(eq(Bill.fields.contact, contact)), {f1: "contact.id", o: "=", v: 90});
});

test("a deleted entity is marked and changes the revision of its model", async () => {
    const contact = Contact.ingest({id: 95, name: "Ada"}) as Contact & { deleted?: boolean };
    const calls = serverAnswering({});
    const revision = Contact.revision.peek();
    await contact.delete();
    assert.equal(calls[0]!.method, "DELETE");
    assert.equal(calls[0]!.url, "/api/contacts/95");
    assert.equal(Contact.revision.peek(), revision + 1);
});

test("a field at a path reads and writes inside a JSON field and through a reference", async () => {
    interface Order extends Entity {
        extra: unknown;
        contact: Ref<Contact> | null;
    }

    const Order = new Model<Order>("Order", "orders", {extra: "json", contact: {to: "Contact"}});
    const color = Order.findField("extra.color")!;
    const due = Order.findField("extra.due", "date")!;
    const contactName = Order.fieldAt("contact.name");
    assert.equal(Order.findField("extra.color"), color);
    assert.equal(Order.findField("contact.name"), contactName);
    assert.equal(contactName.kind, "string");
    // Only inside JSON is the kind what is asked for, and whoever asks first does not decide it for the others
    assert.equal(Order.findField("contact.name", "date"), contactName);
    assert.equal(Order.findField("extra.due", "date"), due);
    const dueAsText = Order.findField("extra.due")!;
    assert.deepEqual([dueAsText.kind, due.kind], ["string", "date"]);
    assert.equal(Order.findField("extra.late")?.kind, "string");
    assert.equal(Order.findField("extra.late", "date")?.kind, "date");
    assert.equal(Order.findField("missing.color"), undefined);
    assert.equal(Order.findField("contact.missing"), undefined);

    const order = Order.ingest({
        id: 1,
        extra: {color: "red", size: 2, due: "2026-03-01"},
        contact: {id: 96, name: "Ada"}
    });
    assert.equal(color.get(order), "red");
    assert.equal((due.get(order) as Date).getFullYear(), 2026);
    const name: string | null | undefined = contactName.get(order);
    assert.equal(name, "Ada");
    assert.equal(Order.fields.contact.get(order), order.contact);
    assert.equal("contact.name" in order, false);

    color.set(order, "blue");
    due.set(order, new Date(2027, 0, 5));
    // The contact is not the order's: it is saved on its own, so the order has no way to change it
    assert.ok(color.isWritable);
    assert.ok(!contactName.isWritable);
    assert.throws(() => contactName.set(order, "Grace"), /Order\.contact\.name cannot be set/);
    order.contact!.loaded!.name = "Grace";
    contactName.revert(order);
    assert.equal(contactName.get(order), "Grace");
    const calls = serverAnswering({data: {id: 1, extra: {color: "blue", size: 2, due: "2027-01-05"}}});
    await order.save();
    assert.deepEqual(calls[0]!.body, {id: 1, extra: {color: "blue", size: 2, due: "2027-01-05"}});
});

test("a path that is written in the code is checked when it is compiled", () => {
    assert.equal(Bill.fieldAt("contact.name").name, "contact.name");
    assert.equal(Bill.fieldAt("number"), Bill.fields.number);
    const bill = Bill.ingest({id: 77, number: 7, contact: null, items: [{id: 78, price: 5}, {id: 79, price: 8}]});
    const prices: (number | null | undefined)[] = Bill.fieldAt("items.price").get(bill);
    assert.deepEqual(prices, [5, 8]);
    assert.deepEqual(sent(eq(Bill.fieldAt("items.price"), 8)), {f1: "items.price", o: "=", v: 8});
    // @ts-expect-error an item has no name
    assert.throws(() => Bill.fieldAt("items.name"));
    // @ts-expect-error a bill has no customer
    assert.throws(() => Bill.fieldAt("customer.name"), /Bill has no field customer.name/);
    // @ts-expect-error a contact has no city
    assert.throws(() => Bill.fieldAt("contact.city"));
    // @ts-expect-error a number refers to nothing
    assert.throws(() => Bill.fieldAt("number.name"));

    assert.deepEqual(Bill.fieldsAt("number", "contact.name"), [Bill.fields.number, Bill.fieldAt("contact.name")]);
    // @ts-expect-error one path that exists does not let another through
    assert.throws(() => Bill.fieldsAt("contact.name", "contact.city"), /Bill has no field contact.city/);
    // @ts-expect-error what an entity can do is not a field of it
    assert.throws(() => Bill.fieldsAt("save"));

    const unknown: string[] = [];
    onUnknownField((model, name) => unknown.push(`${model.name} ${name}`));
    assert.deepEqual(Bill.findFields(["number", "colour"]), [Bill.fields.number]);
    assert.deepEqual(unknown, ["Bill colour"]);
    // @ts-expect-error the name of a contact is not a number
    const wrong: Field<Bill, number> = Bill.fieldAt("contact.name");
    assert.equal(wrong.kind, "string");
});

test("a derived field is worked out from the entity and cannot be set", () => {
    const shout = Contact.derive("shout", "string", contact => contact.name?.toUpperCase());
    const contact = Contact.ingest({id: 97, name: "Ada"});
    assert.equal(shout.get(contact), "ADA");
    assert.equal(Contact.findField("shout"), shout);
    assert.equal(Bill.findField("contact.shout")?.get(Bill.ingest({id: 98, contact: 97, items: []})), "ADA");
    assert.throws(() => shout.set(contact, "BO"), /cannot be set/);
});

test("an entity is fetched again when asked to, and when what affects it is saved or deleted", async () => {
    const bill = Bill.ingest({id: 100, number: 1, contact: null, items: [{id: 101, text: "A", price: 1}]});
    let calls = serverAnswering({data: {id: 100, number: 2}});
    await bill.reload();
    assert.equal(calls[0]!.url, "/api/bills/100");
    assert.equal(bill.number, 2);

    interface Payment extends Entity {
        amount: number | null;
        bill: Ref<Bill> | null;
    }

    const Payment = new Model<Payment>("Payment", "payments", {amount: "number", bill: {to: "Bill"}});
    Payment.affects = payment => [payment.bill];
    Payment.affectsListsOf = [Contact];
    const contactLists = Contact.revision.value;
    const payment = Payment.create({amount: 5, bill});
    calls = serverAnswering({data: {id: 102, amount: 5, bill: 100}}, {data: {id: 100, number: 3}}, {}, {
        data: {
            id: 100,
            number: 4
        }
    });
    await payment.save();
    assert.deepEqual(calls.map(call => `${call.method} ${call.url}`), ["POST /api/payments", "GET /api/bills/100"]);
    assert.equal(bill.number, 3);
    assert.equal(Contact.revision.value, contactLists + 1);
    await payment.delete();
    assert.equal(bill.number, 4);
    assert.equal(Contact.revision.value, contactLists + 2);
});

test("a field at a path through many takes one by its place or its name, or the value of each", () => {
    interface Member extends Entity {
        name: string;
        role: string;
    }

    interface Team extends Entity {
        members: Member[];
    }

    const Member = new Model<Member>("Member", "members", {name: "string", role: "string"});
    const Team = new Model<Team>("Team", "teams", {members: {to: "Member", many: true}});
    const first = Team.findField("members.0")!;
    const named = Team.findField("members._Ada.role")!;
    const names = Team.findField("members.name")!;
    assert.equal(first.target, Member);
    assert.equal(first.many, false);
    assert.equal(named.kind, "string");

    const team = Team.ingest({
        id: 1,
        members: [{id: 1, name: "Bo", role: "cook"}, {id: 2, name: "Ada", role: "pilot"}]
    });
    assert.equal(first.get(team), team.members[0]);
    assert.equal(named.get(team), "pilot");
    assert.deepEqual(names.get(team), ["Bo", "Ada"]);
    assert.equal(Team.findField("members.5.name")?.get(team), undefined);
    assert.equal(Team.findField("members._Cy")?.get(team), null);
});

test("a list has what the server worked out of all its rows, and lacks what the server left out", async () => {
    const [prices, items, texts] = [sum(BillItem.fields.price), count(BillItem.id), count(BillItem.fields.text)];
    // @ts-expect-error -- a text has no sum
    sum(BillItem.fields.text);
    const calls = serverAnswering({
        data: [],
        metadata: {
            totalCount: 40,
            aggregations: [{field: "price", aggregation: "sum", result: 12.5}, {
                field: "id",
                aggregation: "count",
                result: 40
            }],
        },
    });
    const page = await BillItem.list({aggregates: [prices, items, texts]});
    assert.deepEqual(JSON.parse(decodeURI(calls[0]!.headers.aggregations!)), [
        {aggregation: "sum", field: "price"}, {aggregation: "count", field: "id"}, {
            aggregation: "count",
            field: "text"
        },
    ]);
    assert.equal(page.aggregates.get(prices), 12.5);
    assert.equal(page.aggregates.get(items), 40);
    assert.equal(page.aggregates.has(texts), false);
});

test("an export asks for the rows of a list as a file with the chosen columns", async () => {
    let headers: Record<string, string> = {};
    globalThis.fetch = (_, init) => {
        headers = Object.fromEntries((init!.headers as Headers).entries());
        return Promise.resolve(new Response("a file", {headers: {"content-disposition": 'attachment; filename="bills.html"'}}));
    };
    const {number, date} = Bill.fields;
    const file = await exportRows(Bill, {
        format: "html",
        filter: eq(number, 7),
        orderBy: [desc(date)],
        columns: [{field: number, title: "Number, as printed", summed: true}, {
            field: Bill.fieldAt("contact.name"),
            title: "Payer"
        }],
    });
    assert.equal(file.name, "bills.html");
    assert.equal(await file.blob.text(), "a file");
    assert.equal(headers.accept, "text/html");
    assert.equal(headers.columns, "number,contact.name");
    assert.equal(decodeURI(headers["column-names"]!), "Number  as printed,Payer");
    assert.equal(headers["summed-columns"], "number");
    assert.equal(decodeURI(headers["order-by"]!), "date desc");
    assert.ok(headers.where);

    await exportRows(Bill, {format: "csv", columns: [{field: number, title: "Number"}, {field: date}]});
    assert.equal(headers["column-names"], undefined);
});

test("a chosen file is sent as a form after the fields, and the field has its address afterwards", async () => {
    interface Letterhead extends Entity {
        name: string | null;
        logo: string | null;
    }

    const Letterhead = new Model<Letterhead>("Letterhead", "letterheads", {name: "string", logo: "string"});
    const letterhead = Letterhead.ingest({id: 7, name: "Old", logo: null});
    const logo = Letterhead.fields.logo;
    const file = new File(["png"], "logo.png", {type: "image/png"});
    letterhead.name = "New";
    letterhead.chooseFile(logo, file);
    assert.equal(letterhead.chosenFile(logo), file);
    assert.ok(letterhead.isDirty);

    const calls = serverAnswering({data: {id: 7, name: "New", logo: null}},
        {data: {id: 7, name: "New", logo: "/files/a.png"}});
    await letterhead.save();

    assert.deepEqual(calls.map(({method, url}) => `${method} ${url}`),
        ["PATCH /api/letterheads/7", "POST /api/letterheads/7/logo"]);
    assert.equal(calls[1]!.form!.get("file"), file);
    assert.equal(calls[1]!.headers["content-type"], undefined);
    assert.equal(letterhead.logo, "/files/a.png");
    assert.equal(letterhead.chosenFile(logo), undefined);
    assert.ok(!letterhead.isDirty);
});

test("the fields that a model is given are checked against the type of its entity", () => {
    interface Memo extends Entity {
        title: string | null;
        due: Date | null;
        author: Ref<Contact> | null;
        tags: string[];
        readers: Contact[];
    }

    const specs = {
        title: "string", due: "date", author: {to: "Contact"}, tags: "json", readers: {to: "Contact", many: true},
    } as const;
    assert.equal(new Model<Memo>("Memo", "memos", specs).fieldList.length, 6);
    // @ts-expect-error a text is not declared as a number
    assert.ok(new Model<Memo>("MemoWithNumber", "memos", {...specs, title: "number"}));
    // @ts-expect-error every field of the entity is declared
    assert.ok(new Model<Memo>("MemoWithLess", "memos", {title: "string"}));
    // @ts-expect-error a reference to many says that it is to many
    assert.ok(new Model<Memo>("MemoWithOne", "memos", {...specs, readers: {to: "Contact"}}));
    // @ts-expect-error a list of texts is not a reference
    assert.ok(new Model<Memo>("MemoWithReference", "memos", {...specs, tags: {to: "Contact", many: true}}));
    // @ts-expect-error a field that the entity does not have is not declared
    assert.ok(new Model<Memo>("MemoWithMore", "memos", {...specs, colour: "string"}));
});

test("a field that only the server has is filtered by, is found by its name, and cannot be read", () => {
    interface Report extends Entity {
        quantity: number | null;
    }

    const Report = new Model<Report>("Report", "reports", {quantity: "number"});
    const ticketDate = Report.serverField("ticket.date", "date");
    const date: Date | null = new Date("2026-03-01T00:00:00Z");
    assert.deepEqual(sent(ge(ticketDate, date)), {f1: "ticket.date", o: ">=", v: "2026-03-01T00:00:00.000Z"});
    assert.equal(Report.findField("ticket.date"), ticketDate);
    const row = Report.ingest({quantity: 3});
    assert.ok(row.id < 0);
    assert.throws(() => ticketDate.get(row), /Report\.ticket\.date is only for filters and orders/);
});

test("what is changed while a save is on its way stays a change", async () => {
    const contact = Contact.ingest({id: 800, name: "Ada"});
    let answer!: (response: Response) => void;
    globalThis.fetch = () => new Promise(resolve => answer = resolve);
    contact.name = "Ada L";
    const saving = contact.save();
    await tick();
    contact.name = "Ada Lovelace";
    answer(new Response(JSON.stringify({data: {id: 800, name: "Ada L"}})));
    await saving;
    assert.equal(contact.name, "Ada Lovelace");
    assert.ok(contact.isDirty);
    const calls = serverAnswering({data: {id: 800, name: "Ada Lovelace"}});
    await contact.save();
    assert.deepEqual(calls[0]!.body, {id: 800, name: "Ada Lovelace"});
    assert.ok(!contact.isDirty);
});

test("a second save while the first is on its way does not create the entity twice", async () => {
    const calls = serverAnswering({data: {id: 810, name: "Bo"}});
    const contact = Contact.create({name: "Bo"});
    await Promise.all([contact.save(), contact.save()]);
    assert.equal(calls.length, 1);
    assert.equal(contact.id, 810);
});

test("a save that is asked for during another sends afterwards what was changed in between", async () => {
    const contact = Contact.ingest({id: 811, name: "Bo"});
    const calls = serverAnswering({data: {id: 811, name: "Bo A"}}, {data: {id: 811, name: "Bo B"}});
    contact.name = "Bo A";
    const first = contact.save();
    await tick();
    contact.name = "Bo B";
    await Promise.all([first, contact.save()]);
    assert.deepEqual(calls.map(call => call.body), [{id: 811, name: "Bo A"}, {id: 811, name: "Bo B"}]);
    assert.ok(!contact.isDirty);
});

test("a save that is asked for during one that fails is still sent, and does not get the failure of the other", async () => {
    const contact = Contact.ingest({id: 814, name: "Bo"});
    const bodies: unknown[] = [];
    globalThis.fetch = (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Promise.resolve(bodies.length === 1
            ? new Response("{}", {status: 500})
            : new Response(JSON.stringify({data: {id: 814, name: "Bo A"}})));
    };
    contact.name = "Bo A";
    const first = assert.rejects(contact.save(), /status 500/);
    const second = contact.save();
    await first;
    assert.equal(await second, contact);
    assert.deepEqual(bodies, [{id: 814, name: "Bo A"}, {id: 814, name: "Bo A"}]);
    assert.ok(!contact.isDirty);
});

test("a date or a list that is set to what the server has is not a change", () => {
    const bill = Bill.ingest({id: 812, date: "2026-03-01", items: [{id: 813, price: 1}]});
    bill.date = new Date(2026, 2, 1);
    bill.items = [...bill.items];
    assert.ok(!bill.isDirty);
    bill.date = new Date(2026, 2, 2);
    assert.ok(bill.isDirty);
});

test("new children stay the same objects when they are saved, with what was changed in them on the way", async () => {
    const bill = Bill.ingest({id: 814, items: [{id: 815, text: "Old"}]});
    const [first, second] = [BillItem.create({text: "First"}), BillItem.create({text: "Second"})];
    bill.items = [...bill.items, first, second];
    let answer!: (response: Response) => void;
    globalThis.fetch = () => new Promise(resolve => answer = resolve);
    const saving = bill.save();
    await tick();
    second.price = 7;
    answer(new Response(JSON.stringify({
        data: {id: 814, items: [{id: 817, text: "Second"}, 815, {id: 816, text: "First"}]},
    })));
    await saving;
    assert.deepEqual([first.id, second.id], [816, 817]);
    assert.deepEqual(bill.items, [second, BillItem.peek(815), first]);
    assert.equal(second.text, "Second");
    assert.equal(second.price, 7);
    const calls = serverAnswering({data: {id: 814, items: [{id: 817, price: 7}, 815, 816]}});
    await bill.save();
    assert.deepEqual(calls[0]!.body, {id: 814, items: {added: [], changed: [{id: 817, price: 7}], removed: []}});
});

test("a field says whether its value is unsaved, also at a path and for what the entity owns", async () => {
    interface Note extends Entity {
        title: string | null;
        extra: Record<string, Json> | null;
        author: Ref<Contact> | null;
        lines: BillItem[];
    }

    const Note = new Model<Note>("Note", "notes", {
        title: "string", extra: "json", author: {to: "Contact"}, lines: {to: "BillItem", many: true, owned: true},
    });
    const {title, lines} = Note.fields;
    const [color, authorName] = [Note.findField("extra.color")!, Note.findField("author.name")!];
    const note = Note.ingest({
        id: 870, title: "Old", extra: {color: "red", size: 1}, author: {id: 871, name: "Ada"}, lines: [{id: 872, text: "One"}],
    });
    const author = Contact.peek(871)!;
    const dirty = () => [title, color, authorName, lines].filter(field => field.isDirty(note)).map(field => field.name);
    const seen: string[][] = [];
    const watching = effect(() => seen.push(dirty()));
    note.title = "New";
    note.title = "Old";
    color.set(note, "blue");
    author.name = "Ada L";
    note.lines[0]!.text = "Two";
    assert.deepEqual(seen, [[], ["title"], [], ["extra.color"], ["extra.color", "author.name"],
        ["extra.color", "author.name", "lines"]]);
    note.revert();
    assert.deepEqual(dirty(), ["author.name"]);
    serverAnswering({data: {id: 871, name: "Ada L"}});
    await author.save();
    assert.deepEqual(dirty(), []);
    watching.dispose();

    const fresh = Note.create({title: "Fresh"});
    assert.ok(title.isDirty(fresh));
    assert.ok(!color.isDirty(fresh));
    assert.ok(!lines.isDirty(fresh));
});

interface Job extends Entity {
    title: string | null;
    note: string | null;
    extra: Record<string, Json> | null;
    lines: BillItem[];
    main: BillItem | null;
}

const Job = new Model<Job>("Job", "jobs", {
    title: "string",
    note: "string",
    extra: {json: "merged"},
    lines: {to: "BillItem", many: true, owned: true},
    main: {to: "BillItem", owned: true},
});

test("a save of some fields sends those, also of what the entity owns, and leaves the rest a change", async () => {
    const {title, note, lines} = Job.fields;
    const [mainPrice, mainText] = [Job.fieldAt("main.price"), Job.fieldAt("main.text")];
    const job = Job.ingest({
        id: 880, title: "Old", note: "Old", main: {id: 881, text: "Main", price: 1},
        lines: [{id: 882, text: "One"}, {id: 883, text: "Two"}],
    });
    job.title = "New";
    job.note = "New";
    mainPrice.set(job, 2);
    mainText.set(job, "Changed");
    job.lines[0]!.text = "First";
    job.lines[0]!.price = 5;
    const calls = serverAnswering(
        {data: {id: 880, title: "New"}},
        {data: {id: 880, main: {id: 881, text: "Main", price: 2}}},
        {data: {id: 880, lines: [{id: 882, text: "First", price: 5}, 883]}},
        {data: {id: 880, note: "New", main: {id: 881, text: "Changed", price: 2}}});
    const dirty = () => [title, note, mainPrice, mainText, lines].filter(field => field.isDirty(job)).map(field => field.name);

    await job.save({only: [title]});
    assert.deepEqual(calls[0]!.body, {id: 880, title: "New"});
    assert.deepEqual(dirty(), ["note", "main.price", "main.text", "lines"]);

    // A form hands over its fields as it shows them, which is something that refers to the field
    await job.save({only: [{field: mainPrice}]});
    assert.deepEqual(calls[1]!.body, {id: 880, main: {id: 881, price: 2}});
    assert.deepEqual(dirty(), ["note", "main.text", "lines"]);

    await job.save({only: [lines]});
    assert.deepEqual(calls[2]!.body, {id: 880, lines: {added: [], changed: [{id: 882, text: "First", price: 5}], removed: []}});
    assert.deepEqual(dirty(), ["note", "main.text"]);

    await job.save();
    assert.deepEqual(calls[3]!.body, {id: 880, note: "New", main: {id: 881, text: "Changed"}});
    assert.ok(!job.isDirty);
});

test("what a field fills in is saved and reverted with it, also at a path", async () => {
    interface Row extends Entity {
        product: string | null;
        unit: string | null;
        note: string | null;
    }

    interface Order extends Entity {
        customer: string | null;
        street: string | null;
        note: string | null;
        main: Row | null;
    }

    const Row = new Model<Row>("FilledRow", "filled-rows", {product: "string", unit: "string", note: "string"});
    const Order = new Model<Order>("FilledOrder", "filled-orders", {
        customer: "string", street: "string", note: "string", main: {to: "FilledRow", owned: true},
    });
    Order.fields.customer.fills(Order.fields.street);
    Row.fields.product.fills(Row.fields.unit);
    const mainProduct = Order.fieldAt("main.product");
    const order = Order.ingest({
        id: 890, customer: "Ada", street: "Old road", note: "Old", main: {id: 891, product: "Nail", unit: "kg", note: "Old"},
    });
    const choose = () => {
        Object.assign(order, {customer: "Bo", street: "New road", note: "New"});
        Object.assign(order.main!, {product: "Screw", unit: "pcs", note: "New"});
    };
    choose();
    Order.fields.customer.revert(order);
    mainProduct.revert(order);
    assert.deepEqual([order.customer, order.street, order.note], ["Ada", "Old road", "New"]);
    assert.deepEqual([order.main!.product, order.main!.unit, order.main!.note], ["Nail", "kg", "New"]);

    choose();
    const calls = serverAnswering(
        {data: {id: 890, customer: "Bo", street: "New road"}},
        {data: {id: 890, main: {id: 891, product: "Screw", unit: "pcs"}}});
    await order.save({only: [Order.fields.customer]});
    assert.deepEqual(calls[0]!.body, {id: 890, customer: "Bo", street: "New road"});
    await order.save({only: [mainProduct]});
    assert.deepEqual(calls[1]!.body, {id: 890, main: {id: 891, product: "Screw", unit: "pcs"}});
    assert.ok(Order.fields.note.isDirty(order));
    assert.ok(Row.fields.note.isDirty(order.main!));
});

test("a save of a new entity sends everything, whatever fields it is of", async () => {
    const job = Job.create({title: "New", note: "Note", lines: [BillItem.create({text: "One"})]});
    const calls = serverAnswering({data: {id: 885, title: "New", note: "Note", lines: [{id: 886, text: "One"}]}});
    await job.save({only: [Job.fields.title]});
    assert.deepEqual(calls[0]!.body, {title: "New", note: "Note", lines: [{text: "One"}]});
    assert.ok(!job.isDirty);
});

test("a merged JSON field is saved key by key, and keeps what the server has in the other keys", async () => {
    const [color, size] = [Job.findField("extra.color")!, Job.findField("extra.size", "number")!];
    const job = Job.ingest({id: 890, extra: {color: "red", size: 1}, lines: []});
    color.set(job, "blue");
    size.set(job, 2);
    const calls = serverAnswering(
        {data: {id: 890, extra: {size: 1, shelf: "A", color: "blue"}}},
        {data: {id: 890, extra: {size: 2, shelf: "A", color: "blue"}}});
    await job.save({only: [color]});
    assert.deepEqual(calls[0]!.body, {id: 890, extra: {color: "blue"}});
    assert.ok(!color.isDirty(job));
    assert.ok(size.isDirty(job));
    // Somebody else saved the shelf: it is not ours to send back
    assert.deepEqual(job.extra, {size: 2, shelf: "A", color: "blue"});

    color.set(job, "green");
    color.revert(job);
    assert.equal(color.get(job), "blue");
    assert.ok(size.isDirty(job));

    await job.save();
    assert.deepEqual(calls[1]!.body, {id: 890, extra: {size: 2}});
    assert.ok(!job.isDirty);

    // A key is taken away by setting it to null, and a key that the server leaves out is as good as null
    color.set(job, null);
    const cleared = serverAnswering({data: {id: 890, extra: {size: 2, shelf: "A"}}});
    await job.save();
    assert.deepEqual(cleared[0]!.body, {id: 890, extra: {color: null}});
    assert.ok(!job.isDirty);
});

test("a hook says what it adds to a save and what it keeps out, and may not change other fields in silence", async () => {
    interface Account extends Entity {
        iban: string | null;
        name: string | null;
        checked: boolean | null;
    }

    interface Owner extends Entity {
        title: string | null;
        accounts: Account[];
    }

    const Account = new Model<Account>("HookedAccount", "hooked-accounts", {iban: "string", name: "string", checked: "boolean"});
    const Owner = new Model<Owner>("HookedOwner", "hooked-owners", {
        title: "string", accounts: {to: "HookedAccount", many: true, owned: true},
    });
    const {iban, name, checked} = Account.fields;
    let afterwards: "add" | "exclude" | "silent" = "silent";
    const sent: boolean[][] = [];
    Account.beforeSave = (account, saving) => {
        sent.push([iban, name].map(field => saving.has(field)));
        if (saving.has(iban)) {
            account.iban &&= account.iban.replaceAll(" ", "");
        }
        account.checked = true;
        if (afterwards === "add") {
            saving.add(checked);
        } else if (afterwards === "exclude") {
            saving.exclude(checked);
        }
    };
    const account = Account.ingest({id: 895, iban: "FI1", name: "Main"});
    account.iban = "FI 2";
    account.name = "Other";
    await assert.rejects(account.save({only: [name]}), /HookedAccount\.beforeSave changed checked, which the save is not of/);
    assert.deepEqual(sent.at(-1), [false, true]);

    account.checked = null;
    afterwards = "exclude";
    const calls = serverAnswering(
        {data: {id: 895, name: "Other"}},
        {data: {id: 895, iban: "FI2", checked: false}},
        {data: {id: 896, accounts: [{id: 895, name: "Third", checked: true}]}});
    await account.save({only: [name]});
    assert.deepEqual(calls[0]!.body, {id: 895, name: "Other"});
    assert.equal(account.iban, "FI 2");
    assert.ok(checked.isDirty(account));

    account.checked = null;
    afterwards = "add";
    await account.save({only: [iban]});
    assert.deepEqual(calls[1]!.body, {id: 895, iban: "FI2", checked: true});
    assert.ok(!account.isDirty);

    // The hook of a child runs when it is saved with its owner, and a save of everything needs nothing said
    const owner = Owner.ingest({id: 896, title: "Owner", accounts: [895]});
    account.name = "Third";
    afterwards = "silent";
    await owner.save();
    assert.deepEqual(calls[2]!.body, {id: 896, accounts: {added: [], changed: [{id: 895, name: "Third", checked: true}], removed: []}});
    assert.deepEqual(sent.at(-1), [false, true]);
});

test("a field drops what is not saved of it and leaves the other fields as they are", () => {
    const job = Job.ingest({id: 898, title: "Old", note: "Old", lines: [{id: 899, text: "One"}]});
    job.title = "New";
    job.note = "New";
    job.lines[0]!.text = "Changed";
    job.chooseFile(Job.fields.title, new File(["x"], "title.txt"));
    Job.fields.title.revert(job);
    assert.equal(job.title, "Old");
    assert.equal(job.chosenFile(Job.fields.title), undefined);
    assert.equal(job.note, "New");
    Job.fields.lines.revert(job);
    assert.equal(job.lines[0]!.text, "One");
    assert.ok(Job.fields.note.isDirty(job));
    // JSON that is worked out may hold the entity itself: it is not compared, and it reads nothing that is unsaved
    assert.ok(!Job.derive("itself", "json", itself => ({itself})).isDirty(job));
});

test("an effect that fails on the saved values does not make the save fail", async (context) => {
    const logged = context.mock.method(console, "error", () => undefined);
    const contact = Contact.ingest({id: 818, name: "Bo"});
    const failing = effect(() => {
        if (contact.name === "Broken") {
            throw new Error("effect failed");
        }
    });
    serverAnswering({data: {id: 818, name: "Broken"}});
    await contact.save({more: {name: "Broken"}});
    assert.equal(contact.name, "Broken");
    assert.equal(logged.mock.callCount(), 1);
    failing.dispose();
});

test("a day is the same day whatever the time zone, in and out", async () => {
    const bill = Bill.ingest({id: 820, date: "2026-03-01", items: []});
    assert.deepEqual([bill.date!.getFullYear(), bill.date!.getMonth(), bill.date!.getDate()], [2026, 2, 1]);
    const calls = serverAnswering({data: {id: 820, date: "2026-03-31"}});
    bill.date = new Date(2026, 2, 31);
    await bill.save();
    assert.deepEqual(calls[0]!.body, {id: 820, date: "2026-03-31"});
});

test("an answer with the values that were known runs nothing again, and a change runs the readers of that field", () => {
    const contact = Contact.ingest({id: 830, name: "Eva"});
    const bill = Bill.ingest({id: 831, number: 1, date: "2026-03-01", contact: 830, items: []});
    const runs = {number: 0, date: 0};
    const readers = [effect(() => bill.number && runs.number++), effect(() => bill.date && runs.date++)];
    Bill.ingest({id: 831, number: 1, date: "2026-03-01", contact: 830, items: []});
    assert.deepEqual(runs, {number: 1, date: 1});
    Bill.ingest({id: 831, number: 2});
    assert.deepEqual(runs, {number: 2, date: 1});
    bill.number = 2;
    assert.deepEqual(runs, {number: 2, date: 1});
    assert.equal(bill.contact, contact);
    readers.forEach(reader => reader.dispose());
});

test("a reference that could not be loaded is asked for again, and one that the server does not have is not", async () => {
    const bill = Bill.ingest({id: 840, contact: 841, items: []});
    globalThis.fetch = () => Promise.reject(new Error("offline"));
    await assert.rejects(bill.contact!.loadIfNeeded());
    const calls = serverAnswering(missing);
    const error = console.error;
    console.error = () => undefined;
    const readAgain = () => computed(() => bill.contact!.loaded).value;
    try {
        assert.equal(readAgain(), undefined);
        await tick();
        assert.equal(calls.length, 1);
        assert.equal(readAgain(), undefined);
        await tick();
        assert.equal(calls.length, 1);
    } finally {
        console.error = error;
    }
});

test("a reference that is not loaded is read where it is read again, and anywhere else that is an error", async () => {
    const bill = Bill.ingest({id: 845, contact: 846, items: []});
    const calls = serverAnswering({data: {id: 846, name: "Ada"}});
    const contact = bill.contact!;
    assert.equal(contact.isLoaded, false);
    assert.equal(calls.length, 0);
    assert.throws(() => contact.loaded, /Contact 846 is not loaded.*loadIfNeeded/);
    const names: (string | undefined)[] = [];
    const reading = effect(() => void names.push(contact.loaded?.name ?? undefined));
    await tick();
    await tick();
    reading.dispose();
    assert.deepEqual(names, [undefined, "Ada"]);
    assert.equal(contact.isLoaded, true);
    assert.equal(contact.loaded, contact);
});

test("code that runs once reads through references after they are fetched, and goes on without one that is not there", async () => {
    const bill = Bill.ingest({id: 847, contact: 848, items: []});
    const gone = Bill.ingest({id: 849, contact: 850, items: []});
    const calls = serverAnswering({data: {id: 848, name: "Bo"}}, missing);
    assert.equal(await loadAndRead(() => bill.contact?.loaded?.name), "Bo");
    assert.equal(await loadAndRead(() => bill.contact?.loaded?.name), "Bo");
    assert.equal(calls.length, 1);
    assert.equal(await loadAndRead(() => gone.contact?.loaded?.name ?? "nobody"), "nobody");
    assert.equal(calls.length, 2);
});

test("what an entity owns is saved through it, and takes nothing else of the owner along", async () => {
    const job = Job.ingest({
        id: 890, title: "Old", main: {id: 893, text: "Main"}, lines: [{id: 891, text: "One", price: 1}, {id: 892, text: "Two"}],
    });
    const [first, second] = job.lines as [BillItem, BillItem];
    job.title = "New";
    first.text = "First";
    first.price = 2;
    second.text = "Second";
    const calls = serverAnswering({data: {id: 890, lines: [{id: 891, text: "First", price: 1}, 892]}});
    assert.equal(await first.save({only: [BillItem.fields.text], throughOwner: job}), first);
    assert.deepEqual(calls[0], {...calls[0], method: "PATCH", body: {id: 890, lines: {added: [], changed: [{id: 891, text: "First"}], removed: []}}});
    assert.match(calls[0]!.url, /jobs\/890$/);
    assert.equal(first.price, 2);
    assert.ok(BillItem.fields.price.isDirty(first));
    assert.ok(!BillItem.fields.text.isDirty(first));
    assert.ok(Job.fields.title.isDirty(job));
    assert.equal(second.text, "Second");
    await assert.rejects(Contact.ingest({id: 894, name: "Elsewhere"}).save({throughOwner: job}), /does not own it/);
});

test("a day is compared as its midnight in UTC, whatever the clock of the user is", () => {
    assert.deepEqual(sent(ge(Bill.fields.date, new Date(2026, 11, 30))), {f1: "date", o: ">=", v: "2026-12-30T00:00:00.000Z"});
});

test("the answer to a question that was asked before a save does not undo the save", async () => {
    const contact = Contact.ingest({id: 870, name: "Old"});
    const other = Contact.ingest({id: 871, name: "Other"});
    let answerList = (_: Response): void => undefined;
    globalThis.fetch = () => new Promise<Response>(resolve => answerList = resolve);
    const listed = Contact.list();
    await tick();
    serverAnswering({data: {id: 870, name: "New"}});
    contact.name = "New";
    await contact.save();
    answerList(new Response(JSON.stringify({
        data: [{id: 870, name: "Old"}, {id: 871, name: "Other 2"}], metadata: {totalCount: 2},
    })));
    assert.deepEqual((await listed).rows, [contact, other]);
    assert.equal(contact.name, "New");
    assert.equal(other.name, "Other 2");
    // A question that is asked after the save is believed
    serverAnswering({data: {id: 870, name: "Newer"}});
    await contact.reload();
    assert.equal(contact.name, "Newer");
});

test("the saved value of a field leaves out what is changed here and follows what is saved", async () => {
    const contact = Contact.ingest({id: 850, name: "Kim"});
    const {name} = Contact.fields;
    const seen: (string | null)[] = [];
    const reader = effect(() => {
        seen.push(name.savedValue(contact));
    });
    contact.name = "Kim L";
    assert.equal(name.savedValue(contact), "Kim");
    serverAnswering({data: {id: 850, name: "Kim L"}});
    await contact.save();
    assert.deepEqual(seen.at(-1), "Kim L");
    assert.equal(name.savedValue(Contact.create({name: "New"})), null);
    reader.dispose();
});

test("a saved value is asked for along a path and inside JSON, and what it refers to is the entity itself", () => {
    const job = Job.ingest({
        id: 860, title: "Old", extra: {color: "red"}, main: {id: 861, text: "Main", price: 1}, lines: [{id: 862, text: "One"}],
    });
    const [mainPrice, color] = [Job.fieldAt("main.price"), Job.findField("extra.color")!];
    job.main!.price = 5;
    color.set(job, "blue");
    assert.equal(mainPrice.savedValue(job), 1);
    assert.equal(color.savedValue(job), "red");
    assert.equal(Job.fields.main.savedValue(job), job.main);
    color.revert(job);
    assert.equal(color.get(job), "red");

    // What is worked out has no saved value, and is unsaved when what it is worked out from is
    const total = Job.derive("total", "number", worked => worked.lines.reduce((sum, line) => sum + (line.price ?? 0), 0));
    const shownTitle = Job.derive("shownTitle", "string", worked => worked.title?.toUpperCase());
    assert.ok(total.isWorkedOut);
    assert.throws(() => total.savedValue(job), /no saved value/);
    assert.ok(!total.isDirty(job));
    assert.ok(!shownTitle.isDirty(job));
    job.lines[0]!.price = 3;
    assert.ok(total.isDirty(job));
    assert.ok(!shownTitle.isDirty(job));
    assert.ok(readsUnsaved(() => job.lines[0]!.price));
    assert.ok(!readsUnsaved(() => job.title));
    job.revert();
    assert.ok(!total.isDirty(job));
});

test("a delete waits for the save that is on its way, and a deleted entity is not saved again", async () => {
    const contact = Contact.create({name: "New"});
    const calls = serverAnswering({data: {id: 951, name: "New"}}, {});
    await Promise.all([contact.save(), contact.delete()]);
    assert.deepEqual(calls.map(call => `${call.method} ${call.url}`), ["POST /api/contacts", "DELETE /api/contacts/951"]);
    contact.name = "Again";
    await assert.rejects(contact.save(), /Contact 951 has been deleted, so it cannot be saved/);
    await contact.delete();
    assert.equal(calls.length, 2);

    const other = Contact.ingest({id: 952, name: "Bo"});
    const laterCalls = serverAnswering({});
    const deleting = other.delete();
    other.name = "Late";
    await assert.rejects(other.save(), /has been deleted/);
    await deleting;
    assert.deepEqual(laterCalls.map(call => call.method), ["DELETE"]);

    await assert.rejects(Contact.create({name: "Unsaved"}).delete(), /is new, so the server has nothing to delete/);
});

test("a delete of an owned entity and a save of its owner wait for each other", async () => {
    const bill = Bill.ingest({id: 960, number: 1, items: [{id: 961, text: "One"}, {id: 962, text: "Two"}]});
    const [one, two] = bill.items;
    const answers: ((response: Response) => void)[] = [];
    const methods: string[] = [];
    globalThis.fetch = (_url, init) => {
        methods.push(init!.method!);
        return new Promise(resolve => answers.push(resolve));
    };
    const answer = async (data: Json) => {
        answers.shift()!(new Response(JSON.stringify({data})));
        await tick();
    };
    one!.text = "One, changed";
    const saving = one!.save({throughOwner: bill});
    const deleting = one!.delete();
    await tick();
    assert.deepEqual(methods, ["PATCH"]);
    await answer({id: 960, items: [{id: 961, text: "One, changed"}, 962]});
    assert.deepEqual(methods, ["PATCH", "DELETE"]);

    bill.number = 2;
    const savingBill = bill.save();
    const deletingOther = two!.delete();
    await tick();
    assert.deepEqual(methods, ["PATCH", "DELETE"]);
    await answer({});
    assert.deepEqual(methods, ["PATCH", "DELETE", "PATCH"]);
    await answer({id: 960, number: 2, items: [962]});
    assert.deepEqual(methods, ["PATCH", "DELETE", "PATCH", "DELETE"]);
    await answer({});
    await Promise.all([saving, deleting, savingBill, deletingOther]);
});

test("a file that is chosen while a save is on its way is left for the next save", async () => {
    interface Letterhead extends Entity {
        name: string | null;
        logo: string | null;
    }

    const Letterhead = new Model<Letterhead>("LateLetterhead", "late-letterheads", {name: "string", logo: "string"});
    const letterhead = Letterhead.ingest({id: 9, name: "Old", logo: null});
    const logo = Letterhead.fields.logo;
    const [first, second] = [new File(["a"], "a.png"), new File(["b"], "b.png")];
    const uploaded: FormDataEntryValue[] = [];
    const answers: (() => void)[] = [];
    globalThis.fetch = (_url, init) => {
        if (init!.body instanceof FormData) {
            uploaded.push(init!.body.get("file")!);
        }
        return new Promise(resolve => answers.push(() => resolve(new Response(JSON.stringify({data: {id: 9}})))));
    };
    const answer = async () => {
        answers.shift()!();
        await tick();
    };

    letterhead.name = "New";
    const savingName = letterhead.save();
    await tick();
    letterhead.chooseFile(logo, first);
    await answer();
    await savingName;
    assert.deepEqual(uploaded, []);
    assert.equal(letterhead.chosenFile(logo), first);

    const savingFile = letterhead.save();
    await tick();
    letterhead.chooseFile(logo, second);
    await answer();
    await answer();
    await savingFile;
    assert.deepEqual(uploaded, [first]);
    assert.equal(letterhead.chosenFile(logo), second);
    assert.ok(letterhead.isDirty);
});

test("reverting drops a chosen file", () => {
    interface Letterhead extends Entity {
        logo: string | null;
    }

    const Letterhead = new Model<Letterhead>("RevertedLetterhead", "reverted-letterheads", {logo: "string"});
    const letterhead = Letterhead.ingest({id: 8, logo: null});
    const logo = Letterhead.fields.logo;
    letterhead.chooseFile(logo, new File(["png"], "logo.png"));
    letterhead.revert();
    assert.equal(letterhead.chosenFile(logo), undefined);
    assert.ok(!letterhead.isDirty);
});

interface Currency extends Entity<string> {
    name: string | null;
    peg: Ref<Currency> | null;
}

interface Rate extends Entity {
    currency: Ref<Currency> | null;
    rate: number | null;
}

const Currency = new Model<Currency>("Currency", "currencies", {id: "string", name: "string", peg: {to: "Currency"}});
const Rate = new Model<Rate>("Rate", "rates", {currency: {to: "Currency"}, rate: "number"});

test("an entity whose id is a text is one object, also where something refers to it", () => {
    const euro = Currency.ingest({id: "EUR", name: "Euro"});
    assert.equal(Currency.ingest({id: "EUR", name: "The euro"}), euro);
    assert.equal(euro.name, "The euro");
    assert.equal(euro.isNew, false);
    const rate = Rate.ingest({id: 1, currency: "EUR", rate: 1});
    assert.equal(rate.currency, euro);
    const id: string = rate.currency!.id;
    assert.equal(id, "EUR");
    assert.equal(Currency.peek("EUR"), euro);
});

test("entities with texts as ids are fetched by them, together and one by one", async () => {
    let calls = serverAnswering({data: [{id: "SEK", name: "Krona"}, {id: "a/b", name: "Odd"}], metadata: {}});
    const rates = Rate.ingest({id: 2, currency: "SEK"});
    const other = Rate.ingest({id: 3, currency: "a/b"});
    await Promise.all([rates.currency!.loadIfNeeded(), other.currency!.loadIfNeeded()]);
    assert.deepEqual(JSON.parse(decodeURI(calls[0]!.headers["where"]!)), {f1: "id", o: "in", v: ["SEK", "a/b"]});
    assert.equal(rates.currency!.loaded?.name, "Krona");
    calls = serverAnswering({data: {id: "a/b", name: "Odder"}});
    await other.currency!.reload();
    assert.equal(calls[0]!.url, "/api/currencies/a%2Fb");
    assert.deepEqual(sent(eq(Rate.fields.currency, rates.currency!)), {f1: "currency.id", o: "=", v: "SEK"});
});

test("a new entity whose ids are texts gets the one that the server gives it", async () => {
    const calls = serverAnswering({data: {id: "NOK", name: "Krone"}}, {data: {id: "NOK", name: "Crown"}});
    const krone = Currency.create({name: "Krone"});
    assert.equal(krone.isNew, true);
    assert.equal(typeof krone.id, "string");
    await krone.save();
    assert.equal(krone.id, "NOK");
    assert.equal(krone.isNew, false);
    assert.equal(Currency.peek("NOK"), krone);
    krone.name = "Crown";
    await krone.save();
    assert.deepEqual(calls.map(call => `${call.method} ${call.url}`), ["POST /api/currencies", "PATCH /api/currencies/NOK"]);
});

test("an id of another kind than the model has is refused, and not made another entity each time", () => {
    assert.throws(() => Contact.ingest({id: "7", name: "Ada"}), /"7" as the id of a Contact, whose ids are declared as numbers/);
    assert.throws(() => Currency.ingest({id: 7, name: "Seven"}), /declared as texts/);
    // @ts-expect-error A model whose ids are texts has to say so
    void (() => new Model<Currency>("Undeclared", "undeclared", {name: "string", peg: {to: "Currency"}}));
    // @ts-expect-error A model whose ids are numbers has none that are texts
    void (() => new Model<Contact>("Wrong", "wrong", {id: "string", name: "string"}));
});

test("what refers to an entity runs again when it is loaded and when what it reads changes, and for nothing else", async () => {
    const calls = serverAnswering({data: {id: 9100, name: "Bo"}});
    const contact = Contact.ingest(9100);
    let runs = 0;
    let shown: string | null | undefined;
    const cell = effect(() => {
        runs++;
        shown = contact.isLoaded ? "loaded" : contact.loaded?.name;
    });
    await tick();
    assert.deepEqual([shown, runs, calls.length], ["loaded", 2, 1]);
    contact.name = "Bob";
    assert.equal(runs, 2);
    cell.dispose();
    const name = computed(() => contact.loaded?.name);
    const reader = effect(() => shown = name.value);
    contact.name = "Bill";
    assert.equal(shown, "Bill");
    reader.dispose();
});

test("a followed entity is gone once it is deleted here", async () => {
    serverAnswering({});
    const contact = Contact.ingest({id: 9101, name: "Bo"});
    const followed = Contact.follow(() => 9101, {effect: () => undefined});
    let shown: string | null | undefined;
    const reader = effect(() => shown = followed.value?.name);
    assert.equal(shown, "Bo");
    await contact.delete();
    assert.equal(shown, undefined);
    reader.dispose();
});
