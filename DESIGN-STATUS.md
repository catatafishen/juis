# JuiS 2: what is settled and what is open

JuiS 2 was developed inside the repository of the first application that uses it. What that application builds on
top, such as its table view and editor card, is not part of JuiS.

This file tracks which parts of the interface are settled, and what has to be decided before the interface is
released. A change to something under "Settled" needs a reason that came up in use. Update this file
in the change that settles or reopens something.

## What the beta promises

JuiS 2 is a beta since 2.0.0-beta.0. An application names an exact release, so nothing changes under it.

**What stays as it is.** An application is mostly written with these. Most of them are in use in all three applications,
`ReadOnlyModel` and `Model.follow` in two, and presentation and texts in one. They are changed only
for an error that cannot be put right in another way, and the notes of the release then say what to write instead:

- signals, `Component`, `h`, `each`, `keyed`, `once` and the read rule;
- `Model` and `ReadOnlyModel`, their fields and filters, `Ref`, `Query` and `Model.follow`;
- `create`, `save`, `saveChange`, `delete` and actions, and the operations of an adapter;
- routes, links, and a view as `{title, content}`;
- `present` and what asks for it, and `lexicon`.

**What may still change before 2.0**, as it is only days old or in use in one application:

- what happens when a view is left and comes back: what an effect returned, `onShow`, `onLeave`, `reloadOnReturn`;
- where the page is scrolled to and what gets the focus: `isReady`, `currentHash`;
- how it is declared what a write changes: `basedOn`, `affectsListsOf`, `affects`;
- the OData adapter;
- what an adapter is told beside its operations: `any`, `pickedAt`, and `whole()` that is waited for.

**What has changed since**, against the first list. As the first beta had it, a line that somebody else had added was lost by
the next save: a list in the `changes` that an adapter gets is now what was done to it, and no longer all that is in it.

After that, everything was gone through that was as it was because the first application had it so, and not because it is
right for any. What went wrong in silence was an error to put right: a field that a list had left out was read as empty, and
could be saved as such; an id below zero was taken for a new entity; a delete set a field `deleted`; and JSON was merged one
level deep, so that a key inside was never taken away. The rest was a habit of that application: `like`, `count` and
`isInOrAny`, `sv_FI`, labels and messages that JuiS put together in the order that English and Swedish have, `_name` in a
path, and the example adapter, which spoke to its server. It is better done in a beta than left for good.

It becomes 2.0 when the three applications have been in normal use for some weeks without a change to one of these that
breaks them.

## Settled

Documented as they are when the documentation is written.

- **Signals**: `signal`, `computed`, `effect`, `batch`. A value is read through `.value`, and what reads it in an
  effect, a computed value or a function child runs again when it changes.
- **Components**: plain classes that own one DOM element, made with `h`. Function children and function props follow
  what they read. `each` and `keyed` for lists and for parts that are made again.
- **The read rule**: a view is built once. A value that can change is an error to read while a view is built, unless
  where it is followed or in `once`. It throws in development and tests, and an application may log it instead where
  its users are (`onMisuse`). `juis-check-reads` finds the same reads without opening a view.
- **The build vocabulary**: an author has `once` in a build and `untracked` in an effect. `once` gives values and
  refuses to give a view. A free `effect()` lives as long as the program and is an error while a view is built,
  where `component.effect()` is meant.
- **Leaving a view**: the router keeps it, and its effects wait. What an effect returned, it also runs when its view is
  left, and the effect then runs again when the view is shown. Before, it only waited, and what it had done to the page
  around it stayed there on the next one. Two applications had to put a free `effect` into `onShow` for that, and one
  had undone it in `onDestroy`, which for a routed view hardly ever runs. Most effects return nothing and only wait, as
  before. `onShow` runs once each time and follows nothing, so the read rule holds in it. It was weighed whether it
  should follow what it reads, as an effect does. Of the sixteen in the applications one read anything, and that one
  would have broken, as it does something once. Held to the rule, it can still be made to follow later. `reloadOnReturn`
  is an option of `Query` and `Model.follow` and not the default, as most of what is shown is changed only from here, and
  a page with ten lists would ask for them all at each return.
- **The public surface**: the entry points `juis/core`, `juis/ui`, `juis/data`, `juis/present`, `juis/i18n` and
  `juis/adapters/odata`,
  and nothing else can be imported. Reactive primitives are made by factories and their classes are types only;
  `Component`, `Model`, `Query` and `Action` are classes. `isNull`/`notNull` ask whether a field has a value, and
  `eq`/`ne` take no `null`. Filters are combined with `every`/`some`. Around a field with a view, `withView`,
  `fieldIn`, `fieldViewOf` and the types `AnyField` and `Viewed` are public.
- **Router**: a route is the whole of its address, unless its pattern ends in `/*`. The parameters of a pattern are
  typed. A view that is left is kept and shown again, never destroyed for being old, unless its route says `{keep: false}`.
  Only whole routes say that, and not how many views are kept: which one goes would depend on what else the user has opened. A view is `{title, content}`: the
  title is required, and the routers join those of nested views. The router moves the focus, and scrolls to the element
  that an address names, which it waits for until the view says that it is ready (`isReady`). There is one router for
  each view, and a nested one takes the context of its view. The shown view cannot be asked for from outside, since
  what is outside would then depend on what the view happens to be: it follows the address, with `isAt` and `paramsOf`.
- **Events and actions**: typed event tokens (`eventType`), `Action` for what runs on a click and may fail.
- **Data**: a model for everything that the server sends and that has an id, stored or worked out, with a schema that is
  generated from the server. An id is a number, or a text where the model says so. One object per entity, one object per field, `Ref<T>` for
  a reference that may not be loaded, save scoping (`save({only})`), filters as typed functions, `Query` as a list
  that follows its options. A `Query` takes its owner, whose effect fetches it, or is made with
  `Query.fetchedByCaller(...)`; `reload()` on one that no effect fetches is misuse. `Query.isAnswered` tells an empty list
  from one that is not here yet. The wire protocol of the server is not changed for JuiS.
- **One entity that is shown**: `Model.follow(() => id, owner)`, by the rules of a `Query`. Its `value` is never the
  entity of an earlier id, nor one that the server no longer has.
- **What is only read**: a `ReadOnlyModel` of a `ReadOnlyEntity`. It is a class of its own, which `Model` extends, and
  not an option of `Model`, so that `save` and `create` are not there to be called and an option cannot say otherwise
  than the type. Its fields have to be `readonly`, and `basedOn` has no default: left out, it would only show as a page
  that is out of date. A `Model` may leave it out, since most of what is written is stored as it is. `basedOn` takes models and not names, so that a wrong one does not compile.
- **What the user does** is a create, a change, a delete or an action of a model. `readOnly(...)` and `setOnCreate(...)` go
  around the declaration of a field, and have to agree with `readonly` in the interface. An action is a function made by
  `Model.action(name)` and no method of the entity, whose names are those of its fields. It answers with the entity, or
  with one of another model, and never with plain data. The documentation names the design to avoid, as its own words
  about "commands" once led to it: only read-only models, and an endpoint for each thing that can be done.
- **A save that fails**: `save()` keeps what was changed, and `saveChange(it => …)` takes back what its function set. It is
  the caller that knows which is meant, a form or a decision at once, and neither the model nor the adapter, so it is no
  setting of those. It is no option of `save` either: that would need `only` to be right as well. A function and not an
  object of values, so that it covers what is owned and the compiler sees a `readonly` field.
- **What is not here of an entity** is not empty. A row of a list, of a reference or of an answer to a write may leave fields
  out, and only an answer to `get` has all that there is. A read that is followed has the rest fetched, and another one is
  misuse, as with `loaded`. It was weighed to have the application say which fields a list leaves out. That would be one
  more thing to keep the same as the server, and what has come is known anyway.
- **What changed on the server**: `Model.changed(names)` is the one way to say it, by a push, a poll or a request of the
  application's own. With the id of the entity it is fetched again wherever it is reached from, if it is here. A name that no model has is no error, as servers have more than a frontend shows. It is not for after a
  write through a model: what that changes is declared, with `basedOn`, or with `affectsListsOf` for the lists of the
  model itself, for two models that change each other and for what would follow a model that is based on much. That and
  `affects` are on `ReadOnlyModel`, as an action on what is only read is a write too. The first application had it in 13
  places that write, and one that was forgotten, while every `basedOn` was empty: the example in the skill was the one
  with `[]`.
- **Presentation**: `present(Model, …)` is the one place where a model says how it is shown.
- **Texts**: `lexicon(...)` with typed phrase keys. Only a phrase that every language has is a key, which the types
  see to. Languages are BCP 47 tags, as `Intl`, browsers and the `lang` of a page have them, and another way of writing one is
  an error. A language that is missing gives the same one without the country, of another country, English, or the first.
  JuiS puts no phrases together: the label of a path and what is wrong with a value are for the application to word.
- **Misuse**: one switch, `onMisuse(report)`, for what is written against a rule that only shows while the program
  runs. It throws unless the application asks for something else, as logging where the users are. Under it: a value
  that can change read while a view is built, `once` that gives a view, a free `effect` in a build, a component
  that is made in a `computed`, which nothing would destroy, `reload()` on a query that nothing fetches, a model that is
  shown without being presented, a field that is shown without a label, and a phrase that the current language lacks
  (shown in English then).
- **Names of fields**: a name that is written in the code is checked by the compiler, in `Model.fields`, `fieldAt`
  and `fieldsAt`, and the type `FieldName<T>` is for what takes such names. A name that comes from the settings goes
  to `findField`/`findFields`, which leave out what the model does not have and tell `onUnknownField`. `isLabelled`
  asks whether such a field can be shown under a label.
- **A model and its entity**: `new Model<T>(name, path, fields)` takes the declaration of every field of `T` and of
  nothing else, each of the kind that the type of the property asks for: a text as `"string"`, a `Date` as a date or
  a timestamp, an entity as `{to}`, a list of entities as `{to, many: true}`, anything else as JSON.
- **The read check**: `checkReads` reports each read with every call on one way from a build to it, and names every
  build that reaches it. It also reports a free `effect(…)` in a build or in what `onShow` starts.
- **The package**: `npm run build` in the package emits `dist` with `.js`, `.d.ts` and source maps, and the package
  ships `dist` and `src`. Each entry point gives the built file, and its source under the condition `juis-source`.
  The read check is the command `juis-check-reads`: it adds that condition to the program of the application, so it
  reads what JuiS does from the source while the application uses the built files, and it refuses to run where the
  source is missing. TypeScript 7 is an optional peer dependency, for the check. One repository and one package take
  the place of the three of the old JuiS (`juis-commons`, `juis-router`, `juis-components`). Until it is
  on npm, a tag makes CI attach the packed package to a GitHub release, which an application installs by its
  address.
- **The adapter**: JuiS makes no request and has no opinion of how a server is asked. The application gives one adapter,
  with `connect`, of six operations on models: `list`, `get`, `create`, `change`, `delete` and `upload`, of which one that
  only reads has the first two. Filters are a documented tree, values are written in one way, a missing entity is a row that is left
  out, and answers are checked where they come in. What only one server has, as reports and exports, is no operation: the
  application asks for it itself. A list says how it goes on by a count or by a cursor, and a
  query loads more by either. The adapter has to say what a field that is not in a row means. Options of an application are
  declared in `ListExtras` and `SaveExtras`. An adapter to copy is in `examples/rest`, with a server that its tests run
  against. It was that of the first application, whose headers were its own. It is now what one would write for JuiS: plain
  HTTP, a list narrowed by one header that any language can read (RFC 9651 with JSON in it), `QUERY` for what is too long,
  `ETag`, problems as RFC 9457, and nothing of a search in an address. An `Idempotency-Key` for writes is left out until it
  is more than a draft.
- **A change of a list** is what was added, changed and removed, in `changes` in the place of the list, with the order only
  when something was moved. It was the whole list, where one that was missing was to be removed, and so nothing told
  what the user had removed from what the page had not seen. Only the page knows that, so it has to say it. The words
  are those of OData and of any database, and not of one server. A server that only takes whole lists has `whole()`, which is
  waited for, as what is not here of the entity is fetched first. New
  ones have no key that an answer has to repeat: they are known by their order, and by their values beside those
  of others.
- **Ready-made adapters** are for published standards only, each an entry point of its own. OData is the first, as it is the
  one that says how a filter is written. JSON:API leaves filters, pages and totals to each server, so an adapter for it
  would need those from the application; it waits for an application that needs it, as PostgREST does.
- **Documentation**: the README has the mental model, an example of each part and the commands. The skill for
  coding agents (`skills/juis/SKILL.md`) has the rules and recipes, and ships with the package. The examples of
  both are in `test/docs`, where the type check reads them.
- **One application per page**: the adapter, the language, `presentDefaults`, `onMisuse` and `onUnknownField` are one per
  page.
- **Tooling**: esbuild to bundle, TypeScript for the type check only, tests on Node's test runner, few dependencies.

## Settled before the interface was documented

Each of these would have been a breaking change after a release.

1. **Proof of the read rule on the hard pages.** Done: every page of the first application is under the rule, and
   nothing turns it off for a page any more. What it showed is under "Notes from use".
2. **The build vocabulary.** Done, see "Settled".
3. **The public surface.** Done, see "Settled".
4. **Mistakes that pass in silence.** Done, see "Settled".
5. **`Model` checks its fields against the type of its entity.** Done, see "Settled".
6. **What assumed the repository of the application.** Done, see "Settled".
7. **Limits of `checkReads`.** Done: the report is whole, and the limits below are accepted, to be said in the
   documentation. Functions that are kept in the same option or hook are judged together, and an editor that is
   looked up by the kind of its field through a record is not followed. An object that is asked for no type
   (returned by the function of a `map` or a `once`, or in an array that is spread into another) is found by what it
   can be given as, so it is judged with every object of that shape. What the check lets through, the rule still
   catches when the view is built.

## Open

- **Files go to the server after the save**, in a request of their own. Whether one that fails leaves the save done is for
  the application to tell the user. To be looked at when an application has trouble with it.

## Next

Additions and internal work that break nothing.

- An action that says that it leaves its own entity as it is, as making an invoice for an application does. The entity and
  its lists are fetched again now, for nothing. One action of the applications would use it.

- The first release to npm, under a name that is free there: `juis` is taken.
- Optional generic components (table, form, entity page) as a separate entry point of the package.
- A helper that builds every view of an application without a browser, for a test that takes seconds.
- `data/model.ts` split along what it holds.

## Notes from use

What the conversion of the pages showed, for points 1 and 2.

- **A page that is laid out by settings keeps one `once`, around the layout and not around the page.** The ticket
  list, the board, the bill list and the production report read dozens of settings to decide their columns, tags and
  buttons. Following each would mean that every option of the table takes a function, and a change would rebuild
  what the user is working in. What works: a function that reads the settings and returns the layout, called in one
  `once` with a comment, and the table or the page built outside of it from the result
  (`new TableView(Ticket, once(() => layoutOf(...)))`). What is built from data, as rows, cards and forms, is then
  under the rule, which it was not while the whole page was read as opened. This is the pattern to document.
- **`once` takes a view that is made inside it out of the rule, with all it builds later.** So the view must be made
  outside the `once` and only its options inside. This is easy to get wrong, and nothing says so when it is: worth a
  check, or a `once` that refuses to return a component.
- **Texts and attributes follow without effort**: a function in the place of the value. The cost was a parameter
  type here and there that took a string and now takes `Reactive<string>`.
- **"Which entity an address stands for" is always `once`**: `once(() => settings.lists.find(by code))`. Every
  routed page with a code has it. A helper of the router or of the application could say it once.
- **The static check reports a read once, by where it is read**, so a page can come out clean while it still
  reaches a read that is reported under another page. The run in the browser found one such case. The check should
  report per page that reaches the read, or say that a finding stands for several.
- **Functions kept in the same option are judged together** (limit 7): one call of `isLabelled` while a view was
  built reported the label of every model.
- **The check and the run in the browser each found what the other missed.** The check did not follow a page that a
  route takes out of a module with several (`import(...).then(pages => ({default: pages.one}))`), nor a tab in an
  array that is spread into the tabs, so all product pages and most tabs passed it unread; the browser found them.
  With both followed, the check found two tabs that the browser never opens because the data has none: the work of
  a contact and the invoices of a user. Neither is enough alone, and the fixture of the check needs a case for each
  way an author hands a view on.
- **Structure that follows data takes `keyed` with the key handed to the builder**:
  `keyed(() => canEdit(ticket), editable => ticketView(context, ticket, !editable))`. The builder may not read the
  value again, so the key is the only way in, which reads well.
- **What a form or a card starts with is `once`**: which card is open first, what a new entity is filled with. These
  were the places where the rule first looked wrong and then turned out to ask a fair question.
- **A kit component can settle a kind of read for all its users.** The page with tabs of an entity decides its tabs
  in one `once`, and a row of a table decides once whether it is a heading. Pages then need no `once` of their own
  for that. Generic components in JuiS should do the same and say so in their documentation.
- **`once` that refuses a view found one on its first run**: the form that adds an option to a reference was made
  inside `once`, which hid a read of the type of the ticket in it. The check does not see such a read either, as the
  function comes out of the view of a field by a name (`const {above} = fieldViewOf(shown)`).
- **Almost every `once` is one of two kinds**: the layout by settings, or the entity of the address. `untracked`
  is left in a dozen places, all of them inside an effect, to do something there without following what it reads.
  That is the line to draw for point 2: `once` in a build, `untracked` in an effect.

