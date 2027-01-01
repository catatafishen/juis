/**
 * Views for the test of `checkReads`, which reads them and never runs them. A line that ends in `// unfollowed` has a
 * read that the check has to report, and no other line has one.
 */
import {computed, effect, once, signal} from "juis/core";
import type {Entity, ReadOnlyEntity, ReadOnlyModel} from "juis/data";
import {type Component, each, h, isAt, keyed, route, router} from "juis/ui";
import {building} from "../../src/core/signals.ts";

interface Note extends Entity {
    text: string;
}

interface CardOptions {
    title: () => string;
    onclick?: () => void;
}

interface Total extends ReadOnlyEntity {
    readonly sum: number;
}

declare const note: Note;
declare const total: Total;
declare const Totals: ReadOnlyModel<Total>;
declare const page: Component;
const followedTotal = Totals.follow(() => 1, page);
const name = signal("a");
const names = signal(["a"]);

const titled = (title: string): Component => h("h1", title);
const greeting = (): string => `Hello ${name.value}`; // unfollowed
const card = (options: CardOptions): Component => h("div", {onclick: options.onclick}, options.title());
const shown = (title: () => string): Component => h("div", () => title());

interface Tab {
    view: () => Component;
}

const tabbed = (tabs: readonly Tab[]): Component => h("div", keyed(() => name.value, () => h("div", ...tabs.map(tab => tab.view()))));
const tabbedOf = <T extends Entity>(entity: T, tabs: (entity: T) => readonly Tab[]): Component =>
    tabbed(once(() => tabs(entity)));
const opened = (load: () => Promise<{ default: () => Component }>): Promise<Component> =>
    load().then(module => building(() => module.default()));

declare const load: () => Promise<Note>;
const textOf = (read: Note): string => read.text;
/** Something that a view starts and that goes on without it. */
const started = (work: () => Promise<unknown>): Component => {
    void work();
    return h("p");
};

const shownWith = (start: () => unknown): Component => {
    const view = h("p");
    view.onShow(start);
    return view;
};

const options = {
    name: "App",
    notFound: () => ({title: "Not found", content: h("p")}),
    loading: () => h("p"),
    error: () => ({title: "Error", content: h("p")}),
};

export const followed = [
    building(() => h("p", () => name.value)),
    building(() => h("p", {title: () => note.text})),
    building(() => h("p", once(() => name.value + note.text))),
    building(() => {
        const length = computed(() => name.value.length);
        return h("p", () => length.value.toString());
    }),
    building(() => h("ul", each(() => names.value, item => h("li", item)))),
    building(() => shown(() => name.value)),
    building(() => card({title: () => "fixed", onclick: () => console.log(name.value, note.text)})),
    building(() => h("p", () => greeting())),
    building(() => h("p", () => `${total.sum} ${followedTotal.value?.sum}`)),
    building(() => h("a", {"aria-current": () => isAt("/bills/*") ? "page" : null})),
    // What is read of what was awaited, or done with it, comes after the build too
    building(() => started(async () => {
        await load();
        return name.value;
    })),
    building(() => started(async () => (await load()).text)),
    building(() => started(async () => `${(await load()).text}`)),
    building(() => started(async () => textOf(await load()))),
    building(() => started(async () => (await Promise.all([load()])).map(read => read.text))),
    router([route("/followed", () => ({title: () => name.value, content: h("p", () => name.value)}))], options),
    building(() => shownWith(() => {
        console.log(once(() => name.value));
        const listener = () => console.log(name.value, note.text);
        addEventListener("focus", listener);
        return () => removeEventListener("focus", listener);
    })),
    building(() => shownWith(() => void load().then(read => read.text + name.value))),
    // Of no view, and made on purpose or by what the user does
    building(() => h("button", {onclick: () => effect(() => name.value)}, once(() => String(effect(() => name.value).sources.size)))),
];

export const unfollowed = [
    building(() => shownWith(() => console.log(note.text))), // unfollowed
    building(() => shownWith(() => effect(() => name.value))), // unfollowed
    building(() => {
        effect(() => name.value); // unfollowed
        return h("p");
    }),
    building(() => {
        const view = h("p");
        view.onShow(() => {
            document.title = name.value; // unfollowed
            return () => document.title = name.value;
        });
        return view;
    }),
    router([route("/title", () => ({title: name.value, content: h("p")}))], options), // unfollowed
    router([route("/content", () => ({title: null, content: h("p", name.value)}))], options), // unfollowed
    router([route("/outer/*", context => ({title: null, content: h("p", router([
        route("/inner", () => ({title: null, content: h("p", name.value)})), // unfollowed
    ], context))}))], options),
    building(() => h("a", isAt("/bills/*") ? "here" : "there")), // unfollowed
    building(() => h("p", name.value)), // unfollowed
    building(() => h("p", note.text)), // unfollowed
    building(() => h("p", String(total.sum))), // unfollowed
    building(() => h("p", followedTotal.value ? "a" : "b")), // unfollowed
    building(() => titled(greeting())),
    // The read in the greeting is reached from this build too, and its finding names both
    building(() => h("div", titled(greeting()))),
    building(() => h("ul", each(() => names.value, item => h("li", item + name.value.length)))), // unfollowed
    building(() => h("div", keyed(() => name.value, () => h("p", names.value.join())))), // unfollowed
    building(() => card({title: () => note.id + name.value})), // unfollowed
    // What is settled at once may make a view later, which is a build again
    building(() => tabbed(once(() => [{view: () => h("p", note.text + name.value)}]))), // unfollowed
    opened(() => import("./pages.ts").then(pages => ({default: pages.listed}))),
    opened(() => import("./arrow.ts")),
    opened(() => import("./named.ts")),
    opened(() => import("./passedOn.ts")),
    building(() => started(async () => name.value + (await load()).text)), // unfollowed
    building(() => started(async () => console.log(name.value, await load()))), // unfollowed
    building(() => tabbedOf(note, entity => {
        const text = entity.text;
        return [{view: () => h("p", text)}, ...(text ? [{view: () => h("p", entity.text + names.value.length)}] : [])]; // unfollowed
    })),
];
