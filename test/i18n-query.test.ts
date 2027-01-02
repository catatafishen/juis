import {test} from "node:test";
import assert from "node:assert/strict";
import {effect, onMisuse, signal} from "../src/core/signals.ts";
import {language, lexicon} from "../src/i18n/i18n.ts";
import {onLoadFailure} from "../src/data/failures.ts";
import {asc, countDistinct, type Entity, Model, type Order, type Ref} from "../src/data/model.ts";
import {Query} from "../src/data/query.ts";
import {ApiError} from "./rest.ts";

const t = lexicon({
    en: {edit: "Edit", editorCard: {submit: "Save"}, rows: "Export ${count|numberFormat} rows of ${list.name}"},
    "sv-FI": {edit: "Ändra", editorCard: {submit: "Spara"}, rows: "Exportera ${count|numberFormat} rader"},
});

test("a phrase follows the language, also by its first two letters, and falls back to English", () => {
    language.value = "sv-FI";
    assert.equal(t("editorCard.submit"), "Spara");
    language.value = "sv-SE";
    assert.equal(t("edit"), "Ändra");
    language.value = "de-DE";
    assert.equal(t("edit"), "Edit");
});

test("the text of the nearest language is shown: the same one, without the country, of another country, English, the first", () => {
    const of = (tags: string[]) => lexicon(Object.fromEntries(tags.map(tag => [tag, {hello: tag}])));
    const shown = (wanted: string, ...tags: string[]) => {
        language.value = wanted;
        return of(tags)("hello");
    };
    assert.equal(shown("pt-PT", "en", "pt-BR", "pt-PT"), "pt-PT");
    assert.equal(shown("pt-PT", "en", "pt-BR", "pt"), "pt");
    assert.equal(shown("pt-PT", "en", "pt-BR"), "pt-BR");
    assert.equal(shown("zh-Hant-TW", "zh", "zh-Hant"), "zh-Hant");
    assert.equal(shown("de", "sv", "en-GB"), "en-GB");
    assert.equal(shown("de", "sv", "fi"), "sv");
    language.value = "en";
});

test("a language that is written in another way is an error that says how it is written", () => {
    assert.throws(() => lexicon({"en": {hello: "Hello"}, "sv_FI": {hello: "Hej"}}), /"sv_FI" is not how a language is written.*"sv-FI"/);
    const greeting = lexicon({en: {hello: "Hello"}});
    language.value = "sv_FI";
    assert.throws(() => greeting("hello"), /"sv_FI" is not how/);
    language.value = "en";
});

test("a language is the same one in whatever capitals it is written", () => {
    for (const [wanted, tag, other] of [["sv-fi", "sv-FI", "sv"], ["sv-FI", "sv-fi", "sv"], ["SV-FI", "sv", "sv-SE"], ["ZH-HANT-TW", "zh-Hant", "zh"]] as const) {
        language.value = wanted;
        assert.equal(lexicon({en: {hello: "Hello"}, [other]: {hello: "other"}, [tag]: {hello: "here"}})("hello"), "here", `${wanted} of ${tag}`);
    }
    language.value = "en";
});

test("a language of the browser that is none, as where the system has no language, is passed over", async () => {
    const before = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
    const languageWith = async (...languages: string[]): Promise<string> => {
        Object.defineProperty(globalThis, "navigator", {configurable: true, value: {languages}});
        // A module of another address is read anew
        const address = `../src/i18n/i18n.ts?languages=${languages.join()}`;
        return ((await import(address)) as {language: typeof language}).language.peek();
    };
    try {
        assert.equal(await languageWith("en-US@posix", "sv-FI"), "sv-FI");
        assert.equal(await languageWith("en-US@posix"), "en");
        assert.equal(await languageWith("sv-FI", "en"), "sv-FI");
    } finally {
        Object.defineProperty(globalThis, "navigator", before);
    }
});

test("a phrase that one language lacks is no key, and is shown in English when it is asked for all the same", () => {
    const [english, swedish] = [{open: "Open", close: "Close"}, {open: "Öppna"}];
    const partly = lexicon({en: english, "sv-FI": swedish});
    language.value = "sv-FI";
    assert.equal(partly("open"), "Öppna");
    // @ts-expect-error Swedish has no such phrase
    assert.throws(() => partly("close"), /The phrase close is missing in sv-FI/);
    onMisuse(() => undefined);
    try {
        // @ts-expect-error Swedish has no such phrase
        assert.equal(partly("close"), "Close");
    } finally {
        onMisuse(problem => {
            throw problem;
        });
    }
});

test("values are filled in and formatted", () => {
    language.value = "en";
    assert.equal(t("rows", {count: 12345, list: {name: "bills"}}), "Export 12,345 rows of bills");
});

test("a day without a time is written as that day in every time zone, and as its options say", () => {
    language.value = "en";
    const days = lexicon({en: {due: "Due ${day|dateFormat}"}});
    const timeZone = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
        assert.equal(days("due", {day: "2026-03-01"}), "Due March 1, 2026");
        assert.equal(days("due", {day: "2026-03-01", dateFormatOptions: {dateStyle: "short"}}), "Due 3/1/26");
    } finally {
        process.env.TZ = timeZone;
    }
});

test("a text read in an effect is translated again when the language changes", () => {
    language.value = "en";
    const seen: string[] = [];
    effect(() => void seen.push(t("edit")));
    language.value = "sv-FI";
    assert.deepEqual(seen, ["Edit", "Ändra"]);
});

interface Stock extends Entity {
    name: string | null;
}

const Stock = new Model<Stock>("Stock", "stocks", {name: "string"});
const tick = () => new Promise(resolve => setTimeout(resolve));

test("a query fetches again when its options change or an entity is created, and keeps the latest answer", async () => {
    const requests: string[] = [];
    globalThis.fetch = (url, init) => {
        const order = (init!.headers as Headers).get("order-by")!;
        requests.push(`${init!.method} ${String(url)} ${order}`);
        const body = init!.method === "POST"
            ? {data: {id: 3, name: "New"}}
            : {data: [{id: order === "name" ? 1 : 2, name: order}], metadata: {totalCount: 1}};
        return Promise.resolve(new Response(JSON.stringify(body)));
    };
    const orderBy = signal<Order<Stock>>(asc(Stock.fields.name));
    const query = Query.fetchedByCaller(Stock, () => ({orderBy: [orderBy.value]}));
    assert.throws(() => query.reload(), /no effect fetches/);
    effect(() => query.fetch());
    orderBy.value = asc(Stock.fields.id);
    await tick();
    assert.deepEqual(query.rows.value.map(stock => stock.id), [2]);
    assert.equal(query.loading.value, false);
    await Stock.create({name: "New"}).save();
    await tick();
    assert.deepEqual(requests, ["GET /api/stocks name", "GET /api/stocks id", "POST /api/stocks null", "GET /api/stocks id"]);
});

test("a change to an entity fetches a query with aggregates again, and leaves a plain list as it is", async () => {
    const requests: string[] = [];
    globalThis.fetch = (_, init) => {
        requests.push(`${init!.method} ${(init!.headers as Headers).has("aggregations") ? "numbers" : "rows"}`);
        const body = init!.method === "PATCH" ? {data: {id: 1, name: "Renamed"}} : {
            data: [{id: 1, name: "Old"}],
            metadata: {totalCount: 1}
        };
        return Promise.resolve(new Response(JSON.stringify(body)));
    };
    const [list] = [{}, {aggregates: [countDistinct(Stock.id)]}].map(options => new Query(Stock, () => options, {effect}));
    await tick();
    const stock = list!.rows.value[0]!;
    stock.name = "Renamed";
    await stock.save();
    await tick();
    assert.deepEqual(requests, ["GET rows", "GET numbers", "PATCH rows", "GET numbers"]);
});

test("an answer that arrives after the options are gone is dropped, and the query is not loading then", async () => {
    let answer!: (response: Response) => void;
    globalThis.fetch = () => new Promise(resolve => answer = resolve);
    const isWanted = signal(true);
    const query = new Query(Stock, () => isWanted.value ? {} : undefined, {effect});
    await tick();
    assert.equal(query.loading.value, true);
    isWanted.value = false;
    assert.equal(query.loading.value, false);
    answer(new Response(JSON.stringify({data: [{id: 9, name: "Late"}], metadata: {totalCount: 1}})));
    await tick();
    assert.deepEqual(query.rows.value, []);
});

test("a load that fails with nobody waiting for it is told to the application, once for each request", async () => {
    interface Shelf extends Entity {
        stock: Ref<Stock> | null;
    }

    const Shelf = new Model<Shelf>("Shelf", "shelves", {stock: {to: "Stock"}});
    const failures: string[] = [];
    onLoadFailure((error, what) => failures.push(`${what}: ${error instanceof ApiError ? error.status : "?"}`));
    globalThis.fetch = () => Promise.resolve(new Response("{}", {status: 500}));
    const query = new Query(Stock, () => ({}), {effect});
    await tick();
    assert.ok(query.error.value instanceof ApiError);
    assert.deepEqual(failures, ["the list of Stock: 500"]);

    const shelves = [{id: 1, stock: 71}, {id: 2, stock: 72}].map(json => Shelf.ingest(json));
    const reading = effect(() => shelves.map(shelf => shelf.stock?.loaded?.name));
    await tick();
    assert.deepEqual(failures, ["the list of Stock: 500", "Stock 71: 500"]);
    reading.dispose();
    onLoadFailure((error, what) => console.error(`Could not load ${what}`, error));
});

test("a list is fetched from the path it is given instead of the one of the model", async () => {
    const urls: string[] = [];
    globalThis.fetch = url => {
        urls.push(String(url));
        return Promise.resolve(new Response(JSON.stringify({data: [], metadata: {totalCount: 0}})));
    };
    await Stock.list({path: "stocks/of-app/7"});
    assert.deepEqual(urls, ["/api/stocks/of-app/7"]);
});

test("a value that is missing is left out of a phrase, and is no date and no 0", () => {
    language.value = "en";
    const missing = lexicon({en: {due: "Due ${day|dateFormat}", rows: "${count|numberFormat} rows"}});
    assert.equal(missing("due", {day: null}), "Due ");
    assert.equal(missing("rows", {count: undefined}), " rows");
    assert.equal(missing("rows", {count: 0}), "0 rows");
});

test("a language is another one when its code has three letters and only starts like one of two", () => {
    const greeting = lexicon({en: {hello: "Hello"}, "fi-FI": {hello: "Hei"}});
    language.value = "fil-PH";
    assert.equal(greeting("hello"), "Hello");
    language.value = "fi-SE";
    assert.equal(greeting("hello"), "Hei");
    language.value = "en";
});
