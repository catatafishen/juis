import "./dom.ts";
import {test} from "node:test";
import assert from "node:assert/strict";
import {Component, h} from "../src/ui/component.ts";
import {
    currentPath,
    currentQuery,
    lazyRoute,
    link,
    navigate,
    route,
    router,
    type RouterOptions,
    startRouting
} from "../src/ui/router.ts";

Object.assign(globalThis, {
    addEventListener: () => undefined,
    scrollTo: () => undefined,
});

const pages: RouterOptions = {
    notFound: path => h("p", `not found: ${path}`),
    loading: () => h("p", "loading"),
    error: () => h("p", "error"),
};
const tick = () => new Promise(resolve => setTimeout(resolve));

test("the view of the first matching route is shown and gets the parameters of its pattern", () => {
    startRouting();
    const view = Component.mount(h("div", router([
        route("/stocks/:stockCode", ({params, path}) => h("p", `stock ${params.stockCode} at ${path}`)),
        route("/stocks", () => h("p", "stock list")),
    ], () => currentPath.value, pages)), document.body);
    navigate("/stocks");
    assert.equal(view.el.textContent, "stock list");
    navigate("/stocks/main-hall");
    assert.equal(view.el.textContent, "stock main-hall at /stocks/main-hall");
    navigate("/bills");
    assert.equal(view.el.textContent, "not found: /bills");
    // A pattern is the whole of an address, unless it ends in /*
    navigate("/stocks/main-hall/shelves");
    assert.equal(view.el.textContent, "not found: /stocks/main-hall/shelves");
    navigate("/stocks/main-hall/");
    assert.equal(view.el.textContent, "stock main-hall at /stocks/main-hall");
});

test("routing that is started again listens to the address bar once", () => {
    const listeners = new Set<unknown>();
    Object.assign(globalThis, {addEventListener: (_type: string, listener: unknown) => listeners.add(listener)});
    startRouting();
    startRouting();
    assert.equal(listeners.size, 1);
    Object.assign(globalThis, {addEventListener: () => undefined});
});

test("a kept view follows the query of the address, which is no part of the path", () => {
    const view = Component.mount(h("div", router([
        route("/q", () => h("p", () => `tab ${currentQuery.value.get("tab") ?? "none"}`)),
    ], () => currentPath.value, pages)), document.body);
    navigate("/q?tab=one#top");
    assert.equal(currentPath.value, "/q");
    const shown = view.el.firstElementChild;
    assert.equal(view.el.textContent, "tab one");
    navigate("/q?tab=two");
    assert.equal(view.el.textContent, "tab two");
    assert.equal(view.el.firstElementChild, shown);
    navigate("/q");
    assert.equal(view.el.textContent, "tab none");
});

test("a view is kept, so going back shows the same component", () => {
    const view = Component.mount(h("div", router([
        route("/a", () => h("input")),
        route("/b", () => h("p", "b")),
    ], () => currentPath.value, pages)), document.body);
    navigate("/a");
    const input = view.el.firstElementChild as HTMLInputElement;
    input.value = "typed";
    navigate("/b");
    navigate("/a");
    assert.equal(view.el.firstElementChild, input);
    assert.equal(input.value, "typed");
});

test("a route and the one for what is under it have a view each, though both match the same part of the address", () => {
    const view = Component.mount(h("div", router([
        route("/c", () => h("p", "list")),
        route("/c/*", ({rest}) => h("p", () => `under ${rest()}`)),
    ], () => currentPath.value, pages)), document.body);
    navigate("/c");
    assert.equal(view.el.textContent, "list");
    navigate("/c/x");
    assert.equal(view.el.textContent, "under /x");
    navigate("/c");
    assert.equal(view.el.textContent, "list");
});

test("a router inside a view matches what the outer route left over", () => {
    const view = Component.mount(h("div", router([
        route("/:appCode/*", app => h("section", `${app.params.appCode}: `, router([
            route("/bank-accounts", inner => h("b", `accounts at ${inner.path}`)),
        ], app.rest, {...pages, base: app.path}))),
    ], () => currentPath.value, pages)), document.body);
    navigate("/acme/bank-accounts");
    assert.equal(view.el.textContent, "acme: accounts at /acme/bank-accounts");
    navigate("/other/bank-accounts");
    assert.equal(view.el.textContent, "other: accounts at /other/bank-accounts");
});

test("a lazy route shows the loading page until its module has arrived", async () => {
    const view = Component.mount(h("div", router([
        lazyRoute("/reports", () => Promise.resolve({default: () => h("p", "reports")})),
    ], () => currentPath.value, pages)), document.body);
    navigate("/reports");
    assert.equal(view.el.textContent, "loading");
    await tick();
    assert.equal(view.el.textContent, "reports");
});

test("a link navigates without loading the page and is served under the base path", () => {
    startRouting("/next");
    const anchor = Component.mount(link("/stocks", "Stocks"), document.body);
    assert.equal(anchor.el.getAttribute("href"), "/next/stocks");
    anchor.el.click();
    assert.equal(currentPath.value, "/stocks");
    assert.equal(location.pathname, "/next/stocks");
});
