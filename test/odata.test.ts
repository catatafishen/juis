import {beforeEach, test} from "node:test";
import assert from "node:assert/strict";
import {
    any, asc, connect, contains, countDistinct, desc, type Entity, eq, every, type Filter, ge, idIn, inMonth, isIn, isNull, type Json, lt, Model, ne,
    notNull, onDay, onLoadFailure, type Ref, some, sum,
} from "juis/data";
import {filterOf, odata, ODataError, type ODataOptions, type ODataRequest} from "juis/adapters/odata";

interface Customer extends Entity<string> {
    name: string | null;
}

interface Item extends Entity {
    text: string | null;
    price: number | null;
    product: Ref<Customer> | null;
}

interface Bill extends Entity {
    number: number | null;
    date: Date | null;
    sentAt: Date | null;
    paid: boolean;
    note: string | null;
    customer: Ref<Customer> | null;
    payers: Customer[];
    items: Item[];
    scan: string | null;
}

const Customer = new Model<Customer>("Customer", "Customers", {id: "string", name: "string"});
const Item = new Model<Item>("Item", "Items", {text: "string", price: "number", product: {to: "Customer"}});
const Bill = new Model<Bill>("Bill", "Bills", {
    number: "number", date: "date", sentAt: "timestamp", paid: "boolean", note: "string", customer: {to: "Customer"},
    payers: {to: "Customer", many: true}, items: {to: "Item", many: true, owned: true}, scan: "string",
});

interface Asked {
    line: string;
    init: ODataRequest;
    body?: Json;
}

let asked: Asked[] = [];
let answers: (Json | Response)[] = [];
const send = (url: string, init: ODataRequest): Promise<Response> => {
    asked.push({
        line: `${init.method} ${decodeURIComponent(url)}`, init, ...typeof init.body === "string" && {body: JSON.parse(init.body) as Json},
    });
    const answer = answers.shift();
    return Promise.resolve(answer instanceof Response ? answer : new Response(JSON.stringify(answer)));
};
const adapterOf = (options: Partial<ODataOptions> = {}) => odata({url: "/api/", version: "4.01", lists: "delta", send, ...options});
const adapter = adapterOf();
connect(adapter);
const EXPAND = "$expand=customer($select=id),payers($select=id),items($expand=product($select=id))";
const lines = () => asked.map(({line}) => line);
const refused = (status: number, body: Json = null) => new Response(JSON.stringify(body), {status});

beforeEach(() => {
    asked = [];
    answers = [];
    Object.assign(adapter, adapterOf());
});

test("conditions are written as OData has them", () => {
    const {number, date, sentAt, paid, note, customer, payers, items} = Bill.fields;
    const written = (filter: Filter, version: "4.0" | "4.01" = "4.01") => filterOf(filter.condition!, version);
    assert.equal(written(every(eq(paid, false), some(ge(number, 3), eq(note, "it's")))), "paid eq false and (number ge 3 or note eq 'it''s')");
    assert.equal(written(ge(date, new Date(2026, 11, 30))), "date ge 2026-12-30");
    assert.equal(written(lt(sentAt, new Date(0))), "sentAt lt 1970-01-01T00:00:00.000Z");
    assert.equal(written(eq(customer, Customer.ingest("a'b"))), "customer/id eq 'a''b'");
    assert.equal(written(contains(Bill.fieldAt("customer.name"), "Ad")), "contains(tolower(customer/name),'ad')");
    assert.equal(written(contains(number, 12)), "contains(cast(number,Edm.String),'12')");
    assert.equal(written(inMonth(date, 3)), "month(date) eq 3");
    assert.equal(written(onDay(date, 4)), "day(date) eq 4");
    // OData would have the bills without a note among those with another one
    assert.equal(written(ne(note, "x")), "(note ne 'x' and note ne null)");
    assert.equal(written(isNull(customer)), "customer/id eq null");
    assert.equal(written(notNull(note)), "note ne null");
    assert.equal(written(lt(number, Bill.fields.id)), "(number lt id and number ne null and id ne null)");
    assert.equal(written(idIn([1, 2])), "id in (1,2)");
    assert.equal(written(idIn([1, 2]), "4.0"), "(id eq 1 or id eq 2)");
    assert.equal(written(isIn(note, ["a", null])), "(note in ('a') or note eq null)");
    // Of what there are many of, one of them fits
    assert.equal(written(eq(Bill.fieldAt("items.price"), 8)), "items/any(x0:x0/price eq 8)");
    assert.equal(written(isIn(Bill.fieldAt("items.product"), ["p"])), "items/any(x0:x0/product/id in ('p'))");
    assert.equal(written(eq(payers, Customer.ingest("p"))), "payers/any(x0:x0/id eq 'p')");
    // One of them fits all of it, and not two of them together
    const {text, price, product} = Item.fields;
    assert.equal(written(every(any(items, every(eq(text, "a"), some(ge(price, 3), isNull(product)))), eq(paid, true))),
        "items/any(x0:x0/text eq 'a' and (x0/price ge 3 or x0/product/id eq null)) and paid eq true");
    assert.equal(written(any(items, eq(Item.fieldAt("product.name"), "b"))), "items/any(x0:x0/product/name eq 'b')");
    assert.throws(() => written(eq(Bill.findField("items.0.price", "number")!, 8)), /no way to ask for items\.0\.price/);
    assert.equal(written(isNull(items)), "not items/any()");
    assert.equal(written(notNull(items)), "items/any()");
});

test("whether there are any is asked through a reference too, and not of one that is picked out of many", () => {
    interface Firm extends Entity {
        bills: Bill[];
    }

    interface Order extends Entity {
        firm: Ref<Firm> | null;
    }

    new Model<Firm>("Firm", "Firms", {bills: {to: "Bill", many: true}});
    const Order = new Model<Order>("Order", "Orders", {firm: {to: "Firm"}});
    assert.equal(filterOf(any(Order.fieldAt("firm.bills"), eq(Bill.fields.paid, true)).condition!, "4.01"), "firm/bills/any(x0:x0/paid eq true)");
    const tags = {name: "items.0.tags", kind: "relation", manyAt: ["items.0.tags"], pickedAt: ["items.0"]} as const;
    assert.throws(() => filterOf({kind: "compare", field: tags, operator: "=", value: null}, "4.01"), /no way to ask for items\.0\.tags, which is about one of many/);
});

test("a list asks for what it refers to, and takes in the ids, what is owned, and nothing of what OData tells", async () => {
    answers = [{
        "@context": "x", "@count": 41, "value": [{
            "@etag": "1", "id": 1, "number": 5, "customer": {"id": "ada", "@id": "Customers('ada')"}, "payers": [{id: "bo"}],
            "items": [{id: 9, text: "Work", price: 2, product: null}],
        }],
    }];
    const page = await Bill.list({
        filter: eq(Bill.fields.paid, true), orderBy: [desc(Bill.fieldAt("customer.name")), asc(Bill.fields.id)], maxRows: 1, firstRow: 3,
        search: {text: "Ad", fields: [Bill.fields.note, Bill.fields.scan], orderBy: [Bill.fields.note]}, query: {year: 7}, path: "Bills/Due",
    });
    assert.deepEqual(lines(), ["GET /api/Bills/Due?year=7&$filter=paid eq true and (contains(tolower(note),'ad') or contains(tolower(scan),'ad'))"
        + `&$orderby=startswith(tolower(note),'ad') desc,customer/name desc,id&$skip=3&$top=1&$count=true&${EXPAND}`]);
    assert.equal(asked[0]!.init.headers["OData-MaxVersion"], "4.01");
    assert.equal(page.total, 41);
    const [bill] = page.rows;
    assert.equal(bill!.customer!.id, "ada");
    assert.equal(bill!.customer!.isLoaded, false);
    assert.equal(bill!.payers[0]!.id, "bo");
    assert.equal(bill!.items[0]!.text, "Work");
});

test("a server that gives fewer rows than were asked for is asked for the next ones, and no other server is", async () => {
    answers = [{"@odata.count": 5, "value": [{id: "a"}, {id: "b"}], "@odata.nextLink": "Customers?$skiptoken=2"}, {value: [{id: "c"}, {id: "d"}]}];
    const page = await Customer.list({maxRows: 3});
    assert.deepEqual(page.rows.map(one => one.id), ["a", "b", "c"]);
    assert.equal(lines()[1], "GET http://localhost/api/Customers?$skiptoken=2");
    asked = [];
    answers = [{"@count": 5, "value": [{id: "a"}], "@nextLink": "Customers?$skip=1"}];
    assert.equal((await Customer.list()).rows.length, 1);
    answers = [{"@count": 5, "value": [], "@nextLink": "https://elsewhere.example/Customers"}];
    await assert.rejects(Customer.list({maxRows: 3}), /which is another server/);
    answers = [{"@count": 5, "value": [], "@nextLink": "?$top=3&$count=true"}];
    await assert.rejects(Customer.list({maxRows: 3}), /the same place/);
    assert.equal(asked.length, 3);
});

test("sums and numbers of different values are asked for at once, over the same rows", async () => {
    answers = [{"@count": 2, "value": []}, {value: [{a0: null, a1: 3}]}];
    const aggregates = [sum(Bill.fields.number), countDistinct(Bill.fieldAt("customer.id"))];
    const page = await Bill.list({filter: eq(Bill.fields.paid, true), aggregates});
    assert.equal(lines()[1], "GET /api/Bills?$apply=filter(paid eq true)/aggregate(number with sum as a0,customer/id with countdistinct as a1)");
    assert.deepEqual(aggregates.map(one => page.aggregates.get(one)), [0, 3]);
});

test("one entity is got at its key, many by a filter in parts, and what is not there is left out", async () => {
    const info = Customer.$info;
    answers = [{id: "a/b'c"}, refused(404), {value: [{id: "x"}]}];
    assert.deepEqual(await adapter.get(info, ["a/b'c"]), [{id: "a/b'c"}]);
    assert.deepEqual(await adapter.get(info, ["gone"]), []);
    assert.deepEqual(await adapter.get(info, ["x", "y"]), [{id: "x"}]);
    assert.deepEqual(lines(), ["GET /api/Customers('a/b''c')", "GET /api/Customers('gone')", "GET /api/Customers?$filter=id in ('x','y')"]);
    answers = [{id: "a/b"}];
    let url = "";
    await adapterOf({keys: "segments", send: (address, init) => send(url = address, init)}).get(info, ["a/b"]);
    assert.equal(url, "/api/Customers/a%2Fb");
    asked = [];
    answers = [{value: []}, {value: []}, {value: []}];
    await adapter.get(Item.$info, Array.from({length: 201}, (_, id) => id));
    assert.equal(asked.length, 3);
    answers = [refused(500, {error: {code: "db", message: "Down"}})];
    await assert.rejects(adapter.get(info, ["x"]), (error: Error) =>
        error instanceof ODataError && error.status === 500 && error.code === "db" && error.message === "Down");
});

test("an entity is created and changed with what it owns, and refers to others by their address", async () => {
    const bill = Bill.create({number: 1, customer: Customer.ingest("ada"), items: [Item.create({text: "One", product: Customer.ingest("p")})]});
    answers = [{id: 70, number: 1, customer: {id: "ada"}, items: [{id: 71, text: "One", product: {id: "p"}}, {id: 72, text: "Two"}]}];
    await bill.save();
    bill.items[0]!.text = "First";
    bill.customer = null;
    bill.payers = [Customer.ingest("bo")];
    answers = [{id: 70}];
    await bill.save();
    assert.deepEqual(lines(), [`POST /api/Bills?${EXPAND}`, `PATCH /api/Bills(70)?${EXPAND}`]);
    assert.deepEqual(asked[0]!.body, {
        number: 1, customer: {"@id": "Customers('ada')"}, items: [{text: "One", product: {"@id": "Customers('p')"}}],
    });
    assert.deepEqual(asked[1]!.body, {
        "customer": null, "payers@delta": [{"@id": "Customers('bo')"}], "items@delta": [{id: 71, text: "First"}],
    });
    assert.equal(asked[1]!.init.headers.Prefer, "return=representation");
});

test("a list is changed as the service takes it, which has to be said", async () => {
    const [ada, bo, cy] = ["ada", "bo", "cy"].map(id => Customer.ingest({id, name: id})) as [Customer, Customer, Customer];
    const row = {id: 60, number: 1, payers: [{id: "ada"}, {id: "bo"}], items: [{id: 61, text: "One"}, {id: 62, text: "Two"}, {id: 63, text: "Three"}]};
    const change = (bill: Bill) => {
        const [one, two] = bill.items as [Item, Item];
        one.product = bo;
        bill.items = [Item.create({text: "New", product: ada}), one, two];
        bill.payers = [bo, cy];
    };
    const product = {"@id": "Customers('bo')"};
    const bill = Bill.ingest(row);
    change(bill);
    answers = [{...row, items: [{id: 64, text: "New"}, {id: 61, text: "One", product: {id: "bo"}}, {id: 62, text: "Two"}]}];
    await bill.save();
    assert.deepEqual(asked[0]!.body, {
        "items@delta": [
            {"@removed": {reason: "deleted"}, "id": 63}, {text: "New", product: {"@id": "Customers('ada')"}}, {id: 61, product},
        ],
        "payers@delta": [{"@removed": {reason: "changed"}, "@id": "Customers('ada')"}, {"@id": "Customers('cy')"}],
    });
    bill.items = [...bill.items].reverse();
    await assert.rejects(bill.save(), /cannot say that what is in Bill\.items was moved\. Declare a field of Item/);
    assert.equal(asked.length, 1);

    Object.assign(adapter, adapterOf({lists: "whole"}));
    const other = Bill.ingest({
        ...row, id: 50, date: null, sentAt: null, paid: false, note: null, customer: null, scan: null,
        items: [[51, "One"], [52, "Two"], [53, "Three"]].map(([id, text]) => ({id: id!, text: text!, price: null, product: null})),
    });
    change(other);
    answers = [{id: 50}];
    await other.save();
    assert.deepEqual(asked[1]!.body, {
        items: [{text: "New", product: {"@id": "Customers('ada')"}}, {id: 51, product}, {id: 52}],
        payers: [product, {"@id": "Customers('cy')"}],
    });

    Object.assign(adapter, odata({url: "/api/", version: "4.01", send}));
    other.payers = [];
    await assert.rejects(other.save(), /Bill\.payers was changed, and the adapter has not been told .*payers@delta, or "whole"/);
    assert.equal(asked.length, 2);
});

test("4.0 binds references in its own way, is read again after a write, and says what it cannot do", async () => {
    Object.assign(adapter, adapterOf({version: "4.0"}));
    const bill = Bill.create({number: 2, customer: Customer.ingest("ada"), items: [Item.create({text: "One"})]});
    answers = [{id: 80, number: 2}, {id: 80, number: 2, customer: {id: "ada"}, items: [{id: 81, text: "One"}]}];
    await bill.save();
    assert.deepEqual(asked[0]!.body, {"number": 2, "customer@odata.bind": "Customers('ada')", "items": [{text: "One"}]});
    assert.deepEqual(lines(), ["POST /api/Bills", `GET /api/Bills(80)?${EXPAND}`]);
    assert.equal(bill.items[0]!.id, 81);
    bill.items[0]!.text = "First";
    await assert.rejects(bill.save(), /OData 4\.0 cannot change Bill\.items together with the entity/);
    assert.equal(asked.length, 2);
});

test("a write that is answered with nothing is read, deleting what is gone is done, and a file is put", async () => {
    const customer = Customer.create({name: "Ada"});
    answers = [new Response(null, {status: 204, headers: {Location: "/api/Customers('ada')"}}), {id: "ada", name: "Ada"}];
    await customer.save();
    assert.equal(customer.id, "ada");
    customer.name = "Ida";
    answers = [new Response(null, {status: 204}), {id: "ada", name: "IDA"}];
    await customer.save();
    assert.equal(customer.name, "IDA");
    answers = [refused(404)];
    await customer.delete();
    asked = [];
    const bill = Bill.ingest({id: 90});
    const file = new File(["png"], "a.png", {type: "image/png"});
    bill.chooseFile(Bill.fields.scan, file);
    answers = [{id: 90}, new Response(null, {status: 204}), {id: 90, scan: "/files/a.png"}];
    await bill.save();
    assert.equal(lines()[1], "PUT /api/Bills(90)/scan");
    assert.equal(asked[1]!.init.headers["Content-Type"], "image/png");
    assert.equal(asked[1]!.init.body, file);
    assert.equal(bill.scan, "/files/a.png");
});

test("a server that gives ids in place is not asked for more, and an option that nothing reads is refused", async () => {
    const plain = adapterOf({references: "in place", headers: () => ({Authorization: "Bearer x", Other: undefined})});
    answers = [{id: 1, customer: "ada", payers: ["bo"]}];
    assert.deepEqual(await plain.get(Bill.$info, [1]), [{id: 1, customer: "ada", payers: ["bo"]}]);
    assert.deepEqual(lines(), ["GET /api/Bills(1)"]);
    assert.equal(asked[0]!.init.headers.Authorization, "Bearer x");
    assert.ok(!("Other" in asked[0]!.init.headers));
    await assert.rejects(Bill.list({headers: {x: 1}} as object), /does nothing with headers/);
    answers = [[{id: 1}]];
    await assert.rejects(Bill.list(), /answered without a list in "value"/);
    answers = [{value: []}];
    await assert.rejects(Bill.list(), /came without a count/);
});

test("an action is one that is bound to the entity", async () => {
    const send = Bill.action<{ to: string }>("Shop.send");
    const nullify = Bill.action<Bill>("nullify", {gives: Bill});
    answers = [{"@context": "x", "id": 7, "note": "sent"}, {"id": 8, "note": "credit"}, {"id": 7, "note": "nullified"}, new Response(null, {status: 204}), {"id": 7, "note": "again"}];
    const bill = Bill.ingest({id: 7, note: ""});
    await send(bill, {to: "jane"});
    assert.equal(bill.note, "sent");
    assert.equal(lines()[0], `POST /api/Bills(7)/Shop.send?${EXPAND}`);
    assert.deepEqual(asked[0]!.body, {to: "jane"});
    assert.equal((await nullify(bill)).id, 8);
    assert.equal(bill.note, "nullified");
    await send(bill, {to: "joe"});
    assert.equal(bill.note, "again");
    Object.assign(adapter, adapterOf({version: "4.0"}));
    asked = [];
    answers = [{"id": 7}, {"id": 7, "note": "read"}];
    await send(bill, {to: "jim"});
    assert.deepEqual(lines(), ["POST /api/Bills(7)/Shop.send", `GET /api/Bills(7)?${EXPAND}`]);
    assert.equal(bill.note, "read");
});

test("what was made is not made again when it cannot be read afterwards, or when its address is one of the inside", async () => {
    const failures: string[] = [];
    onLoadFailure((_error, what) => failures.push(what));
    const [own, other] = [{...adapter}, adapterOf({version: "4.0"})];
    Object.assign(adapter, other);
    try {
        const ada = Customer.ingest({id: "ada", name: "Ada"});
        const item = Item.create({text: "One"});
        const bill = Bill.create({number: 2, customer: ada, items: [item]});
        answers = [{id: 95, number: 2}, refused(503)];
        await bill.save();
        assert.deepEqual([bill.isNew, bill.id, failures], [false, 95, ["Bill 95"]]);
        // It has what was sent, and what the answer does not tell the id of is as unsaved as before
        assert.equal(bill.customer, ada);
        assert.deepEqual([bill.items[0], item.isNew, item.text], [item, true, "One"]);
    } finally {
        Object.assign(adapter, own);
    }
    asked = [];
    const customer = Customer.create({name: "Åsa"});
    answers = [new Response(null, {status: 204, headers: {Location: "http://backend:8080/api/Customers('%C3%A5sa''s')"}}), refused(503)];
    await customer.save();
    assert.deepEqual([customer.id, customer.name, customer.isDirty], ["åsa's", "Åsa", false]);
    assert.deepEqual(lines(), ["POST /api/Customers", "GET /api/Customers('åsa''s')"]);
});
