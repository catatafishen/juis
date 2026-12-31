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

1. **Import only from the five entry points**: `juis/core`, `juis/ui`, `juis/data`, `juis/present`, `juis/i18n`.
2. **While a view is built, never read a value that can change outside a function that follows it.** Values that
   can change: a signal's `.value`, a field of an entity (`bill.number`), `ref.loaded`, `query.rows.value`, a
   phrase of a lexicon, a label (`labelOf`). Hand a function instead:
   - text or children: `h("span", () => bill.number)`
   - attributes, classes, styles: `{disabled: () => !bill.paid, class: {"is-active": () => tab.value === "a"}}`

   The address is such a value too. A routed view is built once and kept, and is shown again under another
   address: read `rest()` and `currentQuery.value.get("tab")` in a function, and never `location.search` or
   `location.pathname`, which nothing follows.
3. **`once(() => …)` means "as it is now, on purpose".** Use it where a stale value is what is meant: which entity
   an address stands for, the layout that configuration decides, what a form starts with. Do not use it to silence
   the error; ask first whether the place should follow the value.
4. **`once` returns values, never a view.** Read the options in `once`, build the view outside:
   `new Table(model, once(() => columnsOf(settings)))`.
5. **Effects of a view are `component.effect(…)`**, never the free `effect(…)`. Inside an effect, `untracked(() =>
   …)` does something without following what it reads.
6. **Structure that depends on a value takes `keyed`; a list takes `each`.** The builder gets the key as its
   argument and must not read the value again. A plain function child that builds components is rebuilt whenever
   anything it read changes, including everything read while building them, so use it for text and for choosing
   between components that already exist. `keyed`, `each` and the options of a `Query` take a function only; an
   attribute, a label or the address of a `link` takes a plain value or a function (`Reactive<T>`).
7. **A `Query` takes its owner**, the component that shows the list: `new Query(Model, () => options, owner)`.
   `Query.fetchedByCaller(…)` is only for a caller that calls `fetch()` in an effect of its own. A fetch of a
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
    a quote, a summary. The id may be that of something else, or a text (`Entity<string>` with `id: "string"`). Do not
    fetch such data with `api.request` into a signal, and do not write a class that fetches and keeps it: if a `Query`,
    `Model.fetch` and `Model.revision` do not seem to be enough, that is a finding for JuiS and not a reason to go
    round it. When you add an endpoint, give each row an `id` and serve a list at the path and one at `<path>/<id>`.
    `api.request` is for commands, and for an answer to one question that nobody else will ask.
13. **What a row refers to is a `Ref`**, not a number that the view looks up.

## When JuiS throws

| The message says                                 | What to do                                                                 |
|--------------------------------------------------|----------------------------------------------------------------------------|
| a value was read while a view was built          | Rule 2: make the place a function. Rule 3 only when stale is what is meant |
| `once(...)` gave a view                          | Rule 4: build the view outside of `once`                                   |
| `effect(...)` was called while a view was built  | Rule 5: `component.effect(…)`                                              |
| `reload()` on a query that no effect fetches     | Rule 7: give the query its owner                                           |
| a model is shown but was never presented         | Rule 9: import the module that presents it, or `present(Model, {})`        |
| a field is shown under its name                  | Rule 9: give it a label; `isLabelled(field)` for fields from configuration |
| a phrase is missing in a language                | Rule 10                                                                    |
| a destroyed component cannot be added            | A function child destroyed what it made. Use `keyed`/`each` (rule 6)       |
| an id is of another kind than declared           | `Entity<string>` and `id: "string"`, or a number from the server           |
| an entity is not loaded, and `loaded` was read   | The code runs once: `await ref.loadIfNeeded()` or `await loadAndRead(…)`   |

## Recipes

A page that loads the entity of its address:

```ts
export default function billPage({params}: RouteContext<"/bills/:id">): Component {
    const bill = signal<Bill | undefined>(undefined);
    const page = h("section", keyed(() => bill.value, loaded => loaded ? billView(loaded) : h("p", "Loading…")));
    Bill.fetch(Number(params.id)).then(loaded => bill.value = loaded);
    return page;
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

Something that the server works out, and that is only read. It is a model like any other:

```ts
interface ExchangeRate extends Entity<string> {
    readonly rate: number;
    readonly history: readonly { day: string; rate: number }[];
}

const ExchangeRate = new Model<ExchangeRate>("ExchangeRate", "exchange-rates", {
    id: "string",
    rate: "number",
    history: "json",
});

const rates = new Query(ExchangeRate, () => ({}), list);
// Where the application is told that rates may be others now. Every query of them that is shown fetches again
ExchangeRate.revision.update(count => count + 1);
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

Something that must stop when the view is left or ends:

```ts
component.onLeave(() => camera.stop());
component.onDestroy(() => socket.close());
```

## Before finishing

Run the type check, the tests, and the read check, which finds rule 2 in every view without opening it:

```sh
npx juis-check-reads tsconfig.json
```

A view that the check passes can still throw when it is opened, so open what was changed, or build it in a test.
