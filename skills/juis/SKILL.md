---
name: juis
description: Rules and recipes for writing or changing application code on JuiS, the typed toolkit imported as juis/core, juis/ui, juis/data, juis/present and juis/i18n. Use it before writing a view, a model, a form, a route or anything that fetches data in such an application, before adding an endpoint for one, and when JuiS throws about a value read while a view was built, once, effect, a query, an unpresented model, a missing label or a missing phrase.
---

# Writing an application on JuiS

JuiS has no virtual DOM and no re-rendering. A view is a tree of components that is **built once and kept**. Only
the places that were given a function update, when a value they read changes. Most mistakes come from writing as
if the view were rendered again.

The overview with a longer example of each part is the README of the package (`node_modules/juis/README.md`). The
sources under `node_modules/juis/src` are documented and are the reference.

## Rules

1. **Import only from the entry points**: `juis/core`, `juis/ui`, `juis/data`, `juis/present`, `juis/i18n`, and
   `juis/adapters/odata` where the application connects its server.
2. **While a view is built, never read a value that can change outside a function that follows it.** Values that
   can change: a signal's `.value`, a field of an entity (`bill.number`), `ref.loaded`, `query.rows.value`, a
   phrase of a lexicon, a label (`labelOf`). Hand a function instead:
   - text or children: `h("span", () => bill.number)`
   - attributes, classes, styles: `{disabled: () => !bill.paid, class: {"is-active": () => tab.value === "a"}}`

   The address is such a value too. A routed view is built once and kept, and is shown again under another
   address: read `rest()`, `currentQuery.value.get("tab")` and `currentHash.value` in a function, and never
   `location.search`, `location.hash` or `location.pathname`, which nothing follows.
3. **`once(() => …)` means "as it is now, on purpose".** Use it where a stale value is what is meant: which entity
   an address stands for, the layout that configuration decides, what a form starts with. Do not use it to silence
   the error; ask first whether the place should follow the value.
4. **`once` returns values, never a view.** Read the options in `once`, build the view outside:
   `new Table(model, once(() => columnsOf(settings)))`.
5. **Effects of a view are `component.effect(…)`**, never the free `effect(…)`. Inside an effect, `untracked(() =>
   …)` does something without following what it reads. It changes nothing in a build, where `once` is meant.
   **What an effect does outside of its own elements, it returns a function to undo**: a class of the body, a timer, a
   flag in a store. That runs when the view is left too, and the effect runs again when the view is shown again. Do not
   undo it in `onDestroy`: a routed view is kept when the user leaves it, so that hardly ever runs. What starts when the
   view is shown and follows nothing, as a listener of the window, goes in `component.onShow(…)`, which returns what stops
   it. Rule 2 holds in there as well.
6. **Structure that depends on a value takes `keyed`; a list takes `each`.** The builder gets the key as its
   argument and must not read the value again. A plain function child that builds components is rebuilt whenever
   anything it read changes, including everything read while building them, so use it for text and for choosing
   between components that already exist. Where nothing is to be shown they return `null`, and never an empty or hidden
   element in its place. `keyed`, `each` and the options of a `Query` take a function only; an
   attribute, a label or the address of a `link` takes a plain value or a function (`Reactive<T>`).
   **Never make a component in a `computed`**: no view owns it there, so it would never be destroyed. A `computed` gives
   data, and the function child, `keyed` or `each` that reads it makes the component.
7. **A `Query` takes its owner**, the component that shows the list: `new Query(Model, () => options, owner)`.
   `Query.fetchedByCaller(…)` is only for a caller that calls `fetch()` in an effect of its own. What others change while
   the user is on another page takes `{reloadOnReturn: true}` after the owner, as does `Model.follow`. A fetch of a
   query or of `ref.loaded` that fails goes to `onLoadFailure`, which the application sets once: a view does not
   pass `query.error` on to a notice, and reads it only to show the failure in place.
8. **Field names written in code go through the compiler**: `Model.fields.name`, `Model.fieldAt("a.b")`,
   `Model.fieldsAt("a", "b.c")`, and the type `FieldName<T>` for a parameter that takes names. Only names that
   come from configuration go to `findField`/`findFields`.
9. **Every model that is shown is presented once** with `present(Model, {…})`, in a module that the application
   imports, and every field that is shown under a label has one in `texts` or in its view.
10. **Every language of a lexicon has the same phrases.** Add a phrase to all of them.
11. **Do not catch or suppress a misuse error.** It says what to write instead. `onMisuse` is set once by the
    application and is not for a view to touch.

12. **Everything the server sends that has an id is a `Model`**, also what it works out and never stores: a standing,
    a quote, a summary. The id may be that of something else, or a text (`Entity<string>` with `id: "string"`). What is
    never made, changed or deleted from here is a `ReadOnlyModel` of `ReadOnlyEntity`, and its `basedOn` names the models that the server
    works it out from. `[]` says that only others change it, and nothing that is done here: it is not for "not known yet".
    A `Model` that is written and has worked out fields too takes `{basedOn: […]}` as its last argument, and is based on
    nothing without it, so ask for each one what else changes it. Do not fetch such data with a request of your own into a signal, and do not write a class that fetches
    and keeps it: if `Query`, `Model.follow` and what rule 21 declares do not seem to be enough, that is a finding for JuiS and not a reason to go
    round it. When you add an endpoint, give each row an `id` and serve what `list` and `get` of
    the adapter ask for. A request of your own
    is for signing in and the like, and for an answer to one question that nobody else will ask. For what the user does see rule 19.
13. **What a row refers to is a `Ref`**, not a number that the view looks up.
14. **An empty list is not yet "there is nothing"**: rows are empty before the server has answered too. Say that there is
    nothing only for `query.isAnswered.value && query.rows.value.length === 0`.
    A field that a list or a reference left out is not empty either. In a function that follows it, just read it: JuiS has
    the entity fetched. In code that runs once, `await entity.loadIfNeeded()` comes first, or the read throws. Do not ask
    the field for null to find out whether the entity is there in full, and do not fetch each row of a list yourself.
15. **Choose by how long it is needed**: a list that is shown is a `Query`, one entity that is shown is
    `Model.follow(() => id, owner)`, and `await Model.fetch(id)` is for code that runs once, as a click. Do not put the
    answer of `fetch` in a signal: it would not follow the id or the server.
16. **A routed view is `{title, content}`.** The title is this view's own part only: the routers add those of the outer
    views and the name of the application. `null` adds nothing, and a function that gives `undefined` means "not known
    yet", so give it a text when there is no such entity. Never set `document.title`, and never move the focus after a
    navigation: the router does both. Give each view an `h1`, which is what gets the focus. Do not scroll to a part of a
    page yourself: `link("/settings#storage", …)` does. Where that part comes with data, give the view
    `isReady: () => !query.loading.value`, which is waited for, and leave the title as it is. Not `isAnswered`, which
    stays false when the fetch fails. A page that has to start afresh at each visit, or that there are thousands of, has
    `{keep: false}` in its route. That is not for data that others change, which is `reloadOnReturn`. To open what the part is in, or to mark it, read `currentHash.value`.
17. **One router for each view, and a nested one takes the context**: `router(routes, context)`. What is beside or
    outside of the router follows the address and never the view: `isAt("/bills/*")` for the current item of a menu,
    `pages.paramsOf("/customers/:id/*")?.id` for a parameter, `context.rest()` inside a view. Do not compare
    `currentPath.value` with `startsWith`. The tabs of a page are `link(path, {replace: true}, …)`, so that going back
    leaves the page. Do not write an `onclick` with `navigate` for that: it takes ctrl-click from the browser.
18. **How the server is asked is in the adapter of the application and nowhere else**: the object given to `connect`. For a
    server that speaks OData that is `odata({…})`, which is not copied or rewritten. Look there before you add an endpoint or an option. Another option for a list or a save is declared in `ListExtras` or
    `SaveExtras` and read there. A list with "show more" is `query.loadMore()` and `query.hasMore`, and not a
    `maxRows` that grows. `query.total` may be undefined. An adapter never leaves out a part of a request that it cannot do: it throws. It
    gives `get` without the rows that do not exist, and throws for nothing else than failures. Where the server lists only an
    id, `list` gives that id and never `{id}`, which would be an entity without values: JuiS gets what it does not know.
    In the `changes` of a save, a list is what was done to it: `{added, changed, removed, order}`, the type `ListChanges`. Send
    that to the server and have it do only that. Never turn it into the whole list, which removes what somebody else added;
    a server that takes nothing else gets it from `await whole()`. The `get` of an adapter gives all that the server has of
    an entity, and its `list` may leave out long fields. For a server that is written for the application, copy the adapter
    and the server in `node_modules/juis/examples/rest`.
19. **What the user does is a create, a change, a delete or an action of a model, in this order of preference.** Making
    something (an order, a message, a proposal, an item in a queue) is `create({…}).save()`, deciding a value is setting
    the field and `save()`, taking back is `delete()`, and what sets no value is `Model.action("name")`, declared once
    beside the model. That the server has rules, may refuse, or changes much else with it is no reason for a request of
    your own. Neither is that it decides most fields: those are declared `readOnly("…")`, and what is only given when the
    entity is made `setOnCreate("…")`, both `readonly` in the interface. Do not make a `ReadOnlyModel` with an endpoint for
    each command beside it. Before you write a second request of your own that writes, read "What the user does goes
    through the models too" in the README.
20. **A form uses `save()`, and a single decision uses `saveChange(it => …)`**, as that of a button, a switch or a drag. A
    `save()` that fails leaves what was typed as a change. A `saveChange` that fails takes back what it set, and only that.
    Do not write `try { … save() } catch { … revert() }`, and do not set a field and call `save()` in a click handler: a
    value that was refused would stay. The function is not `async` and sets only the entity and what it owns.
21. **After a write through a model, never call `Model.changed`.** JuiS fetches again what may be another now, and the call
    would fetch it twice. When something that is shown is out of date after a create, a save, a delete or an action, a
    dependency is not declared. Declare it once, beside the models, and not in each place that writes:
    - **`basedOn`**, on the model that is out of date, names what it is worked out from. This is the first choice.
    - **`affectsListsOf`**, on the model that is written, is for the three that `basedOn` cannot say. One is the lists of
      the model itself: saving an entity that exists does not fetch them again, so where a field decides which rows a list
      has, write `Bill.affectsListsOf = [Bill]`. Another is two models that each change the other. The third is a model
      that is itself based on much, as on `"anything"`: what is based on it would be fetched as often as it is. A
      `ReadOnlyModel` has it too, for its actions: `Membership.affectsListsOf = [World]`, where leaving changes the world.

    `Model.changed([…])` is for what no model has written: a push, a poll, a request of the application's own, and
    `afterWrite` of the adapter. Name what has changed on the server, and not what is worked out from it: `basedOn` finds that.
    Where the server tells the id, give it: `{model: "Bill", id: 7}` in the place of `"Bill"`. Do not fetch that entity yourself.
22. **Languages are written `sv` or `sv-FI`**, with a hyphen, in a lexicon, in `texts` and in `language.value`.
23. **A message and the label of a path are whole phrases of the application.** `validate` of a field gives the sentence that
    the user reads, with the label that it is given. Do not put a sentence together from parts outside of a lexicon.
24. **Whether an entity is deleted is `entity.isDeleted`.** A field that the server calls `deleted` is a field like any other.

## When JuiS throws

| The message says                                 | What to do                                                                 |
|--------------------------------------------------|----------------------------------------------------------------------------|
| a value was read while a view was built, or in its `onShow` | Rule 2: make the place a function, or `component.effect(…)` for an `onShow`. Rule 3 only when stale is what is meant |
| `once(...)` gave a view                          | Rule 4: build the view outside of `once`                                   |
| `effect(...)` was called while a view was built  | Rule 5: `component.effect(…)`                                              |
| `reload()` on a query that no effect fetches     | Rule 7: give the query its owner                                           |
| a model is shown but was never presented         | Rule 9: import the module that presents it, or `present(Model, {})`        |
| a field is shown under its name                  | Rule 9: give it a label; `isLabelled(field)` for fields from configuration |
| a phrase is missing in a language                | Rule 10                                                                    |
| a destroyed component cannot be added            | A function child destroyed what it made. Use `keyed`/`each` (rule 6)       |
| an id is of another kind than declared           | `Entity<string>` and `id: "string"`, or a number from the server           |
| … is not the id of a …                           | The id of an address is a text: `Number(params.id)`                        |
| … is a ReadOnlyModel, so … cannot be saved       | Rule 19: a `Model` of an `Entity`, or an action                            |
| … is declared with readOnly(…)                   | Rule 19: only the server sets it. If the user decides it, declare it without |
| … is declared with setOnCreate(…)                | Give it to `create({…})`. Another value is another entity                  |
| the function given to saveChange(…) is async, or set a field of what is not owned | Rule 20: load first, and save the other entity on its own |
| the server sent a … without an id                | Give each row an id that is the same in the next answer                    |
| … is based on something that is no model yet     | Declare the models in `basedOn` before it. Two that change each other: rule 21 |
| the view of … has to be {title, content}         | Rule 16                                                                    |
| two routers are shown for …                      | Rule 17: `router(routes, context)` in a view; what is beside it is no router |
| a router takes the context that the view was given | Rule 17: hand on `context` itself, from a route whose pattern ends in `/*` |
| `isAt(…)` has a parameter                        | Rule 17: `pages.paramsOf(pattern)`                                         |
| a field was read, and the server has not sent it | Rule 14: `await entity.loadIfNeeded()` before it, or read it in a function that follows it |
| "sv_FI" is not how a language is written         | Rule 22                                                                    |
| an entity is not loaded, and `loaded` was read   | The code runs once: `await ref.loadIfNeeded()` or `await loadAndRead(…)`   |
| the adapter gave something for a model          | The adapter converts the answer of the server: rows with ids, and a total  |
| the adapter has no `change` or another operation | Add it to the adapter, or make it a `ReadOnlyModel`                        |

## Recipes

A page of the entity of its address. It is fetched again when it may have changed, `value` is never the entity of
another id, and it is undefined with `loading` false when there is none:

```ts
export default function billPage({params}: RouteContext<"/bills/:id">): RoutedView {
    const page = h("section");
    const bill = Bill.follow(() => Number(params.id), page);
    page.add(keyed(() => bill.value, loaded => loaded ? billView(loaded)
        : h("p", () => bill.loading.value ? "Loading…" : "There is no such bill.")));
    return {
        title: () => bill.value ? `Bill ${bill.value.number}` : bill.loading.value ? undefined : "No such bill",
        content: page,
    };
}
```

A list that follows a filter:

```ts
const search = signal("");
const list = h("ul");
const query = new Query(Contact, () => ({
    search: {text: search.value, fields: [Contact.fields.name]},
    orderBy: [asc(Contact.fields.name)],
}), list);
list.add(each(() => query.rows.value, contact => h("li", () => contact.name)));
```

Something that the server works out, and that is only read. It is a model like any other, and says what it is worked out
from:

```ts
/** What a customer owes. Its id is that of the customer. */
interface CustomerSummary extends ReadOnlyEntity {
    readonly customer: Ref<Contact>;
    readonly unpaid: number;
}

const CustomerSummary = new ReadOnlyModel<CustomerSummary>("CustomerSummary", "reports/customers", {
    customer: {to: "Contact"},
    unpaid: "number",
}, {basedOn: [Bill, Contact]});

const summaries = new Query(CustomerSummary, () => ({}), list);
await bill.saveChange(it => it.paid = true); // the summaries are fetched again, and nothing more is called
```

Something that only others change, which is what `basedOn: []` says. No write here has it fetched again, so the
application passes on what the server tells it:

```ts
interface ExchangeRate extends ReadOnlyEntity<string> {
    readonly rate: number;
    readonly history: readonly { day: string; rate: number }[];
}

const ExchangeRate = new ReadOnlyModel<ExchangeRate>("ExchangeRate", "exchange-rates", {
    id: "string",
    rate: "number",
    history: "json",
}, {basedOn: []});

const rates = new Query(ExchangeRate, () => ({}), list);
// In the listener for a push, or after a poll, and never after a write through a model. What is shown of it, and of what
// is based on it, is fetched again. "everything" is for when it cannot be known
Model.changed(["ExchangeRate"]);
```

A list that a save moves rows in or out of, as one of the bills that are not paid. Without the declaration the bill would
stay in it until the list is fetched for another reason:

```ts
Bill.affectsListsOf = [Bill];

const unpaid = new Query(Bill, () => ({filter: eq(Bill.fields.paid, false)}), list);
await bill.saveChange(it => it.paid = true); // the list is fetched again, without the bill
```

One that fits all of a filter, of the many that an entity has. Two conditions on a path could be met by two of them:

```ts
any(Order.fields.lines, every(eq(Line.fields.product, coffee), gt(Line.fields.quantity, 10)))
```

A referenced entity that may not be loaded, where the reader runs again (a function child, a cell, an effect):

```ts
h("td", () => bill.contact?.loaded?.name ?? "")
```

The same in code that runs once, as a click: `loaded` throws there, since nothing would read it again.
`loadIfNeeded()` gives one entity, and `loadAndRead` reads through several references and waits for each:

```ts
async function customerOf(bill: Bill): Promise<string> {
    const contact = await bill.contact?.loadIfNeeded();
    return contact?.name ?? "";
}

const customerName = (bill: Bill) => loadAndRead(() => bill.contact?.loaded?.name ?? "");
```

A new entity, saved, changed and deleted. `save()` creates it the first time and changes it after that, the writes
of one entity go to the server one after another, and an entity that was deleted is not saved again:

```ts
const bill = Bill.create({contact, date: new Date()});
await bill.save();
bill.number = 12;
await bill.save({only: [Bill.fields.number]});
await bill.delete();
```

Something of which the server decides nearly everything, and what a user does with it:

```ts
/** A job in a print queue. Who prints it and when is for the server to say. */
interface PrintJob extends Entity {
    readonly document: string;
    copies: number;
    readonly position: number;
    readonly startedAt: Date | null;
}

const PrintJob = new Model<PrintJob>("PrintJob", "print-jobs", {
    document: setOnCreate("string"),
    copies: "number",
    position: readOnly("number"),
    startedAt: readOnly("timestamp"),
});
const moveUp = PrintJob.action("move-up");
const handOver = PrintJob.action<{ to: Ref<Contact> }>("hand-over");

const job = await PrintJob.create({document: "menu.pdf", copies: 2}).save();
job.copies = 3;
await job.save();
await job.saveChange(it => it.copies = 1);
await moveUp(job);
await handOver(job, {to: contact});
await job.delete();
```

A button, a switch or a drag that decides something at once. When it cannot be saved, it is taken back:

```ts
h("button", {type: "button", onclick: () => job.saveChange(it => it.copies = 3).catch(shown)}, "Three copies");
await bill.saveChange(it => {
    it.paid = true;
    it.items.forEach(item => item.locked = true);
});
```

A button that saves and shows what went wrong:

```ts
const save = new Action(() => bill.save({only: fields}));
h("div",
    h("button", {type: "button", disabled: () => save.busy.value, onclick: () => save.run()}, () => t("save")),
    h("p.help.is-danger", () => save.problem.value));
```

An input bound to a field:

```ts
h("input", {
    value: () => contact.name ?? "",
    oninput: event => contact.name = event.currentTarget.value || null,
})
```

Something that a view does to the page around it, and that follows a value. It is undone when the view is left:

```ts
page.effect(() => {
    document.body.classList.toggle("is-paid", bill.paid);
    return () => document.body.classList.remove("is-paid");
});
```

Something that runs while the view is shown and follows nothing, as a timer or a listener of the window:

```ts
component.onShow(() => {
    const timer = setInterval(showTime, 1000);
    return () => clearInterval(timer);
});
```

Something that only happens when the view is left, and the end of what belongs to one component alone:

```ts
page.onLeave(() => camera.stop());
chart.onDestroy(() => resized.disconnect());
```

A list or an entity that others change while the user is on another page, fetched again when they come back:

```ts
new Query(Bill, () => ({maxRows: 50}), page, {reloadOnReturn: true});
Bill.follow(() => Number(params.id), page, {reloadOnReturn: true});
```

## Before finishing

Run the type check, the tests, and the read check, which finds rule 2 in every view without opening it:

```sh
npx juis-check-reads tsconfig.json
```

A view that the check passes can still throw when it is opened, so open what was changed, or build it in a test.
