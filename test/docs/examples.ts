/**
 * The examples of the README and of the skill for coding agents, so that the type check reads them. It is not run.
 * An example that is changed there is changed here.
 */
import {Action, computed, eventType, onMisuse, once, signal} from "../../src/core.ts";
import {
    Component, each, h, isAt, keyed, lazyRoute, link, route, type RouteContext, type RoutedView, router, startRouting,
} from "../../src/ui.ts";
import {
    any, type Adapter, asc, connect, type Entity, eq, every, ge, gt, type JsonObject, type ListChanges, loadAndRead, Model, onLoadFailure, Query, readOnly, type ReadOnlyEntity, ReadOnlyModel, type Ref,
    type Row, setOnCreate,
} from "../../src/data.ts";
import {odata} from "../../src/adapters/odata.ts";
import {cellOf, labelOf, present} from "../../src/present.ts";
import {language, lexicon} from "../../src/i18n.ts";

const count = signal(0);
const doubled = computed(() => count.value * 2);

const counter = h("div",
    h("button", {type: "button", onclick: () => count.update(value => value + 1)}, "Add one"),
    h("p", () => `${count.value} doubled is ${doubled.value}`));

Component.mount(counter, document.body);

export interface Contact extends Entity {
    name: string | null;
}

interface Bill extends Entity {
    number: number | null;
    date: Date | null;
    paid: boolean;
    contact: Ref<Contact> | null;
}

export const Contact = new Model<Contact>("Contact", "contacts", {name: "string"});
const Bill = new Model<Bill>("Bill", "bills", {
    number: "number",
    date: "date",
    paid: "boolean",
    contact: {to: "Contact"},
});

/** Worked out by the server for each customer, and only read. Its id is that of the customer. */
interface CustomerSummary extends ReadOnlyEntity {
    readonly customer: Ref<Contact>;
    readonly unpaid: number;
    readonly rate: Ref<ExchangeRate> | null;
}

/** The id is the code of the currency. */
interface ExchangeRate extends ReadOnlyEntity<string> {
    readonly rate: number;
    readonly history: readonly { day: string; rate: number }[];
}

export const CustomerSummary = new ReadOnlyModel<CustomerSummary>("CustomerSummary", "reports/customers", {
    customer: {to: "Contact"},
    unpaid: "number",
    rate: {to: "ExchangeRate"},
}, {basedOn: [Bill, Contact]});
const ExchangeRate = new ReadOnlyModel<ExchangeRate>("ExchangeRate", "exchange-rates", {
    id: "string",
    rate: "number",
    history: "json",
}, {basedOn: []});

export const rateList = h("ul");
export const rates = new Query(ExchangeRate, () => ({}), rateList);
Model.changed(["Bill", "ExchangeRate"]);
Model.changed("everything");

export const summaries = new Query(CustomerSummary, () => ({}), rateList);
Bill.affectsListsOf = [Bill];
export const unpaid = new Query(Bill, () => ({filter: eq(Bill.fields.paid, false)}), rateList);
export const settle = (bill: Bill) => bill.saveChange(it => it.paid = true);

export function customerPage(customerId: () => number): Component {
    const page = h("section");
    const summary = CustomerSummary.follow(() => customerId(), page);
    page.add(h("p", () => summary.value ? `${summary.value.unpaid} unpaid` : "…"));
    return page;
}

const send = async <Answer>(method: string, address: string, body?: JsonObject): Promise<Answer> => {
    const response = await fetch(`/api/${address}`, {method, ...body && {body: JSON.stringify(body)}});
    if (!response.ok) {
        throw new Error(await response.text());
    }
    return await response.json() as Answer;
};

const adapter: Adapter = {
    absentFields: "unsent",
    async list(model, {filter, orderBy, search, firstRow = 0, maxRows = 100, aggregates}) {
        if (filter || search || orderBy.length > 0 || aggregates.length > 0) {
            throw new Error(`The server cannot narrow or sort a list of ${model.name} yet`);
        }
        const rows = await send<Row[]>("GET", model.path);
        return {rows: rows.slice(firstRow, firstRow + maxRows), total: rows.length};
    },
    async get(model, ids) {
        return send<Row[]>("GET", `${model.path}?ids=${ids.map(encodeURIComponent).join()}`);
    },
};
connect(adapter);
connect({
    ...adapter,
    async change(model, id, changes, _extras, whole) {
        const all = await whole();
        const lists = model.fields.filter(({name, reference}) => reference?.many && name in changes);
        const body = {...changes, ...Object.fromEntries(lists.map(({name}) => [name, all[name]!]))};
        return send<Row>("PATCH", `${model.path}/${id}`, body);
    },
});
export const listChanges: ListChanges = {
    added: [{name: "Juice", price: 4}],
    changed: [{id: 2, price: 9}],
    removed: [1],
    order: [{added: 0}, 2],
};
connect(odata({url: "/api", version: "4.01", headers: () => ({Authorization: `Bearer ${count.value}`})}));
connect({...odata({url: "/api", version: "4.0"}), upload: undefined});

const t = lexicon({
    en: {save: "Save", bills: {title: "Unpaid bills", count: "${count|numberFormat} bills"}},
    sv: {save: "Spara", bills: {title: "Obetalda fakturor", count: "${count|numberFormat} fakturor"}},
});
language.value = "sv-FI";
export const heading = h("h1", () => t("bills.title"));

function unpaidBills(since: Date): Component {
    const list = h("ul");
    const query = new Query(Bill, () => ({
        filter: every(eq(Bill.fields.paid, false), ge(Bill.fields.date, since)),
        orderBy: [asc(Bill.fields.date)],
        maxRows: 50,
    }), list);
    list.add(each(() => query.rows.value, bill =>
        h("li", () => `${bill.number}: ${bill.contact?.loaded?.name ?? "…"}`)));
    list.add(h("p", () => t("bills.count", {count: query.total.value})));
    list.add(h("button", {type: "button", hidden: () => !query.hasMore.value, onclick: () => query.loadMore()}, "Show more"));
    return list;
}

export async function billed(contact: Contact): Promise<void> {
    const bill = Bill.create({contact, date: new Date()});
    await bill.save();
    bill.number = 12;
    bill.paid = true;
    await bill.save({only: [Bill.fields.number]});
    bill.revert();
    await bill.delete();
}

export async function customerOf(bill: Bill): Promise<string> {
    const contact = await bill.contact?.loadIfNeeded();
    return contact?.name ?? "";
}

export const customerName = (bill: Bill) => loadAndRead(() => bill.contact?.loaded?.name ?? "");

const pay = new Action(async (bill: Bill) => {
    bill.paid = true;
    await bill.save({only: [Bill.fields.paid]});
});
const payButton = (bill: Bill) =>
    h("button", {type: "button", disabled: () => pay.busy.value, onclick: () => pay.run(bill)}, "Mark as paid");

present(Contact, {texts: {en: {name: {label: "Name"}}}});
present(Bill, {
    texts: {
        en: {number: {label: "Number"}, date: {label: "Date"}, paid: {label: "Paid"}, contact: {label: "Customer"}},
    },
    title: bill => `Bill ${bill.number}`,
    editable: bill => !bill.paid,
});

export const row = (bill: Bill) => h("tr", ...Bill.fieldsAt("number", "date", "contact").map(field =>
    h("td", {title: () => labelOf(field)}, () => cellOf(field, bill))));

const billOpened = eventType<Bill>("billOpened");

function billView(bill: Bill): Component {
    const numberNow = once(() => bill.number);
    const view = h("section", {class: {"is-paid": () => bill.paid}},
        h("h1", () => `Bill ${bill.number}, opened as ${numberNow}`),
        h("p", () => bill.contact?.loaded?.name ?? ""),
        keyed(() => bill.paid, paid => paid ? h("p", "Paid") : payButton(bill)));
    view.emit(billOpened, bill);
    view.onLeave(() => console.log("left"));
    view.onDestroy(() => console.log("ended"));
    return view;
}

function billPage({params}: RouteContext<"/bills/:id">): RoutedView {
    const page = h("section");
    const bill = Bill.follow(() => Number(params.id), page);
    page.add(keyed(() => bill.value, loaded => loaded ? billView(loaded)
        : h("p", () => bill.loading.value ? "Loading…" : "There is no such bill.")));
    return {
        title: () => bill.value ? `Bill ${bill.value.number}` : bill.loading.value ? undefined : "No such bill",
        content: page,
    };
}

/** What a page does besides what it shows, and undoes when it is left. */
export function billThatIsFollowed(page: Component, camera: { stop(): void }, chart: Component, resized: ResizeObserver): void {
    const query = new Query(Bill, () => ({maxRows: 50}), page, {reloadOnReturn: true});
    const followed = Bill.follow(() => 7, page, {reloadOnReturn: true});
    page.effect(() => {
        document.body.classList.toggle("is-paid", followed.value?.paid);
        return () => document.body.classList.remove("is-paid");
    });
    page.onShow(() => {
        const timer = setInterval(() => query.reload(), 1000);
        return () => clearInterval(timer);
    });
    page.onLeave(() => camera.stop());
    chart.onDestroy(() => resized.disconnect());
}

export function contacts(): Component {
    const search = signal("");
    const list = h("ul");
    const query = new Query(Contact, () => ({
        search: {text: search.value, fields: [Contact.fields.name]},
        orderBy: [asc(Contact.fields.name)],
    }), list);
    list.add(each(() => query.rows.value, contact => h("li", () => contact.name)));
    return list;
}

export function contactForm(contact: Contact): Component {
    const fields = Contact.fieldsAt("name");
    const save = new Action(() => contact.save({only: fields}));
    return h("div",
        h("input", {
            value: () => contact.name ?? "",
            oninput: event => contact.name = event.currentTarget.value || null,
        }),
        h("button", {type: "button", disabled: () => save.busy.value, onclick: () => save.run()}, () => t("save")),
        h("p.help.is-danger", () => save.problem.value));
}

export function billItem(bill: Bill): Component {
    const markPaid = new Action(() => bill.saveChange(it => it.paid = true));
    return h("li",
        () => `${bill.number}: ${bill.contact?.loaded?.name ?? "…"} `,
        h("button", {type: "button", hidden: () => bill.paid, onclick: () => markPaid.run()}, "Mark as paid"),
        h("p", {role: "alert"}, () => markPaid.problem.value));
}

startRouting();
const pages = router([
    route("/", () => ({title: null, content: h("h1", "Home")})),
    route("/bills", () => ({title: "Bills", content: unpaidBills(new Date(2026, 0, 1))})),
    route("/bills/:id", billPage),
    lazyRoute("/customers/:id/*", () => import("./customer.ts")),
], {
    name: "Billing",
    notFound: path => ({title: "Not found", content: h("p", `Nothing at ${path}`)}),
    loading: () => h("p", "Loading…"),
    error: () => ({title: "Not loaded", content: h("p", "The page could not be loaded")}),
});
const app = h("main",
    h("nav",
        link("/", {"aria-current": () => isAt("/") ? "page" : null}, "Home"),
        link("/bills", {"aria-current": () => isAt("/bills/*") ? "page" : null}, "Bills"),
        h("span", () => pages.paramsOf("/customers/:id/*")?.id ?? "")),
    pages);
Component.mount(app, document.body);
app.on(billOpened, bill => console.log(bill));

onMisuse(problem => console.error(problem));

declare function showNotice(text: string, error: unknown): void;

onLoadFailure((error, what) => showNotice(`Could not load ${what}`, error));

/** A job in a print queue. Who prints it and when is for the server to say. */
export interface PrintJob extends Entity {
    readonly document: string;
    copies: number;
    readonly position: number;
    readonly startedAt: Date | null;
}

export const PrintJob = new Model<PrintJob>("PrintJob", "print-jobs", {
    document: setOnCreate("string"),
    copies: "number",
    position: readOnly("number"),
    startedAt: readOnly("timestamp"),
});
const moveUp = PrintJob.action("move-up");
const handOver = PrintJob.action<{ to: Ref<Contact> }>("hand-over");

export async function printed(contact: Contact): Promise<void> {
    const job = await PrintJob.create({document: "menu.pdf", copies: 2}).save();
    job.copies = 3;
    await job.save();
    await job.saveChange(it => it.copies = 1);
    await moveUp(job);
    await handOver(job, {to: contact});
    await job.delete();
}

const shown = (error: unknown) => console.error(error);
export const threeCopies = (job: PrintJob) =>
    h("button", {type: "button", onclick: () => job.saveChange(it => it.copies = 3).catch(shown)}, "Three copies");

interface Line extends Entity {
    product: Ref<Contact> | null;
    quantity: number | null;
}

interface Order extends Entity {
    lines: Line[];
}

const Line = new Model<Line>("Line", "", {product: {to: "Contact"}, quantity: "number"});
const Order = new Model<Order>("Order", "orders", {lines: {to: "Line", many: true, owned: true}});
export const withMuch = (coffee: Contact) =>
    any(Order.fields.lines, every(eq(Line.fields.product, coffee), gt(Line.fields.quantity, 10)));
Model.changed([{model: "Bill", id: 7}, "ExchangeRate"]);
route("/articles/:id", ({params}) => ({title: params.id, content: h("p")}), {keep: false});
