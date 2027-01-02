# JuiS

A small, typed toolkit for web applications in which people work with data: signals, components, a router, a data layer
for any server, and one place where each model says how it is shown. No virtual DOM, no compiler of its own, no runtime
dependencies.

```ts
function billItem(bill: Bill): Component {
    const markPaid = new Action(() => bill.saveChange(it => it.paid = true));
    return h("li",
        () => `${bill.number}: ${bill.contact?.loaded?.name ?? "…"} `,
        h("button", {type: "button", hidden: () => bill.paid, onclick: () => markPaid.run()}, "Mark as paid"),
        h("p", {role: "alert"}, () => markPaid.problem.value));
}
```

That is a whole list item, and this is what it does:

- A click shows the bill as paid at once, here and everywhere else that bill is shown, and sends `{paid: true}`.
- If the server refuses, the bill is unpaid again everywhere, and the item says why.
- A second click while the first is on its way does nothing.
- The customers of all the items are asked for together and not one by one, and each name appears when it is here.
- Write `bill.number` without the function around it, where it would never be updated, and JuiS throws and says so.

## Where JuiS works well

**The same data in many places**, as in a back office, a booking system or a stock. Invoice 7 is in the list of unpaid
ones, on the page of its customer and in an open form. In JuiS it is one object, so a change shows in all three. What a
save changes besides, as the balance of the customer, is [declared once](#what-is-fetched-again-after-a-write) beside
the model, and not in each place that saves.

**Several people on the same records.** Ann marks an invoice as paid while Sam corrects its number. Only `{paid: true}`
is sent for Ann, so Sam's number stays, even if Ann's page still showed the old one. If Sam adds a line to the invoice,
it stays when Ann moves or removes others. What Ann has typed and not saved stays when new values come from the server.
Only [in the same field](#when-others-change-the-same-entity) does the last save win.

**Decisions that the server may refuse**: to approve, to move a card, to take a seat, to make a move in a game.
`saveChange` shows the decision at once and takes back that alone if it is refused. Saves of one entity are sent one
after another, so quick clicks end as the last one that the server took.

**Pages that follow what happens elsewhere**, as a dashboard, a queue or a game. A push says
[`Model.changed(["Order"])`](#when-the-server-says-that-something-changed). What is shown is fetched again, and only
what reads a field with another value runs. Long lists are fine: 1,000 rows of four live cells were on the screen in
under 50 ms and 10,000 in 0.3 s, and a change in one row touched one cell. (Chromium on a fast desktop computer. With
the processor slowed down four times it took under 0.2 s and about 1 s.)

**Applications that are open all day.** A page that the user leaves for another is kept. After looking something up, the
half-written form is there as it was, with no code for that.

**Phones and poor connections.** Signals, components and the router are 8 kB, and 23 kB with data, presentation and
texts (minified and gzipped). All data comes through [one adapter](#the-server-is-reached-through-an-adapter) that you
write, so that is the place to keep answers for when there is no connection. A service worker for the files, and a queue
for what is changed offline, are yours to add.

**The server that you have.** The adapter fits JuiS to your API, and [OData](#a-server-that-speaks-odata) is ready made.
What has to be there is an id for each thing that the server sends. Signals and components also work without the data
layer.

## Made for coding agents

An agent works from text: type errors, test results, messages. It seldom looks at a page, and even less at what the page
shows after something has changed. So a heading that is never updated, or an effect that goes on after its page was left,
can pass the type check and the tests and look finished. JuiS makes such mistakes errors, as early as it can, and the
message says what to write instead:

| The mistake                                                            | Found by                    |
|------------------------------------------------------------------------|-----------------------------|
| A misspelled field, also in a path as `"contact.name"`; a filter with a value of the wrong type; a field set that only the server sets; a model that does not agree with its type | The compiler |
| A value that is shown but not followed; an effect that would outlive its page | The [read check](#the-read-check), for every page without opening one, and an error when the page is built |
| A page without a title, two routers for one view, a model that is shown but never presented, a phrase that one language lacks | An error when it is shown |
| A row without an id, an operation that the adapter lacks               | An error that names the model and what to add |

This is what `h("h1", bill.number)` gives in a page:

```
Bill.number, a value that can change, was read while a view was built, […] where nothing runs again when it changes:
the view would go on showing what the value was. Read it where it is shown, in a function child, an effect or a computed
value, as in h("span", () => entity.name). Where the value as it is now is what is meant, say so: once(() => entity.name).
```

An agent can act on that without asking anyone, and run the check again to know that it is done. It also gets a
[skill](#for-coding-agents) with the rules, recipes and what to do for each error. For people it is the same: the mistake
is found where it was made, and not by a user. In production you can have these errors [logged](#misuse) instead, so that
the page still works.

Some things nothing checks. If a balance is worked out from payments and its model does not say so, the page shows the
old balance after a payment.

## When something else fits better

- **The text of a page has to be in the HTML**, as in a shop, a blog or a news site: to be read before any script has run
  and by crawlers that run none. JuiS builds its pages in the browser. That is fine for the public pages of an
  application, as [Google runs the scripts](https://developers.google.com/search/docs/crawling-indexing/javascript/javascript-seo-basics)
  of a page. For link previews, have the build write an HTML file for each such page with its title, description and
  preview tags.
- **Several people write in the same text at the same time.** The last save of a field wins. Writing together takes a
  library that merges each keystroke.
- **You want ready-made components.** JuiS has no tables, dialogs or date pickers. Any stylesheet works with it, and so
  does a library that takes a DOM element (`component.el`), but components for React or Vue do not.
- **There is little data to work with**, as in a drawing program or a page that is mostly read. Models, saving and lists
  are most of what sets JuiS apart. What is left is signals and components, which others do well too.

## Compared with other frameworks

React, Vue, Svelte, Solid and Angular show values, and leave it to you or to a library what the data of the server is.
JuiS does both, and that is the main difference. This is what it means in an application (as of January 2027, with a
library such as [TanStack Query](https://tanstack.com/query/latest/docs/framework/react/comparison) for the requests):

| What happens                                     | A framework with a library for requests                        | JuiS                                             |
|--------------------------------------------------|----------------------------------------------------------------|--------------------------------------------------|
| An invoice in two lists and a form is changed    | Each answer has its own copy. You say which keys are out of date | One object, which all three show               |
| A payment changes the balance of a customer      | Usually each place that pays names what to fetch again         | Said once: `{basedOn: [Payment]}`                |
| A form is saved                                  | You work out what has changed, or send all of it               | What has changed is sent                         |
| A click shows at once, and is refused            | You [keep the old value and put it back](https://tanstack.com/query/latest/docs/framework/react/guides/optimistic-updates) | `saveChange(…)` does it |
| The user goes to another page and comes back     | The page is made anew, unless you have it kept                 | The page is as it was left                       |
| A value is shown where nothing follows it        | In React, a value that is missing in a list of dependencies stays old, unless a lint rule finds it. [Solid 2.0](https://github.com/solidjs/solid/blob/main/documentation/solid-2.0/MIGRATION.md) and [Svelte](https://svelte.dev/docs/svelte/compiler-warnings#state_referenced_locally) warn about some such reads | An error, also without opening the page |
| The server is asked again                        | By itself, also when the window gets the focus                 | After a write, when told to, and on return where you ask for it |

Each of the others is the better choice for something:

- **React** has the most libraries, ready-made components and people who know it. A component function there runs
  again at each change, which the rules of hooks come from. In JuiS it runs once, so there is nothing to memoize and no
  list of dependencies.
- **Vue** and **Svelte** let you write a page as markup. Like React, they have frameworks that render on the server.
- **Solid** is the closest in how it updates a page: a component runs once, and only what reads a value runs again. It has
  JSX and renders on the server, and leaves the data to you.
- **Angular** brings a router, forms and requests along too, with conventions for large teams. What it fetches is the
  answer to a request, and not an entity that the rest of the application shares.
- **Apollo Client** also keeps each entity once, for a server that speaks GraphQL.

## Install

JuiS 2 is a beta: [what stays and what may still change](DESIGN-STATUS.md#what-the-beta-promises). It replaces
`juis-commons`, `juis-router` and `juis-components`. Until it is on npm, install the built package of a
[release](https://github.com/catatafishen/juis/releases) by its address:

```sh
npm install https://github.com/catatafishen/juis/releases/download/v2.0.0-beta.2/juis-2.0.0-beta.2.tgz
```

npm 12 fetches from an address outside the registry only where a project asks for it: put `allow-remote=root` in
the `.npmrc` of the application.

The package ships built JavaScript with type declarations and source maps. There are six entry points and nothing
else can be imported:

| Entry point    | What it has                                                                    |
|----------------|--------------------------------------------------------------------------------|
| `juis/core`    | Signals (`signal`, `computed`, `effect`, `batch`), typed events, `Action`      |
| `juis/ui`      | `Component`, `h`, `each`, `keyed`, and the router                              |
| `juis/data`    | `Model`, entities, `Ref`, filters, `Query`, and the requests to the server     |
| `juis/present` | How models and fields are shown and edited: labels, cells, editors, form rules |
| `juis/i18n`    | The language of the user interface and its texts                               |
| `juis/adapters/odata` | The adapter for a server that speaks OData                          |

Use `"moduleResolution": "bundler"` (or `node16`/`nodenext`) in `tsconfig.json`, so that TypeScript reads the
`exports` of the package.

## The mental model

**A signal holds a value that can change.** It is read through `.value`. Whatever reads it inside an effect, a
computed value or a function that is handed to an element runs again when it changes. There is nothing to declare
or subscribe to.

**A component is a plain class that owns one DOM element.** `h` makes one. A child or an attribute that is a
function follows what it reads; one that is a plain value is set once.

```ts
import {computed, signal} from "juis/core";
import {Component, h} from "juis/ui";

const count = signal(0);
const doubled = computed(() => count.value * 2);

const counter = h("div",
    h("button", {type: "button", onclick: () => count.update(value => value + 1)}, "Add one"),
    h("p", () => `${count.value} doubled is ${doubled.value}`));

Component.mount(counter, document.body);
```

**A view is built once and then kept.** The router creates the view of an address the first time it is shown and
keeps it, so going back finds it as it was left, with its open forms and unsaved input. A view is never rebuilt
because something changed; the parts of it that follow a value update themselves.

### The read rule

Because a view is built once, a value that can change must not be read while the view is built, where nothing
would run again:

```ts
h("h1", bill.number)                  // misuse: the heading would go on showing the old number
h("h1", () => bill.number)            // followed: the heading changes with the number
h("h1", once(() => bill.number))      // on purpose: the number as it is now
```

The first line throws, with a message that names the value and shows the two ways to write it. The rule holds in
the view of a route and in everything it builds later, such as the component of an item that comes into a list. It
does not hold in an event handler or after an `await`, which are not part of the build.

- `once(() => …)` reads values as they are now, in a build. It gives values, never a view: make the view outside
  of it, from what was read.
- `untracked(() => …)` does something inside an effect without following what it reads. In a build it changes nothing:
  there `once` is meant. One signal or computed value is read so with `total.peek()`.
- `component.effect(…)` is the effect of a view: it waits while the view is not shown and ends with it. What it returns
  undoes what it did, [also when the view is left](#the-life-of-a-routed-view). A free `effect(…)` lives as long as the
  program and is refused while a view is built.
- The rule holds in what `component.onShow(…)` starts too, as that runs once each time the view is shown.
- Structure that depends on a value takes `keyed`, and a list takes `each`:

```ts
keyed(() => bill.paid, paid => paid ? h("p", "Paid") : payButton(bill))
each(() => query.rows.value, bill => billRow(bill))
```

Where there is nothing to show, `keyed` and a function child return `null`, `undefined` or `false`, and no empty element
is needed: `keyed(() => bill.paid, paid => paid ? null : payButton(bill))`. A function child may also return a list of
components that it has already, `() => [name, isOpen.value && details]`, of which those are left out.

What is often a constant takes a plain value or a function, typed `Reactive<T>`: an attribute, a label, the address
of a `link`. What is there only to follow a value takes a function and nothing else: the options of a `Query`, the
key of `keyed`, the items of `each`. A plain value there would be read once and never again.

### Misuse

Everything that is written against a rule that only shows at run time goes through one switch. By default it
throws, which is what development and tests want. An application may log instead where its users are:

```ts
import {onMisuse} from "juis/core";

onMisuse(problem => console.error(problem));
```

Under it: a value read while a view is built, `once` that gives a view, a free `effect` in a build, a component that
is made in a `computed`, where no view owns it and so nothing ever destroys it, `reload()` on a query that nothing
fetches, a model that is shown without being presented, a field shown without a label, and a phrase that the current
language lacks.

### The read check

`juis-check-reads` finds the reads that break the read rule by reading the program instead of running it, so for
every page, form and tab at once, opened or not. It needs TypeScript 7 and takes the `tsconfig.json` of the
application:

```sh
npx juis-check-reads tsconfig.json
```

It prints each read with the calls that lead from a view to it, and each free `effect(…)` that a view starts, and exits
with 1 when there are any. It is not a proof: a function that is reached through an interface is not followed, functions that are kept in the same option
or hook are judged together, and what it lets through is still caught when the view is built. Run it next to the
type check.

## Data

A model is declared from the type of its entity. Every field of the type has to be declared, with the kind that
its type asks for, and nothing else can be; a field that is missing, unknown or of the wrong kind does not compile.

```ts
import {asc, type Entity, eq, every, ge, Model, Query, type Ref} from "juis/data";

interface Contact extends Entity {
    name: string | null;
}

interface Bill extends Entity {
    number: number | null;
    date: Date | null;
    paid: boolean;
    contact: Ref<Contact> | null;
}

const Contact = new Model<Contact>("Contact", "contacts", {name: "string"});
const Bill = new Model<Bill>("Bill", "bills", {
    number: "number",
    date: "date",
    paid: "boolean",
    contact: {to: "Contact"},
});
```

In an application of any size, generate these declarations from the classes of the server: its entities, and whatever
else it sends, see [below](#everything-the-server-sends-is-a-model).

- **One object per entity.** Whatever the server sends about bill 7 lands in the same object, so every view of it
  shows the same values. The fields of an entity are signals underneath: reading `bill.number` in a function child
  follows it.
- **One object per field.** `Bill.fields.date` is what filters, orders, columns and forms are given. A name that
  is written in the code is checked by the compiler (`Bill.fieldAt("contact.name")`, `Bill.fieldsAt("number",
  "date")`); a name that comes from configuration goes to `findField`/`findFields`, which leave out what the model
  does not have.
  Such a name may take one of many by its place, as `items.0.price`. An application that names them, as
  `seats._window.price`, says what such a name means with `pickInPaths`, once at the start.
- **`Ref<T>`** is a reference that may not be loaded. There are three ways to get what it refers to, by where the
  code runs:

  | Where                                                            | Write                                                 |
  |------------------------------------------------------------------|-------------------------------------------------------|
  | Where the reader runs again: a function child, a cell, an effect | `bill.contact?.loaded?.name ?? "…"`                   |
  | Code that runs once, as a click, and needs one entity            | `await bill.contact?.loadIfNeeded()`                  |
  | Code that runs once and reads through several references         | `await loadAndRead(() => bill.contact?.loaded?.name)` |

  `ref.loaded` gives the entity or `undefined`, has it fetched, and runs the reader again when it arrives. Read
  anywhere else it throws, as the value would stay missing for good. References that are asked for together are
  fetched in one request. `loadAndRead` runs its function again until nothing more is fetched, so the function
  should only read. In a chain as `bill.contact?.loaded?.name`, the first `?.` is for a bill without a contact and
  the second for a contact that is not here yet.
- **A list may leave out what is long**, as the text of an article. A field that the server has not sent is not taken for
  an empty one: where the reader runs again, the entity is fetched and the value shows when it is here, for all the rows
  of a list in one request. In code that runs once, `await article.loadIfNeeded()` comes before it, and reading the field
  without that is an error.
- **Changes are local until saved.** Assigning to a field changes the entity for every view at once;
  `entity.save()` sends what changed, `entity.save({only: [Bill.fields.paid]})` sends only those fields, and
  `entity.revert()` drops what is not saved.

The life of an entity, from new to deleted:

```ts
async function billed(contact: Contact): Promise<void> {
    const bill = Bill.create({contact, date: new Date()}); // Nothing is sent yet: bill.isNew
    await bill.save();                                     // POST, after which the bill has its id
    bill.number = 12;
    bill.paid = true;                                      // bill.isDirty, in every view of the bill
    await bill.save({only: [Bill.fields.number]});         // PATCH with the number, and paid stays unsaved
    bill.revert();                                         // paid is what the server has again
    await bill.delete();                                   // DELETE
}
```

- `Model.create(values)` makes a new entity here. `save()` creates it on the server the first time and changes it
  after that; `Model.follow(() => id, owner)`, `Model.fetch(id)` and a `Query` give the ones that the server has.
- The saves and deletes of one entity, and of what it owns, reach the server one after another in the order they
  were asked for. A second `save()` while the first is on its way sends what was changed in the meantime, and a
  new entity is not created twice.
- An entity that was deleted here, or that the server no longer had when it was asked for it, has `isDeleted`, which a view
  can follow. `save()` fails for one that was deleted here. One that the server did not have may be there again, as for a
  user who is back in the group, so a save of it is sent and the server answers it. A new entity that was never saved is
  dropped by not saving it, and `delete()` on it fails, as the server has nothing to delete.
- `save()` gives a promise that fails when the server refuses. The caller handles it, or hands the save to an
  `Action`.

A `Query` is a list that follows its options. It fetches again when the options change, when an entity of the
model is created or deleted, and when the application says that the server has others now. It takes its owner, in whose
effect it fetches: it fetches while the owner is shown and ends with it. With `{reloadOnReturn: true}` after the owner it
also fetches again each time the user comes back.

```ts
function unpaidBills(since: Date): Component {
    const list = h("ul");
    const query = new Query(Bill, () => ({
        filter: every(eq(Bill.fields.paid, false), ge(Bill.fields.date, since)),
        orderBy: [asc(Bill.fields.date)],
        maxRows: 50,
    }), list);
    list.add(each(() => query.rows.value, bill =>
        h("li", () => `${bill.number}: ${bill.contact?.loaded?.name ?? "…"}`)));
    return list;
}
```

The filters are `eq`, `ne`, `lt`, `le`, `gt`, `ge`, `isNull`, `notNull`, `isIn`, `idIn`, `contains`, `inMonth` and `onDay`,
put together with `every` and `some`. At a path through what there are many of, one of them has to fit. Where one and the
same has to fit more than one thing, that is `any`:

```ts
any(Order.fields.lines, every(eq(Line.fields.product, coffee), gt(Line.fields.quantity, 10)))
```

`loadMore()` adds the rows after those, as many as `maxRows`, and `hasMore` says whether there are any. What was loaded
stays when the list is fetched again, until its options are others:

```ts
h("button", {type: "button", hidden: () => !query.hasMore.value, onclick: () => query.loadMore()}, "Show more")
```

`query.total` is undefined where the server does not count its rows, so ask `hasMore` and not the total.

The rows are empty before the server has answered too, so a view that says that there is nothing asks for
`query.isAnswered.value` first.

Nobody waits for the list of a `Query` or for an entity that `ref.loaded` has fetched, so nobody is there to catch
it when the request fails. Such a failure goes to one place that the application sets once, to tell the user and
to report it. Until it is set, the failure is written to the console. A query also has it in `query.error`, for a
view that shows it in place. A save is different: `entity.save()` gives a promise that the caller handles.

```ts
import {onLoadFailure} from "juis/data";

onLoadFailure((error, what) => showNotice(`Could not load ${what}`, error));
```

`Action` is for what the user starts and that may take a while or fail: it has `busy` and `problem` as signals,
and a second click while it runs is not a second order.

```ts
const pay = new Action(async (bill: Bill) => {
    bill.paid = true;
    await bill.save({only: [Bill.fields.paid]});
});

h("button", {type: "button", disabled: () => pay.busy.value, onclick: () => pay.run(bill)}, "Mark as paid")
```

### When others change the same entity

- **What they saved in other fields stays.** A save sends the fields that were changed here and no others, and the answer
  brings what the others have saved. Of a `{json: "merged"}` field the same holds for each of its keys, at any depth. A
  save sends those as a [JSON Merge Patch](https://www.rfc-editor.org/rfc/rfc7396), in which null takes a key away.
- **What is not saved here stays too.** New values from the server show at once, except in the fields that are changed
  here and not saved.
- **What they did to a list stays**, of what the entity owns and of what it refers to. A save says [what was added, changed
  and removed](#a-change-of-a-list) in the list here, and the server leaves the rest. A line that somebody else added is
  shown here when the list is fetched, also among changes that are not saved. One that somebody else removed is gone here
  too, with what was changed in it.
- **What was not here when it was set is not taken for empty.** A list that was set without having been read is fetched
  before it is saved, as the save says what is no longer in it. Of a merged JSON field the keys that it was set to are
  saved, and those that were not here stay.
- **In the same field the last save wins**, and nobody is told. So it is with the order of a list when both have moved
  something in it.

### Everything the server sends is a model

A model is not a database table. It is anything the server sends that can be told apart by an id, stored or worked out
for the one who asks: a standing in a league, a quote, the totals of a month, a summary of a customer. Declare those as
models too, also when they are only read and come from an endpoint of their own. As plain data from a request of its own they
would be another copy in every view, without references, labels, cells or lists that follow their options, and each
application would end up writing its own way of fetching and keeping them.

What the server works out, and what nobody makes, changes or deletes here, is a `ReadOnlyModel`, of entities that extend
`ReadOnlyEntity`. If only some of its fields are for the server to set, it is a `Model`:
see [below](#what-the-user-does-goes-through-the-models-too).
There is no `save`, `delete` or `create` to call by mistake, a field that is not `readonly` does not compile, and what
the server works it out from has to be said:

```ts
/** Worked out by the server for each customer. Its id is that of the customer. */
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

const CustomerSummary = new ReadOnlyModel<CustomerSummary>("CustomerSummary", "reports/customers", {
    customer: {to: "Contact"},
    unpaid: "number",
    rate: {to: "ExchangeRate"},
}, {basedOn: [Bill, Contact]});
const ExchangeRate = new ReadOnlyModel<ExchangeRate>("ExchangeRate", "exchange-rates", {
    id: "string",
    rate: "number",
    history: "json",
}, {basedOn: []});
```

- **`basedOn`** names the models that the server works it out from. When a bill is saved or deleted here, the summaries
  that are shown are fetched again. It is `"anything"` when nothing in particular decides it, and `[]` for what the
  server stores and only others change. What is based on a model that is itself based on others follows those too. A
  `Model` takes it as well, `new Model<Account>("Account", "accounts", {limit: "number", balance: readOnly("number")},
  {basedOn: [Payment]})`, where the server works out some of what the user otherwise changes. Without it, it is `[]`, and
  nothing says so if it was forgotten. See [what is fetched again after a write](#what-is-fetched-again-after-a-write).
- **An id** is often that of something else, or a key. It is a number unless the entity says otherwise, with
  `ReadOnlyEntity<string>` or `Entity<string>` in its type and `id: "string"` in its fields.
- **What it takes of the adapter** is `list` and `get`, see [below](#the-server-is-reached-through-an-adapter). What an
  endpoint wants to know besides is an option that the application adds.
- **What has an id of its own is a reference**, `{to: "Contact"}`, and not a number that a view looks up. What has none,
  as the days of a history, is `"json"`.

A `Query` keeps a list of them up to date, and `follow` keeps one:

```ts
const summary = CustomerSummary.follow(() => customerId.value, page);
page.add(h("p", () => summary.value ? `${summary.value.unpaid} unpaid` : "…"));
```

`value` is undefined until the entity is here, and when the server does not have it, which is an answer and no error:
`loading` is then false. It is never the one of an earlier id. `loading` and `error` are there as on a `Query`, and it
takes `{reloadOnReturn: true}` after the owner too.

#### What is fetched again after a write

After a create, a save, a delete or an action, JuiS fetches what is shown and may be another now. What a write changes
besides the entity is declared once, beside the models, and not in each place that writes:

| Declared                            | On the model that    | Says                                                            |
|-------------------------------------|----------------------|-----------------------------------------------------------------|
| `{basedOn: [Bill]}`                 | is out of date       | It is worked out from bills: fetch it again when one is written  |
| `Payment.affectsListsOf = [Bill]`   | is written           | Bills may be others when a payment is written: fetch them again  |
| `Payment.affects = it => [it.bill]` | is written           | This one bill is another: fetch it before the write is done      |

What is done to an entity with an action is a write too, so a `ReadOnlyModel` that has actions takes the last two as well.

- **Use `basedOn` where you can.** It is beside what would be out of date, and it covers more: what is based on a model
  that is itself based on others, what is written as a part of its owner, and what `Model.changed` names.
- **Use `affectsListsOf` for what `basedOn` cannot say.** There are three such cases:
  - *The lists of the model itself.* They are fetched again after a create, a delete and an action, and not when an
    entity that exists is saved: its new values are shown already, and a list would be asked for at each save of a form.
    Where a field decides which rows a list has, or their order, that is wrong, and `Bill.affectsListsOf = [Bill]` says
    so. A bill that is paid then leaves the list of those that are not.
  - *Two models that each change the other.* `basedOn` takes models that exist, so the first cannot name the second.
  - *A model that is itself based on much.* `basedOn` follows it each time that it may be another. Where a membership is
    based on `"anything"`, a world based on memberships would be fetched again after every write there is.
    `Membership.affectsListsOf = [World]` has it fetched only when something is done to a membership, as leaving.
- **Use `affects`** when the code after the write reads the other entity, as `await payment.save()` followed by a look at
  what is left to pay on the bill.

Do not call `Model.changed` after a write through a model: what JuiS fetches by itself would be fetched twice, and the
next place that writes would have to remember it too. Only an adapter with `afterWrite` does, as the server tells it what has
changed. JuiS then works out nothing by itself: `affectsListsOf` is not used, and `basedOn` goes from the names it is given.

#### When the server says that something changed

What no model has written is said with `Model.changed`: what a push or a poll tells, and what a request of the application's
own has done. It is given the names of what has changed on the server, and not of what is worked out from that:

```ts
Model.changed([{model: "Bill", id: 7}, "ExchangeRate"]);
Model.changed("everything"); // when it cannot be known what has
```

Lists that are shown and entities that are followed are fetched again, also those of models that are based on the named
ones, and in the entities that come back only the fields with another value run anything. What is not shown is fetched
when it is shown again. An entity that is only reached through a reference, and is in no list and not followed, is fetched
again when its id is given. So give the ids where the server tells them. They go together in one request, and what is not
here is not asked for.

What has no identity goes past JuiS, through the requests of the application, as signing in, or an answer to one question
that nobody else will ask: a price for what is typed in a form.

### What the user does goes through the models too

Most of what a user does makes, changes or deletes an entity, also where the server has rules for it, refuses it, takes
something in return, or changes ten other entities with it. That is no reason for a request of your own:

| What the user does                                   | How it is written                                 |
|------------------------------------------------------|---------------------------------------------------|
| Makes something: orders, sends, proposes, signs, queues | `Order.create({…}).save()`                     |
| Fills in a form                                      | set the fields, then `save()`                     |
| Decides something at once: a button, a switch, a drag | `entity.saveChange(it => it.status = done)`      |
| Takes something back: cancels, withdraws, leaves     | `entity.delete()`, also if the server keeps a row |
| Does something to an entity that sets no value: moves it up, sends it, pays it | an **action** of its model |
| Asks a question that nobody else will ask, or signs in | a request of the application, which is rare     |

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
```

```ts
const job = await PrintJob.create({document: "menu.pdf", copies: 2}).save();
job.copies = 3;
await job.save();
await job.saveChange(it => it.copies = 1);
await moveUp(job);
await handOver(job, {to: contact});
await job.delete();
```

- **When a save fails** is where the two differ. After `save()`, what was typed stays as a change, so that nobody has to
  type it again. `saveChange` takes back what its function set, and only that: what a form has changed in the same entity
  is neither sent nor lost, and what has been set again since stays. The error is thrown by both. The function can set
  several fields, those of what the entity owns too, and change its lists. It is not `async`, and what it sets of another
  entity is an error. The entity is then fetched again, as the server may have saved it when no answer came.
- **`readOnly(…)`** is a field that only the server sets. It is `readonly` in the interface, and the two have to agree.
  Setting it does not compile, and throws where the compiler does not see it. That the server decides nearly every field
  is no reason for a `ReadOnlyModel`: one field that the user decides, or that a user makes or deletes one, is a `Model`.
- **`setOnCreate(…)`** is a field that is given to `create` and stays as it is.
- **An action** is declared once beside its model, with the values that it takes. Its answer is the entity as it is
  afterwards, or with `{gives: CreditNote}` something else that it made. It takes its turn with the saves of the entity,
  leaves what is not saved alone, and has the lists fetched again, also those of what it gives. An entity among its values is sent as its id.
- **The server** has the same limits, as nobody has to use this frontend: it refuses a field that is not the user's to
  set and an entity that is not theirs. Best is one annotation there that the endpoint reads and that the declarations
  here are generated from.

> **The mistake to avoid.** An application whose server works out much, as a game or a booking system, looks as if it
> had only "commands", so everything becomes a `ReadOnlyModel` beside one endpoint for each thing that can be done. It was
> built like that once, with 23 such endpoints. 15 of them turned out to be a plain create, change or delete. What is lost
> is the taking of turns, the checks of the compiler, knowing what is not saved, and one way to write it all. If you are
> about to write a second request of your own that writes, go through the table again.

### The server is reached through an adapter

JuiS makes no request. It knows which entities are needed, what is changed in them and when they may be others; the
application says how that is asked of its server, with one adapter for all of it. Addresses, headers, signing in, trying
again and the format of an answer are all in there.

```ts
import {type Adapter, connect, type Row} from "juis/data";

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
connect(adapter); // once, before anything is shown
```

`send` is a function of the application. An adapter for a server that speaks a standard is ready made, see
[OData](#a-server-that-speaks-odata). For a server that is yours to write, there is [one to copy](#a-server-of-your-own).

| Operation                             | What is asked of it                                                              |
|---------------------------------------|----------------------------------------------------------------------------------|
| `list(model, request)`                | `{rows, total, next, aggregates}`. All of the request holds, and what cannot be done is an error: a filter that is left out would show the wrong rows |
| `get(model, ids)`                     | The rows with the ids, in any order. One that does not exist is left out, and is no error |
| `create?(model, values, extras)`      | The new row, with its id                                                         |
| `change?(model, id, changes, extras, whole)` | Changes what is in `changes` and nothing else, and gives the whole row as it is afterwards |
| `delete?(model, id)`                  | Done when the entity is gone, also if it was already                             |
| `upload?(model, id, field, file)`     | Keeps the file that was chosen for the field, and gives the row as it is afterwards |
| `act?(model, id, action, values)`     | Does the action that was declared under `action.name`, and gives the row as it is afterwards, undefined when the server does not say, or the row of `action.gives` |
| `afterWrite?()`                       | Called when the answer to a write is taken in, for a server that tells what changed with it |

- **How a list goes on** is said by `total`, how many rows there are in all, or by `next`, a text that finds the rows after
  these, as a cursor. An adapter that gives `next` gets it back in `request.after`, and gives undefined for it at the end;
  one that only gives `total` gets a `request.firstRow`. A server that gives fewer rows than `maxRows` at once is asked on,
  so an adapter need not.
- **A list may have an id in the place of a row**, for a server that does not write out what the application has already.
  An entity that is here is shown as it is known, and JuiS asks `get` for the others. Give the id as it is: `{id}` is a row,
  whose other fields are missing. `get` itself always gives rows.
- **`absentFields`** says what it means that a row lacks a field: `"empty"` if the server leaves out what has no value, or
  `"unsent"` if it writes null for that. There is no default, as the wrong one shows values that are gone. With
  `"unsent"`, a list may leave out what only the page of an entity shows: JuiS asks `get` for it when it is read. So `get`
  gives all that the server has. What is missing of something that an entity owns is got with the entity, so the server needs
  no address for it.
- **`await whole()`** gives all of the entity with this save in it, and all that it owns in full, for a server that
  replaces: a `PUT`, or a [list in a JSON Merge Patch](#a-change-of-a-list). What is not here of it is fetched first.
- **What ends in a `?` is for writing.** An application that only reads leaves it out.
- **`afterWrite()`** takes the place of what JuiS works out by itself after a write, from `basedOn` and `affectsListsOf`. A
  server that tells in its answer which models have changed is right more often: keep that when the answer comes, and
  call `Model.changed(names)` here. Doing that without `afterWrite` fetches everything twice.
- **`model`** has the `name`, the `path` it was declared with, which JuiS makes nothing of, and the `fields`.
- **Values are written in one way**, in both directions: a `date` as `"2026-12-31"`, a `timestamp` as ISO 8601, a
  reference as an id or a whole row, no value as `null`. An adapter whose server writes them in another way converts them
  by the `kind` of the field.
- **The filter is a tree** of `{kind: "every", of: […]}`, `{kind: "compare", field, operator, value}` and so on, see the
  type `Condition`. It is not there when every row is asked for, and a list of no rows is not asked for at all. In
  `{kind: "any", field, of}` the fields of the condition `of` are those of one of the many that `field` has.
- **What an entity owns is in `changes`** as its id with its changes, or as an object without an id when it is new. Of a
  list there is [what was done to it](#a-change-of-a-list).
- **What fails is thrown** as an `Error` with a message that can be shown. Trying again is up to the adapter, and what
  writes must not be sent twice.
- **To work offline**, `list` and `get` keep each answer in the browser, and give the last one for the same request when the
  server does not answer. An error that the server did answer with, as that the entity is gone, is thrown as always, and
  what was kept for it is dropped. Keep the answers for each user, so that the next one on the device does not see them.

- **What has no value fits no comparison** but the one with null, not even `!=`.

An answer that is not what an adapter gives is refused where it comes in, with the operation and the model in the message.

#### A change of a list

In the place of a list, `changes` has what was done to it. The type is `ListChanges`:

```js
// Juice was added first, the price of 2 was changed, and 1 was removed
changes.items = {
    added: [{name: "Juice", price: 4}],
    changed: [{id: 2, price: 9}],
    removed: [1],
    order: [{added: 0}, 2],
};
```

- **The server does that and leaves the rest as it is**: an insert, an update or a delete for each. What others added to the
  list, or changed or moved in it, is then not lost. As with any request, it has to see to it that what is changed and
  removed belongs to the entity.
- **`order`** is there only when something was moved, or added in another place than last. It has all that the user sees in
  the list, and `{added: 0}` is the first of `added`. What is not in it was added by somebody else, and is best left after
  the one that it came after: that is where JuiS shows it. Without `order`, the added ones come last.
- **In a list of references**, `added` and `removed` have ids, and `changed` is empty.
- **The answer** is the whole row as always. JuiS finds the new ones in it by itself, if the server makes them in the
  order of `added`.
- **The first three are always there**, so nobody has to ask whether they are. In `create` a list is a plain list, as all of
  it is new.

A server that only takes a list as a whole gets it from `whole()`. What somebody else has added since it was fetched is
then lost:

```ts
async change(model, id, changes, _extras, whole) {
    const all = await whole();
    const lists = model.fields.filter(({name, reference}) => reference?.many && name in changes);
    const body = {...changes, ...Object.fromEntries(lists.map(({name}) => [name, all[name]!]))};
    return send<Row>("PATCH", `${model.path}/${id}`, body);
}
```

Where each line has an address of its own, and a save would be several requests, let it be an entity of its own: with
`bill: {to: "Bill"}` in the line and no list in the bill. Otherwise a save may fail halfway, and trying again would add a
line twice.

What a server takes besides is added to the options by the application. The compiler then knows it wherever a list is
asked for or an entity saved, and the adapter gets it as `extras`:

```ts
declare module "juis/data" {
    interface ListExtras {
        query?: Record<string, string>;
    }

    interface SaveExtras {
        reason?: string;
    }
}

new Query(Bill, () => ({maxRows: 50, query: {period: "2026"}}), list);
await bill.save({reason: "Wrong amount"});
```

#### A server of your own

[examples/rest](examples/rest) has an adapter and a server for it, to copy and change: they cannot be imported. What they say
to each other is plain HTTP and JSON, in [protocol.ts](examples/rest/protocol.ts). The server has its rows in memory, and is
there to be read by who writes the real one, in any language.

- **What is searched for is in a header, and not in the address.** An address is written to the logs of servers and proxies
  and to the history of the browser. So a list is `GET /api/bills` with the header `List-Query`:

  ```http
  GET /api/bills HTTP/1.1
  List-Query: "{\"where\":[\"and\",[\"=\",\"paid\",false],[\">=\",\"date\",\"2026-01-01\"]],\"sort\":[\"date\"],\"limit\":50}"
  If-None-Match: "q9Xo…"
  ```

  The value is a String of [RFC 9651](https://www.rfc-editor.org/rfc/rfc9651), the standard for structured headers, with
  JSON in it that is written in ASCII. Such a String is a JSON string as well, so either side reads it with two calls of
  its JSON parser. Any letter, emoji or quote comes out as it was.
- **What is too long for a header is the content of a `QUERY`**, the method that
  [RFC 10008](https://www.rfc-editor.org/rfc/rfc10008) adds to HTTP for a question with a content. It is new, so see to it
  that what is between the browser and the server lets it through, or send a `POST` to an address of its own there.
- **A list that is as it was is not sent again.** The server gives each answer an `ETag`, and answers `304` when nothing is
  another. The adapter keeps the last lists in memory. Nothing is written to the disk of the user: `Cache-Control` is
  `no-store`. A server that makes the tag of something else than the answer, as the number of the last change, has to have
  the user in it too, or the next one who signs in may be told that the list of the one before is theirs.
- **A list leaves out long fields**, and a page that shows one of them has it fetched, for many rows in one request.
- **The server checks all that comes in** against the columns that it has declared: the names, the kinds of the values, and
  whether what is referred to is there, also in a filter. Only what is declared goes out. A column of the kind `file` is the
  only one that a file can be sent to.
- **One request can ask for so much and no more**: there is a limit to its content, to how deep its JSON goes, to the
  conditions and values of a filter, and to the rows that are gone through for it.
- **Nothing is waited for between reading a row and writing it**, or what somebody else saves meanwhile would be lost. With a
  database both are in one transaction, which has the row locked.
- **The form of another site cannot write**, as the content has to be `application/json`, which a browser lets no form send.
- **An error** is a problem as [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) has it, and its `detail` is the message
  of the error here. Only what reads is tried again when the network fails.

Keep it on the origin of the page. From another one, the browser asks the server before such a request whether it may send it.

#### A server that speaks OData

[OData](https://www.odata.org) is the OASIS standard for REST that says how a list is filtered, sorted, counted and cut in
pages, so nothing has to be written for a server that follows it:

```ts
import {odata} from "juis/adapters/odata";

connect(odata({url: "/api", version: "4.01", headers: () => ({Authorization: `Bearer ${token.value}`})}));
```

`unpaidBills` above then asks for
`/api/bills?$filter=paid eq false and date ge 2026-01-01&$orderby=date&$top=50&$count=true&$expand=contact($select=id)`.

- **`version`** has to be said. 4.0 has no `in`, and does not let what an entity owns be changed together with it: the
  adapter fails for such a save.
- **`lists`** has to be said before a list is changed: `"delta"` for a server of 4.01 that takes what was added, changed and
  removed, as `items@delta`, and `"whole"` for one that does not, which then removes what somebody else added meanwhile. A
  server that does not know `@delta` passes over it without an error, so the adapter does not guess.
- **The path of a model** is the name of its entity set, and the names of the fields are those of the properties. The key
  has to be a property `id` that is a number or a text.
- **`keys: "segments"`** is for a server that has `Bills/7` in place of `Bills(7)`, and **`references: "in place"`** for one
  that gives the id of what is referred to without being asked to expand it.
- **What is filtered by is in the address**, as the standard has it, and so in the logs of the server. Where that must not be,
  take [the other one](#a-server-of-your-own).
- **`send`** takes the place of `fetch`. The adapter does not try again after a network failure; an application that wants
  that does it there.
- **`path` and `query`** are options of a list: a function of the server that gives a list, and query options of its own.
- **A failure** is an `ODataError`, with the `status`, the `code` and the message of the server.
- **One operation in another way** is `connect({...odata(options), upload: myUpload})`.

A server need not have all of OData. It answers with an error to what it does not know, as the standard says. What the
adapter sends for a list is `$filter`, `$orderby`, `$top`, `$skip`, `$count` and `$expand`, each only when it is needed but
for `$count`, and `$apply` for sums. It follows the next links of a server that gives fewer rows than were asked for.

## Presentation

A model stays free of anything visual. `present` is the one place where it says how it is shown, and tables and
forms ask through functions such as `labelOf`, `cellOf`, `editorOf`, `mayEdit` and `invalidReason`, so the answer
is given once and not by every screen.

```ts
import {cellOf, labelOf, present} from "juis/present";

present(Contact, {texts: {en: {name: {label: "Name"}}}});
present(Bill, {
    texts: {
        en: {number: {label: "Number"}, date: {label: "Date"}, paid: {label: "Paid"}, contact: {label: "Customer"}},
    },
    title: bill => `Bill ${bill.number}`,
    editable: bill => !bill.paid,
});

const row = (bill: Bill) => h("tr", ...Bill.fieldsAt("number", "date", "contact").map(field =>
    h("td", {title: () => labelOf(field)}, () => cellOf(field, bill))));
```

Before anything is shown, the application says once with `presentDefaults({cells, editors, reference, list})` how
it shows a value of each kind and what edits it. JuiS brings no cells or editors of its own: they are the markup
and the stylesheet of the application. A screen that shows a field differently from its model says so with
`withView(field, {…})`.

JuiS puts no words together, as how that is done depends on the language. Where a value cannot be saved, the model gives the
whole sentence, and gets the label for it: `validate: (price, label) => price < 0 ? t("isNegative", {label}) : undefined`. A
field at a path, as `bill.contact.name`, is labelled `Customer: Name` until the application says in `presentDefaults` what
it is called, with `pathLabel: (reference, field) => …`. `textsOf(reference)` has all the texts that the model was presented
with, so there may be one for that.

Every model that is shown has to be presented, also one with nothing to say (`present(Unit, {})`), and every field
that is shown under a label needs one. Both are misuse otherwise, since a forgotten import would look almost right.

## Texts

```ts
import {language, lexicon} from "juis/i18n";

const t = lexicon({
    en: {bills: {title: "Unpaid bills", count: "${count|numberFormat} bills"}},
    sv: {bills: {title: "Obetalda fakturor", count: "${count|numberFormat} fakturor"}},
});

h("h1", () => t("bills.title"))
h("p", () => t("bills.count", {count: query.total.value}))
language.value = "sv-FI";
```

Phrase keys are typed, and only a phrase that every language has is a key. A text follows the language like any
other value, so it is read in a function.

A language is written as browsers and `Intl` have it: `sv`, or `sv-FI` where the country matters. The texts that are shown
for `sv-FI` are those of `sv-FI`, or else of `sv`, of the same language in another country, of English, or the first ones.

## Routing

```ts
import {Component, h, isAt, lazyRoute, link, route, router, startRouting} from "juis/ui";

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
        link("/bills", {"aria-current": () => isAt("/bills/*") ? "page" : null}, "Bills")),
    pages);
Component.mount(app, document.body);
```

A pattern is the whole of an address unless it ends in `/*`; the view of such a route gets `rest()`, for a router
or tabs inside it. The parameters of a pattern are typed. The module of a `lazyRoute` exports its view as
`default` and is fetched when the route is first shown.

### Titles, focus and routers inside routers

A view says what it is called and what it shows. A router inside it is given the `context` of the view, and shows
what the outer one does where there is no view:

```ts
// customer.ts, the view of "/customers/:id/*"
export default function customer(context: RouteContext<"/customers/:id/*">): RoutedView {
    const content = h("section");
    const contact = Contact.follow(() => Number(context.params.id), content);
    content.add(router([
        route("/", () => ({title: null, content: h("h1", () => contact.value?.name)})),
        route("/invoices", () => ({title: "Invoices", content: h("h1", "Invoices")})),
    ], context));
    return {title: () => contact.value?.name, content};
}
```

- **The title of the window** is that of every view that is shown, the innermost first, and then the name of the
  application: `Invoices · Jane Smith · Billing`. Each view names only its own part. `null` adds nothing. A function
  that gives `undefined` says that the title is not known yet, and it is left out until it is.
- **The focus** goes to the `h1` of the view that the user came to, or to the view if it has none, as a browser
  starts anew with a new document: the keyboard goes on from there, and a screen reader says where it is. Of nested
  views it is the innermost that was not shown before. It waits for a module and for a title that is not known yet.
  Where the address names an element, as `/settings#storage`, the focus goes to that one.
  It stays where it is on the first page, when only the query changes, after a link or a `navigate` with
  `{replace: true}`, and when the view or the user has moved it. The heading is focused by the program, so a
  stylesheet may leave out its outline (`h1:focus { outline: none }`).
- **The page is scrolled to its top** by `navigate` and by a link. With `replace` that is only for another path, as when
  what was shown has been deleted: where only the query changes, as with a search that follows what is typed, the page
  stays where it is.
- **Each address that is gone to gets a place in the history**, so that the user can go back to the one before. With
  `{replace: true}` it takes the place of the present one. `link("/bills/7/notes", {replace: true}, "Notes")` is for the
  tabs of a page: going back leaves the page, and not only the tab. `navigate(path, {replace: true})` is for an address
  that leads on to another, and for one that follows what the user types.
- **An address may name an element**: `link("/settings#storage", "Storage")` shows the page from the element with that
  `id`, also when its module has to be fetched first. Where the element comes with data, the view says when all of it
  is there: `{title: "Settings", content, isReady: () => !query.loading.value}`. Only that element waits for it. To an
  element of the page itself, `h("a", {href: "#storage"}, "Storage")` is enough.
- **`currentHash.value`** is what the address names, for a view that has more to do with it: to clear a filter that hides
  the element, or to mark it with `class: {"is-wanted": () => currentHash.value === key}`. The `:target` of a stylesheet
  does not match what a link of the router names.
- **A link to the page that is shown** shows it from its top and adds nothing to the history, as in any browser.
- **One router for each view.** Two at once are an error: it could not be known which of them names the page. What is
  beside the router follows the address in a function: `context.rest()` in a view, and `isAt(pattern)` anywhere.
- **What is outside follows the address, never the view.** A menu that depends on a parameter asks the router with
  `pages.paramsOf("/customers/:id/*")?.id`, which is undefined where another route is shown, and gets the customer
  itself with `Contact.follow`. That is the same object as the view has. What only the view knows, as what is not
  saved, is kept in a signal that is made above both and given to both.

### The life of a routed view

- **Built once, then kept.** A view is built the first time its address is shown. When the user goes elsewhere it
  is taken out of the page and kept, with what was typed and opened in it, and shown again when the address comes
  back. Nothing is rebuilt and nothing is thrown away to save memory.
- **Or made anew at each visit.** `route("/articles/:id", articlePage, {keep: false})` has the view end when the user goes
  elsewhere, and builds it again the next time; `lazyRoute` takes the same. It is for a page that is to start afresh, as a
  form for something new, and for one that there are thousands of. What is not saved of an entity is in the entity, so it
  is there again. What was opened or typed elsewhere in the view is not. To fetch a page again that is otherwise left as it
  was, use `{reloadOnReturn: true}`, see below.
- **What counts as the same view.** One view is kept for each route and each part of the address the route
  matched: `/bills/7` and `/bills/8` are two views of `"/bills/:id"`, and `"/a"` and `"/a/*"` have a view each. A
  route that ends in `/*` has one view for everything under it, and its `rest()` says what follows. `rest()` only
  changes while that view is the one shown.
- **So a view never reads the address while it is built.** What can differ between two visits is read in a
  function: `rest()` for what follows the route, `currentQuery.value.get("tab")` for a parameter after the
  `?`, and `currentHash.value` for what follows the `#`. The query is no part of the path: `navigate("/bills?tab=open")` shows the view of `/bills`, and every place
  that read `currentQuery` runs again.
- **Leaving and coming back.** The effects of a view wait while it is out of the page, and catch up when it is shown
  again. An effect that did something to the page around it, or started something, returns a function that undoes it.
  That runs before the effect runs again, when it ends, and when the view is left. Shown again, the effect does it anew:

  ```ts
  page.effect(() => {
      document.body.classList.toggle("is-paid", bill.paid);
      return () => document.body.classList.remove("is-paid");
  });
  page.onShow(() => {
      const timer = setInterval(showTime, 1000);
      return () => clearInterval(timer);
  });
  ```

  | What is done                                                         | Goes in                | What it returns runs          |
  |----------------------------------------------------------------------|------------------------|-------------------------------|
  | Something that follows a value                                       | `component.effect(…)`  | before it runs again, and when the view is left |
  | Something that starts when the view is shown and follows nothing: a timer, a listener of the window | `component.onShow(…)` | when the view is left |
  | Something at leaving only, as closing a dialog                       | `component.onLeave(…)` |                               |
  | The end of what belongs to the component alone, as an observer of its element | `component.onDestroy(…)` |                    |

  **`onDestroy` is not for leaving.** A routed view is kept, unless its route says otherwise, and ends only when its router
  does. What is undone there stays behind on every page that the user goes to.
- **Up to date when the user comes back.** A view that is shown again has what it had, unless something has been written
  here that it is based on. Where others change it meanwhile, ask for it to be fetched again:

  ```ts
  new Query(Bill, () => ({maxRows: 50}), page, {reloadOnReturn: true});
  Bill.follow(() => 7, page, {reloadOnReturn: true});
  ```

  What was there is shown until the answer is here, and nothing is asked while the page is away. To fetch again at any
  other time, both have `reload()`.
- **A module that could not be fetched.** A `lazyRoute` shows `loading()` while its module is fetched and
  `error(…)` when that fails. A failed view is not kept, so the next visit tries again.

## Events

Typed events travel up the tree of components. `emit` tells that something happened; `ask` wants an answer from
the nearest ancestor that gives one, and fails when nobody does.

```ts
import {eventType} from "juis/core";

const billOpened = eventType<Bill>("billOpened");

page.on(billOpened, bill => showBill(bill));
row.emit(billOpened, bill);
```

## For coding agents

[skills/juis/SKILL.md](skills/juis/SKILL.md) is a skill with the rules and recipes for writing an application on
JuiS. It ships with the package: copy or link `node_modules/juis/skills/juis` into the skills directory of your
agent (for Claude Code, `.claude/skills/juis`).

## Developing JuiS

Node 24 or later, which runs the TypeScript sources as they are.

```sh
npm install
npm run check    # type check
npm test         # the tests, on Node's test runner
npm run build    # dist: .js, .d.ts and source maps, also made by npm pack
```

CI runs the check and the tests on every push and pull request. A release is a tag: set the version in
`package.json`, commit, and push the tag `v<version>`. CI then attaches the packed package to a GitHub release, whose
notes are the messages of the commits since the one before. So a message says what changes for applications.

[DESIGN-STATUS.md](DESIGN-STATUS.md) tracks what of the interface is settled and why.

## License

[MIT](LICENSE)
