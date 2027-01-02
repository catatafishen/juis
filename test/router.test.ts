import "./dom.ts";
import {afterEach, test} from "node:test";
import assert from "node:assert/strict";
import {onMisuse, signal} from "../src/core/signals.ts";
import {type Adapter, connect, type Entity, Model, onLoadFailure, Query} from "../src/data.ts";
import {type Child, Component, each, h} from "../src/ui/component.ts";
import {
    currentHash,
    currentPath,
    currentQuery,
    isAt,
    lazyRoute,
    link,
    navigate,
    type RootRouterOptions,
    route,
    type RoutedView,
    router,
    startRouting,
} from "../src/ui/router.ts";

Object.assign(globalThis, {
    addEventListener: () => undefined,
    scrollTo: () => undefined,
});

const view = (title: RoutedView["title"], ...content: Child[]): RoutedView => ({title, content: h("p", ...content)});
const pages: RootRouterOptions = {
    name: "App",
    notFound: path => view("Not found", `not found: ${path}`),
    loading: () => h("p", "loading"),
    error: () => view("Error", "error"),
};
const tick = () => new Promise(resolve => setTimeout(resolve));
const text = (component: Component) => component.el.textContent;

/** Elements are not given to assert.equal, which would print the whole document when they differ. */
const same = (actual: unknown, expected: unknown) => assert.ok(actual === expected, "another element");

let mounted: Component[] = [];
const show = (...children: Child[]) => {
    const component = Component.mount(h("div", ...children), document.body);
    mounted.push(component);
    return component;
};
const focused = () => document.activeElement?.textContent;

afterEach(async () => {
    mounted.forEach(component => component.destroy());
    mounted = [];
    await tick();
    onMisuse(problem => {
        throw problem;
    });
    startRouting();
    navigate("/");
});

test("the view of the first matching route is shown and gets the parameters of its pattern", () => {
    const shown = show(router([
        route("/stocks/:stockCode", ({params, path}) => view(null, `stock ${params.stockCode} at ${path}`)),
        route("/stocks", () => view(null, "stock list")),
    ], pages));
    navigate("/stocks");
    assert.equal(text(shown), "stock list");
    navigate("/stocks/main-hall");
    assert.equal(text(shown), "stock main-hall at /stocks/main-hall");
    navigate("/bills");
    assert.equal(text(shown), "not found: /bills");
    // A pattern is the whole of an address, unless it ends in /*
    navigate("/stocks/main-hall/shelves");
    assert.equal(text(shown), "not found: /stocks/main-hall/shelves");
    navigate("/stocks/main-hall/");
    assert.equal(text(shown), "stock main-hall at /stocks/main-hall");
});

test("routing that is started again listens to the address bar once", () => {
    const listeners = new Set<unknown>();
    Object.assign(globalThis, {addEventListener: (_type: string, listener: unknown) => listeners.add(listener)});
    startRouting();
    startRouting();
    assert.equal(listeners.size, 1);
    Object.assign(globalThis, {addEventListener: () => undefined});
});

test("an address is the same one however it is written, and one with a stray percent sign is an address too", () => {
    let built = 0;
    const shown = show(router([
        route("/köp", () => view(null, "buy")),
        route("/c/:name", ({params}) => {
            built++;
            return view(null, `customer ${params.name}`);
        }),
    ], pages));
    navigate("/köp");
    assert.equal(text(shown), "buy");
    assert.equal(currentPath.value, "/köp");
    assert.ok(isAt("/köp"));
    // As when the page is loaded again or the user comes back: the address bar has the letter escaped
    startRouting();
    assert.equal(text(shown), "buy");
    navigate("/c/Åke");
    startRouting();
    navigate("/c/%C3%85ke");
    assert.deepEqual([text(shown), built], ["customer Åke", 1]);
    navigate("/c/Ada Smith");
    assert.ok(isAt("/c/Ada Smith"));
    startRouting();
    assert.deepEqual([currentPath.value, text(shown), isAt("/c/Ada Smith")], ["/c/Ada Smith", "customer Ada Smith", true]);
    navigate("/c/a%2Fb");
    assert.equal(text(shown), "customer a/b");
    navigate("/c/100%");
    assert.equal(text(shown), "customer 100%");
});

test("the page is scrolled to its top for another address, and not for one that is replaced on the same page", () => {
    let scrolls = 0;
    Object.assign(globalThis, {scrollTo: () => scrolls++});
    navigate("/q");
    assert.equal(scrolls, 1);
    navigate("/q?text=a", {replace: true});
    navigate("/q#end", {replace: true});
    assert.equal(scrolls, 1);
    navigate("/q?text=b");
    assert.equal(scrolls, 2);
    navigate("/köp/a b", {replace: true});
    assert.equal(scrolls, 3);
    // The same path, though the address bar has it escaped
    navigate("/köp/a b?text=a", {replace: true});
    assert.equal(scrolls, 3);
    Object.assign(globalThis, {scrollTo: () => undefined});
});

test("an address that is shown already gets no second place in the history", () => {
    show(link("/q?text=a", "a"), router([route("/q", () => view(null, "q"))], pages));
    const scrolls: number[] = [];
    navigate("/q?text=a");
    const places = history.length;
    Object.assign(globalThis, {scrollTo: () => scrolls.push(history.length)});
    document.querySelector("a")!.click();
    navigate("/q?text=a");
    // It is shown from its top again, as a browser does
    assert.deepEqual(scrolls, [places, places]);
    navigate("/q?text=b");
    assert.equal(history.length, places + 1);
    Object.assign(globalThis, {scrollTo: () => undefined});
});

/** Notes the id of each element that the page is scrolled to, and "top". */
const scrolling = () => {
    const seen: string[] = [];
    Object.assign(globalThis, {scrollTo: () => seen.push("top")});
    window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
        seen.push(this.id);
    };
    return () => seen.splice(0);
};

test("an address that names an element is shown from it, with the focus there", async () => {
    const scrolled = scrolling();
    const settings = () => ({title: "Settings", content: h("div", h("h1", "settings"), h("h2", {id: "köp"}, "storage"), h("h2", {id: "b"}, "devices"))});
    show(h("h2", {id: "outside"}), router([route("/", () => view(null, "home")), route("/settings", settings)], pages));
    await tick();
    navigate("/settings#köp");
    await tick();
    assert.deepEqual([scrolled(), focused()], [["top", "köp"], "storage"]);
    // On the same page too, and again when it is asked for again
    navigate("/settings#b");
    await tick();
    navigate("/settings#b");
    await tick();
    assert.deepEqual([scrolled(), focused()], [["top", "b", "top", "b"], "devices"]);
    // One that is not there leaves the page at its top, and is not waited for
    navigate("/settings#none");
    await tick();
    show(h("p", {id: "none"}));
    navigate("/settings?a=1", {replace: true});
    await tick();
    assert.deepEqual(scrolled(), ["top"]);
    // What only changes the address of the page leaves it where it is
    navigate("/settings?a=2#b", {replace: true});
    await tick();
    assert.deepEqual([scrolled(), location.hash], [[], "#b"]);
    navigate("/");
    await tick();
    assert.deepEqual([scrolled(), focused()], [["top"], "home"]);
    Object.assign(globalThis, {scrollTo: () => undefined});
});

test("an element that the address names is waited for until the view is there and its title is known", async () => {
    const scrolled = scrolling();
    let load = (_module: { default: () => RoutedView }): void => undefined;
    const name = signal<string | undefined>(undefined);
    show(router([
        // With an element of the same id, which is not the one that is meant
        route("/", () => view(null, h("i", {id: "storage"}))),
        lazyRoute("/slow", () => new Promise(resolve => load = resolve)),
    ], pages));
    await tick();
    navigate("/slow#storage");
    await tick();
    assert.deepEqual(scrolled(), ["top"]);
    // The page takes what it was asked for out of its address meanwhile
    navigate("/slow?asked=1#storage", {replace: true});
    load({default: () => ({title: () => name.value, content: h("div", h("h1", "slow"), () => name.value ? h("p", {id: "storage"}, "storage") : null)})});
    await tick();
    assert.deepEqual(scrolled(), []);
    name.value = "Ada";
    await tick();
    assert.deepEqual([scrolled(), focused()], [["storage"], "storage"]);
    name.value = "Ada Smith";
    await tick();
    assert.deepEqual(scrolled(), []);
    Object.assign(globalThis, {scrollTo: () => undefined});
});

test("a view that is not ready has its title and the focus, and only the element that the address names is waited for", async () => {
    const scrolled = scrolling();
    const isHere = signal(false);
    const list = () => ({
        title: "List", isReady: () => isHere.value,
        content: h("div", h("h1", "the list"), () => isHere.value ? h("p", {id: "tax"}, "tax") : null),
    });
    show(router([route("/", () => view(null, "home")), route("/list", list)], pages));
    await tick();
    navigate("/list");
    await tick();
    assert.deepEqual([document.title, focused(), scrolled()], ["List · App", "the list", ["top"]]);
    navigate("/");
    await tick();
    scrolled();
    navigate("/list#tax");
    await tick();
    assert.deepEqual([document.title, scrolled()], ["List · App", ["top"]]);
    same(document.activeElement, document.body);
    isHere.value = true;
    await tick();
    assert.deepEqual([focused(), scrolled()], ["tax", ["tax"]]);

    // When all is there and it is not among it, the focus goes where it goes otherwise
    navigate("/");
    isHere.value = false;
    await tick();
    navigate("/list#none");
    await tick();
    isHere.value = true;
    await tick();
    assert.deepEqual([focused(), scrolled()], ["the list", ["top", "top"]]);
    Object.assign(globalThis, {scrollTo: () => undefined});
});

test("a view that is ready when its query is done goes to the element in the list, and to its heading if the fetch fails", async () => {
    interface Tax extends Entity {
        name: string | null;
    }

    const Tax = new Model<Tax>("Tax", "taxes", {name: "string"});
    const answers: ((isFine: boolean) => void)[] = [];
    connect({
        absentFields: "empty",
        list: () => new Promise((resolve, reject) => answers.push(isFine => isFine
            ? resolve({rows: [{id: 7, name: "income"}], total: 1}) : reject(new Error("offline")))),
    } as Partial<Adapter> as Adapter);
    onLoadFailure(() => undefined);
    const taxes = () => {
        const content = h("div", h("h1", "taxes"));
        const query = new Query(Tax, () => ({}), content);
        content.add(each(() => query.rows.value, tax => h("p", {id: `tax-${tax.id}`}, () => tax.name)));
        return {title: "Taxes", isReady: () => !query.loading.value, content};
    };
    for (const [path, isFine, expected] of [["/fine", true, "income"], ["/failing", false, "taxes"]] as const) {
        const scrolled = scrolling();
        show(router([route("/", () => view(null, "home")), route(path, taxes)], pages));
        await tick();
        navigate(`${path}#tax-7`);
        await tick();
        assert.deepEqual(scrolled(), ["top"]);
        same(document.activeElement, document.body);
        answers.shift()!(isFine);
        await tick();
        assert.deepEqual([focused(), scrolled()], [expected, isFine ? ["tax-7"] : []]);
        mounted.pop()!.destroy();
        navigate("/");
    }
    Object.assign(globalThis, {scrollTo: () => undefined});
});

test("a view follows what the address names, and may open what that is in before the page is scrolled to it", async () => {
    const scrolled = scrolling();
    const filter = signal("some");
    show(router([route("/", () => view(null, "home")), route("/list", () => {
        const content = h("div", () => filter.value === "all" ? h("p", {id: "köp", class: {"is-wanted": () => currentHash.value === "köp"}}, "buy") : null);
        content.effect(() => {
            if (currentHash.value) {
                filter.value = "all";
            }
        });
        return {title: "List", content};
    })], pages));
    navigate("/list");
    await tick();
    assert.deepEqual([currentHash.value, filter.value], ["", "some"]);
    scrolled();
    navigate("/list#köp");
    await tick();
    assert.deepEqual([currentHash.value, scrolled(), document.querySelector(".is-wanted")?.textContent], ["köp", ["top", "köp"], "buy"]);
    navigate("/list?a=1", {replace: true});
    assert.deepEqual([currentHash.value, document.querySelector(".is-wanted")], ["", null]);

    // As the browser tells of a plain link to a part of the page, and of going back to one
    let moved = (): void => undefined;
    Object.assign(globalThis, {addEventListener: (_type: string, listener: () => void) => moved = listener});
    startRouting();
    history.pushState(null, "", "/list#k%C3%B6p");
    moved();
    assert.equal(currentHash.value, "köp");
    Object.assign(globalThis, {addEventListener: () => undefined, scrollTo: () => undefined});
});

test("the first page is shown from the element that its address names, and the focus stays where it is", async () => {
    const scrolled = scrolling();
    history.replaceState(null, "", "/settings#storage");
    startRouting();
    show(router([route("/settings", () => ({title: null, content: h("div", h("p", {id: "storage"}, "storage"))}))], pages));
    await tick();
    assert.deepEqual(scrolled(), ["storage"]);
    same(document.activeElement, document.body);
    Object.assign(globalThis, {scrollTo: () => undefined});
});

test("a page that is replaced by another one is shown from its top, once the other one is there", () => {
    const shownAt: (string | null)[] = [];
    const shown = show(router([
        route("/", () => view(null, "books")),
        route("/books/:id", ({params}) => view(null, `book ${params.id}`)),
    ], pages));
    navigate("/books/7");
    Object.assign(globalThis, {scrollTo: () => shownAt.push(text(shown))});
    // As after deleting the book
    navigate("/", {replace: true});
    assert.deepEqual(shownAt, ["books"]);
    Object.assign(globalThis, {scrollTo: () => undefined});
});

test("a click that is the browser's or that a listener prevented does not change the page", () => {
    const click = (anchor: Component<HTMLAnchorElement>) => {
        show(anchor);
        const event = new window.MouseEvent("click", {bubbles: true, cancelable: true, button: 0});
        anchor.el.dispatchEvent(event);
        return [currentPath.value, event.defaultPrevented];
    };
    navigate("/");
    assert.deepEqual(click(link("/a", {target: "_blank"}, "a")), ["/", false]);
    assert.deepEqual(click(link("/a", {download: true}, "a")), ["/", false]);
    assert.deepEqual(click(link("/a", {onclick: event => event.preventDefault()}, "a")), ["/", true]);
    assert.deepEqual(click(link("/a", {target: "_self"}, "a")), ["/a", true]);
});

test("a kept view follows the query of the address, which is no part of the path", () => {
    const pagesShown = router([
        route("/q", () => view(null, () => `tab ${currentQuery.value.get("tab") ?? "none"}`)),
    ], pages);
    show(pagesShown);
    navigate("/q?tab=one#top");
    assert.equal(currentPath.value, "/q");
    const shown = pagesShown.el.firstElementChild;
    assert.equal(text(pagesShown), "tab one");
    navigate("/q?tab=two");
    assert.equal(text(pagesShown), "tab two");
    same(pagesShown.el.firstElementChild, shown);
    navigate("/q");
    assert.equal(text(pagesShown), "tab none");
});

test("a view is kept, so going back shows the same component", () => {
    const shown = router([
        route("/a", () => ({title: "A", content: h("input")})),
        route("/b", () => view("B", "b")),
    ], pages);
    show(shown);
    navigate("/a");
    const input = shown.el.firstElementChild as HTMLInputElement;
    input.value = "typed";
    navigate("/b");
    assert.equal(document.title, "B · App");
    navigate("/a");
    same(shown.el.firstElementChild, input);
    assert.equal(input.value, "typed");
    assert.equal(document.title, "A · App");
});

test("a route and the one for what is under it have a view each, though both match the same part of the address", () => {
    const shown = show(router([
        route("/c", () => view(null, "list")),
        route("/c/*", ({rest}) => view(null, () => `under ${rest()}`)),
    ], pages));
    navigate("/c");
    assert.equal(text(shown), "list");
    navigate("/c/x");
    assert.equal(text(shown), "under /x");
    navigate("/c");
    assert.equal(text(shown), "list");
});

test("a router inside a view matches what the outer route left over, and shows what the outer one does where there is no view", () => {
    const shown = show(router([
        route("/:appCode/*", app => view(app.params.appCode, `${app.params.appCode}: `, router([
            route("/bank-accounts", inner => view("Accounts", `accounts at ${inner.path}`)),
        ], app))),
    ], pages));
    navigate("/acme/bank-accounts");
    assert.equal(text(shown), "acme: accounts at /acme/bank-accounts");
    navigate("/other/bank-accounts");
    assert.equal(text(shown), "other: accounts at /other/bank-accounts");
    navigate("/other/none");
    assert.equal(text(shown), "other: not found: /none");
    assert.equal(document.title, "Not found · other · App");
});

test("a lazy route shows the loading page until its module has arrived", async () => {
    const shown = show(router([
        lazyRoute("/reports", () => Promise.resolve({default: () => view("Reports", "reports")})),
    ], pages));
    navigate("/reports");
    assert.equal(text(shown), "loading");
    assert.equal(document.title, "App");
    await tick();
    assert.equal(text(shown), "reports");
    assert.equal(document.title, "Reports · App");
});

test("a module that could not be fetched shows the error, and is tried again the next time", async t => {
    t.mock.method(console, "error", () => undefined);
    let isOffline = true;
    const shown = show(router([
        lazyRoute("/reports", () => isOffline ? Promise.reject(new Error("offline"))
            : Promise.resolve({default: () => view("Reports", "reports")})),
        route("/", () => view(null, "home")),
    ], pages));
    navigate("/reports");
    await tick();
    assert.equal(text(shown), "error");
    assert.equal(document.title, "Error · App");
    isOffline = false;
    navigate("/");
    navigate("/reports");
    await tick();
    assert.equal(text(shown), "reports");
});

test("a link navigates without loading the page and is served under the base path", () => {
    startRouting("/next");
    const anchor = show(link("/stocks", "Stocks")).el.querySelector("a")!;
    assert.equal(anchor.getAttribute("href"), "/next/stocks");
    anchor.click();
    assert.equal(currentPath.value, "/stocks");
    assert.equal(location.pathname, "/next/stocks");
});

/** `/acme/contacts/42/invoices`: an app, a contact in it, and a tab of the contact. */
const nested = (contactName: () => string | undefined) => router([
    route("/", () => ({title: null, content: h("h1", "home")})),
    route("/:appCode/*", app => ({title: () => app.params.appCode, content: h("div", h("h1", "app"), router([
        route("/", () => view(null, "start")),
        route("/contacts/:id/*", contact => ({title: contactName, content: h("div", router([
            route("/", () => ({title: null, content: h("h1", "contact")})),
            route("/invoices", () => ({title: "Invoices", content: h("h1", "invoices")})),
            route("/notes", () => ({title: "Notes", content: h("h1", "notes")})),
        ], contact))})),
    ], app))})),
], pages);

test("the title of the window is that of every router, from the innermost out", () => {
    const name = signal<string | undefined>(undefined);
    const shown = show(nested(() => name.value));
    assert.equal(document.title, "App");
    navigate("/acme/contacts/42/invoices");
    assert.equal(document.title, "Invoices · acme · App");
    name.value = "Jane Smith";
    assert.equal(document.title, "Invoices · Jane Smith · acme · App");
    navigate("/acme/contacts/42");
    assert.equal(document.title, "Jane Smith · acme · App");
    navigate("/acme");
    assert.equal(document.title, "acme · App");
    // The views of the contact are kept, and are not shown
    name.value = "Joan Smith";
    assert.equal(document.title, "acme · App");
    navigate("/acme/contacts/42/invoices");
    assert.equal(document.title, "Invoices · Joan Smith · acme · App");
    shown.destroy();
    assert.equal(document.title, "App");
});

test("the focus goes to the heading of the innermost view that is another one, and nowhere on the first page", async () => {
    show(nested(() => "Jane"));
    await tick();
    same(document.activeElement, document.body);
    navigate("/acme/contacts/42/invoices");
    await tick();
    assert.equal(focused(), "invoices");
    navigate("/acme/contacts/42/notes");
    await tick();
    assert.equal(focused(), "notes");
    navigate("/acme/contacts/42/invoices?tab=open");
    await tick();
    assert.equal(focused(), "invoices");
    // A view without a heading takes the focus itself
    navigate("/acme");
    await tick();
    assert.equal(focused(), "start");
});

/** The addresses that are added to the history, and those that take the place of another, until it is ended. */
const historyOf = () => {
    const {pushState, replaceState} = history;
    const added: string[] = [];
    const replaced: string[] = [];
    history.pushState = (data, title, url) => {
        added.push(String(url));
        pushState.call(history, data, title, url);
    };
    history.replaceState = (data, title, url) => {
        replaced.push(String(url));
        replaceState.call(history, data, title, url);
    };
    return {added, replaced, end: () => Object.assign(history, {pushState, replaceState})};
};

test("a link with replace takes the place of the present address, and the focus stays on it", async () => {
    const tabs = h("nav",
        link("/acme/contacts/42/invoices", {replace: true, class: "tab"}, "Invoices"),
        link(() => "/acme/contacts/42/notes", {replace: true}, "Notes"),
        link("/acme/contacts/42", {replace: false}, "Contact"));
    show(tabs, nested(() => "Jane"));
    navigate("/acme");
    navigate("/acme/contacts/42/invoices");
    await tick();
    const [invoices, notes, contact] = [...tabs.el.querySelectorAll("a")] as HTMLElement[] as [HTMLElement, HTMLElement, HTMLElement];
    const places = historyOf();
    notes.focus();
    notes.click();
    await tick();
    assert.deepEqual([currentPath.value, document.title], ["/acme/contacts/42/notes", "Notes · Jane · acme · App"]);
    same(document.activeElement, notes);
    invoices.click();
    await tick();
    assert.deepEqual([places.added, places.replaced], [[], ["/acme/contacts/42/notes", "/acme/contacts/42/invoices"]]);
    // The one that is shown already has nothing to replace
    invoices.click();
    contact.click();
    places.end();
    assert.deepEqual([places.added, places.replaced.length], [["/acme/contacts/42"], 2]);
    // It is for the link, and nothing that the element has
    assert.deepEqual([invoices, contact].map(one => one.hasAttribute("replace")), [false, false]);
    assert.ok(invoices.classList.contains("tab"));
});

test("a click on a link with replace is the browser's where it is that of any link", () => {
    navigate("/");
    const places = historyOf();
    const click = (anchor: Component<HTMLAnchorElement>, how: MouseEventInit = {}) => {
        show(anchor);
        const event = new window.MouseEvent("click", {bubbles: true, cancelable: true, button: 0, ...how});
        anchor.el.dispatchEvent(event);
        return event.defaultPrevented;
    };
    for (const how of [{ctrlKey: true}, {metaKey: true}, {shiftKey: true}, {altKey: true}, {button: 1}]) {
        assert.equal(click(link("/a", {replace: true}, "a"), how), false);
    }
    assert.equal(click(link("/a", {replace: true, target: "_blank"}, "a")), false);
    assert.equal(click(link("/a", {replace: true, onclick: event => event.preventDefault()}, "a")), true);
    assert.deepEqual([currentPath.value, places.added, places.replaced], ["/", [], []]);
    // Another address, as the document of the tests goes itself to one whose click is left to the browser
    assert.equal(click(link("/b", {replace: true}, "b")), true);
    places.end();
    assert.deepEqual([currentPath.value, places.added, places.replaced], ["/b", [], ["/b"]]);
});

test("the focus stays where it is when only the query changes, or when the address is replaced", async () => {
    const field = h("input");
    show(field, nested(() => "Jane"));
    navigate("/acme/contacts/42/invoices");
    await tick();
    field.el.focus();
    navigate("/acme/contacts/42/invoices?tab=open");
    await tick();
    same(document.activeElement, field.el);
    navigate("/acme/contacts/42/notes", {replace: true});
    await tick();
    same(document.activeElement, field.el);
});

test("the focus waits for a view that is loading and for its title, and goes on through an address that leads on", async () => {
    let load = (_module: { default: () => RoutedView }): void => undefined;
    const title = signal<string | undefined>(undefined);
    const heading = signal("loading");
    const anchor = link("/slow", "Slow");
    show(anchor, router([
        route("/", () => view(null, "home")),
        route("/old", () => {
            queueMicrotask(() => navigate("/new", {replace: true}));
            return view(null, "old");
        }),
        route("/new", () => ({title: "New", content: h("h1", "new")})),
        lazyRoute("/slow", () => new Promise(resolve => load = resolve)),
    ], pages));
    anchor.el.focus();
    anchor.el.click();
    await tick();
    same(document.activeElement, anchor.el);
    load({default: () => ({title: () => title.value, content: h("h1", () => heading.value)})});
    await tick();
    same(document.activeElement, anchor.el);
    title.value = heading.value = "slow";
    await tick();
    assert.equal(focused(), "slow");
    navigate("/old");
    await tick();
    assert.equal(focused(), "new");
});

test("a focus that the view or the user moved is left alone", async () => {
    const title = signal<string | undefined>(undefined);
    const search = h("input");
    const field = h("input");
    show(field, router([
        route("/", () => view(null, "home")),
        route("/search", () => {
            search.effect(() => queueMicrotask(() => search.el.focus()));
            return {title: "Search", content: h("div", h("h1", "search"), search)};
        }),
        route("/slow", () => ({title: () => title.value, content: h("h1", "slow")})),
    ], pages));
    navigate("/slow");
    await tick();
    field.el.focus();
    title.value = "Slow";
    await tick();
    same(document.activeElement, field.el);
    navigate("/search");
    search.el.focus();
    await tick();
    same(document.activeElement, search.el);
});

test("two routers that are shown for the same view are a misuse, and one that was left or made anew is not", async () => {
    const problems: string[] = [];
    onMisuse(problem => problems.push(problem.message));
    const version = signal(1);
    const inner = (name: string) => [route("/x", () => view(name, name))];
    show(router([
        route("/one/*", context => view("one", () => (version.value, router(inner("one"), context)))),
        route("/two/*", context => view("two", router(inner("left"), context), router(inner("right"), context))),
        route("/root/*", () => view("root", router(inner("root"), pages))),
    ], pages));
    navigate("/one/x");
    version.value = 2;
    await tick();
    assert.deepEqual(problems, []);
    assert.equal(document.title, "one · one · App");
    navigate("/two/x");
    await tick();
    assert.equal(problems.length, 1);
    assert.match(problems[0]!, /Two routers are shown for \/two\/\*/);
    navigate("/one/x");
    await tick();
    assert.equal(problems.length, 1);
    // Options where the context belongs make another router of the page
    navigate("/root/x");
    await tick();
    assert.match(problems[1]!, /Two routers are shown for the page/);
});

test("a menu follows the address and asks the router what a parameter stands for", () => {
    const shown = router([
        route("/login", () => view("Sign in", "login")),
        route("/:appCode/*", () => view(null, "app")),
    ], pages);
    const menu = h("nav", () => `${isAt("/") ? "home" : ""}${isAt("/acme/bills/*") ? "bills" : ""}${isAt("/acme/bills") ? "!" : ""}`,
        " ", () => shown.paramsOf("/:appCode/*")?.appCode);
    show(menu, shown);
    assert.equal(text(menu), "home ");
    navigate("/acme/bills");
    assert.equal(text(menu), "bills! acme");
    navigate("/acme/bills/7");
    assert.equal(text(menu), "bills acme");
    navigate("/acme/bills-old");
    assert.equal(text(menu), " acme");
    navigate("/login");
    assert.equal(text(menu), " ");
    // @ts-expect-error A parameter is for the router to know
    assert.throws(() => isAt("/:appCode/*"), /paramsOf/);
    // @ts-expect-error There is no such route
    assert.throws(() => shown.paramsOf("/apps/:appCode"), /Those are: \/login, \/:appCode\/\*/);
});

test("a view without a title or a context that is not the router's own is refused", () => {
    // @ts-expect-error A view says what it is called
    assert.throws(() => router([route("/", () => h("p"))], pages), /has to be \{title, content\}/);
    // @ts-expect-error A title that is not known yet is a function
    assert.throws(() => router([route("/", () => view(undefined))], pages), /has to be \{title, content\}/);
    assert.throws(() => router([route("/*", context => view(null, router([], {...context})))], pages), /and not a copy/);
    // @ts-expect-error Nothing is left over for a router by a route that does not end in /*
    assert.throws(() => router([route("/", context => view(null, router([], context)))], pages), /ends in \/\*/);
});

test("a view of a route that does not keep it ends when it is left, and is made anew the next time", async () => {
    const [built, ended]: [string[], string[]] = [[], []];
    const counted = (name: string) => {
        built.push(name);
        const count = signal(0);
        const content = h("p", h("button", {onclick: () => count.value++}), () => `${name} ${count.value}`);
        content.onDestroy(() => ended.push(name));
        return {title: name, content};
    };
    const shown = show(router([
        route("/", () => counted("home")),
        route("/articles/:id", ({params}) => counted(`article ${params.id}`), {keep: false}),
    ], pages));
    const click = () => shown.el.querySelector("button")!.click();
    click();
    navigate("/articles/1");
    click();
    // What does not lead away from it leaves it alone
    navigate("/articles/1?size=2#top");
    navigate("/articles/1/");
    await tick();
    assert.deepEqual([text(shown), ended], ["article 1 1", []]);
    navigate("/articles/2");
    assert.equal(text(shown), "article 2 0");
    await tick();
    assert.deepEqual(ended, ["article 1"]);
    navigate("/articles/1");
    assert.equal(text(shown), "article 1 0");
    navigate("/");
    // Left and back again at once
    navigate("/articles/1");
    navigate("/");
    await tick();
    assert.equal(text(shown), "home 1");
    assert.deepEqual(built, ["home", "article 1", "article 2", "article 1", "article 1"]);
    assert.deepEqual(ended, ["article 1", "article 2", "article 1", "article 1"]);
});

test("a view that is not kept ends with the view around it that is left, also when that one is kept", async () => {
    const built: string[] = [];
    const counted = (name: string) => {
        built.push(name);
        return view(name, name);
    };
    const shown = show(router([
        route("/", () => view(null, "home")),
        route("/shop/*", context => view("shop", router([
            route("/", () => counted("front")),
            route("/news", () => counted("news"), {keep: false}),
        ], context))),
    ], pages));
    for (const path of ["/shop", "/shop/news", "/", "/shop/news", "/", "/shop", "/shop/news"]) {
        navigate(path);
        await tick();
    }
    assert.equal(text(shown), "news");
    assert.equal(document.title, "news · shop · App");
    assert.deepEqual(built, ["front", "news", "news", "news"]);
});

test("the views that a router has kept end with the router, also when they are in a page that was left", async () => {
    const ended: string[] = [];
    const ending = (name: string, ...content: Child[]) => {
        const made = h("p", name, ...content);
        made.onDestroy(() => ended.push(name));
        return {title: name, content: made};
    };
    const shown = show(router([
        route("/", () => view(null, "home")),
        route("/shop/*", context => ending("shop", router([
            route("/", () => ending("front")),
            route("/news", () => ending("news")),
            route("/offers", () => ending("offers"), {keep: false}),
        ], context)), {keep: false}),
        route("/about", () => ending("about")),
    ], pages));
    for (const path of ["/about", "/shop", "/shop/news", "/shop/offers", "/"]) {
        navigate(path);
        await tick();
    }
    assert.deepEqual(ended.toSorted(), ["front", "news", "offers", "shop"]);
    shown.destroy();
    assert.deepEqual(ended.toSorted(), ["about", "front", "news", "offers", "shop"]);

    const other = show(router([route("/", () => ending("first"), {keep: false}), route("/next", () => ending("second"), {keep: false})], pages));
    ended.length = 0;
    other.destroy();
    await tick();
    assert.deepEqual(ended, ["first"]);
});

test("a view that comes late to a page that has ended ends at once, and follows nothing", async () => {
    const price = signal(1);
    let built = 0;
    show(router([
        route("/", () => view(null, "home")),
        route("/shop/:id/*", context => view("shop", router([
            lazyRoute("/news", async () => ({default: () => {
                built++;
                const content = h("p", "news");
                content.effect(() => price.track());
                return {title: "news", content};
            }})),
        ], context)), {keep: false}),
    ], pages));
    // The user leaves before the module is there, while it is being shown, and after that
    for (const steps of [0, 1, 2, 3, 4, 5, 6]) {
        navigate(`/shop/${steps}/news`);
        for (let step = 0; step < steps; step++) {
            await Promise.resolve();
        }
        navigate("/");
        await tick();
        // What follows a signal is kept by it, and all of the page with that
        assert.equal(price.subscribers.size, 0, `after ${steps} steps`);
    }
    assert.ok(built > 0);
});

test("a view that is not kept and comes when the user has gone on is ended, and does not take the place of another", async () => {
    const loads: ((title: string) => void)[] = [];
    const fails: ((error: Error) => void)[] = [];
    const ended: string[] = [];
    const shown = show(router([
        route("/", () => view(null, "home")),
        lazyRoute("/slow", () => new Promise((resolve, reject) => {
            fails.push(reject);
            loads.push(title => resolve({default: () => {
                const content = h("p", title);
                content.onDestroy(() => ended.push(title));
                return {title, content};
            }}));
        }), {keep: false}),
    ], pages));
    const {error} = console;
    console.error = () => undefined;
    try {
        for (const path of ["/slow", "/", "/slow", "/", "/slow"]) {
            navigate(path);
            await tick();
        }
        assert.deepEqual([text(shown), loads.length], ["loading", 3]);
        loads[0]!("first");
        fails[1]!(new Error("offline"));
        await tick();
        assert.deepEqual([text(shown), ended], ["loading", ["first"]]);
        loads[2]!("third");
        await tick();
        assert.deepEqual([text(shown), ended], ["third", ["first"]]);
    } finally {
        console.error = error;
    }
});
