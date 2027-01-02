import {batch, building, computed, misuse, once, type Reactive, read, signal, untracked} from "../core/signals.ts";
import {type Child, Component, h, isProps, keptByCaller, type Props} from "./component.ts";

/** The path the application shows, without the prefix it is served under. */
export const currentPath = signal("/");
const currentSearch = signal("");
/**
 * What the address that the application shows names after its `#`, as `storage` of `/settings#storage`, or an empty
 * text. The page is scrolled to that element by itself. This is for a view that has more to do with it, as to open what
 * the element is in, or to mark it.
 */
export const currentHash = signal("");
/**
 * The parameters after the `?` of the address the application shows: `currentQuery.value.get("tab")`. A view is
 * kept and shown again under another query, so it reads this in a function and not `location.search` as it is built.
 */
export const currentQuery = computed(() => new URLSearchParams(currentSearch.value));
let basePath = "";

/** The text of a part of an address, or the part as it is where it is not escaped as it should be, as `100%`. */
function unescaped(part: string): string {
    try {
        return decodeURIComponent(part);
    } catch {
        return part;
    }
}

/**
 * The address bar escapes a space and letters such as the `ö` of `/köp`. The application has the path as it is read, and
 * as it writes it itself. Only what would mean another thing stays escaped, as the slash in `/files/a%2Fb`.
 */
const readable = (path: string): string => path.split("/").map(segment => {
    const text = unescaped(segment);
    return text === segment ? segment : text.replace(/[%/?#]/g, encodeURIComponent);
}).join("/");

function withoutBase(pathname: string): string {
    const [path, base] = [readable(pathname), readable(basePath)];
    return path.startsWith(base) ? path.slice(base.length) || "/" : path;
}

/**
 * The id of the element that the address names, as `storage` in `/settings#storage`, for as long as it may still come:
 * the browser looks for it once, when the address changes, and the view that has it may not be there then.
 */
let wantedSection = "";

const hashOfAddress = () => unescaped(location.hash.slice(1));
const wantSection = () => wantedSection = hashOfAddress();

/** Scrolls to the element that the address names, and gives it, if it is there. It may come until all views are whole. */
function showSection(): HTMLElement | null {
    const section = wantedSection ? document.getElementById(wantedSection) : null;
    if (section) {
        section.scrollIntoView();
        if (arrival) {
            arrival.section = section;
        }
    }
    // Later it would be a jump of a page that the user reads
    if (section || once(() => trail.value.every(kept => kept.isWhole()))) {
        wantedSection = "";
    }
    return section;
}

/** Gives an element the focus that the user cannot give it, without scrolling to it. */
function focusOn(element: HTMLElement): void {
    if (!element.hasAttribute("tabindex")) {
        element.setAttribute("tabindex", "-1");
    }
    element.focus({preventScroll: true});
}

function show(path: string, search: string, isArrival = true): void {
    if (isArrival && path !== currentPath.peek()) {
        arrive();
    }
    batch(() => {
        currentPath.value = path;
        currentSearch.value = search.replace(/^\?/, "");
        currentHash.value = hashOfAddress();
    });
}

const followAddress = () => show(withoutBase(location.pathname), location.search);

/** The user went back or forward, or to a part of the same page: the browser scrolls by itself. */
const followHistory = () => {
    wantedSection = "";
    followAddress();
};

/**
 * Follows the address bar. `base` is the prefix the application is served under, such as `/next`. Calling it again
 * changes the prefix and listens no second time: a listener that is already added is not added again.
 */
export function startRouting(base = ""): void {
    basePath = base;
    addEventListener("popstate", followHistory);
    wantSection();
    followAddress();
}

/**
 * Shows another address, as a link does. With `replace` it takes the place of the present one in the history, which
 * is for an address that leads on to another and for one that follows what the user does on the page. The focus stays
 * where it is then, and so does what is scrolled to while the path is the same, as when a search follows what is typed.
 * Another path is another page, which is shown from its top.
 *
 * An address that ends in the id of an element, as `/settings#storage`, is shown from that element, once it is there:
 * see {@link RoutedView.isReady}. The address that is shown already gets no second place in the history.
 */
export function navigate(path: string, options: { replace?: boolean } = {}): void {
    if (new URL(basePath + path, document.baseURI).href !== location.href) {
        history[options.replace ? "replaceState" : "pushState"](null, "", basePath + path);
    }
    // From the address bar, as when the user comes back to it: one address has one form, however a link writes it
    const shown = withoutBase(location.pathname);
    const isSamePage = shown === currentPath.peek();
    show(shown, location.search, !options.replace);
    if (options.replace && isSamePage) {
        return;
    }
    scrollTo(0, 0);
    if (wantSection()) {
        // Before the page is painted, and after the views have followed the address, which they do later in an effect
        queueMicrotask(() => {
            const section = showSection();
            // That of another page gets the focus with its view
            if (section && isSamePage) {
                focusOn(section);
            }
        });
    }
}

/** What a link is given besides its children: all that an `a` is given, and what it does to the history. */
export type LinkProps = Props<HTMLAnchorElement> & {
    /** The address takes the place of the present one in the history, as with {@link navigate}: for the tabs of a page. */
    readonly replace?: boolean;
};

/**
 * A link that changes the path without loading the page again. Modified clicks keep their browser meaning, and so do a
 * link with another `target` or a `download` and a click that a listener has prevented.
 *
 * With `{replace: true}` the user who goes back leaves the page, and does not go through each tab that was open. The
 * focus and the scrolling are then as {@link navigate} has them with `replace`.
 */
export function link(path: Reactive<string>, props: LinkProps, ...children: Child[]): Component<HTMLAnchorElement>;
export function link(path: Reactive<string>, ...children: Child[]): Component<HTMLAnchorElement>;
export function link(path: Reactive<string>, ...content: (LinkProps | Child)[]): Component<HTMLAnchorElement> {
    const target = () => read(path);
    const {replace, ...props}: LinkProps = isProps(content[0]) ? content.shift() as LinkProps : {};
    const anchor = h("a", props, ...content as Child[]);
    return anchor.set({
        href: () => basePath + target(),
        onclick: (event: MouseEvent) => {
            const isOfBrowser = event.defaultPrevented || anchor.el.hasAttribute("download")
                || !["", "_self"].includes(anchor.el.getAttribute("target") ?? "");
            if (!isOfBrowser && event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
                event.preventDefault();
                navigate(untracked(target), {replace});
            }
        },
    });
}

/** The names after a colon in a route pattern: `"/:appCode/stocks/:stockCode"` gives `appCode` and `stockCode`. */
type ParamNames<Pattern extends string> =
    Pattern extends `${string}:${infer Name}/${infer Rest}` ? Name | ParamNames<`/${Rest}`>
        : Pattern extends `${string}:${infer Name}` ? Name : never;

interface Matched<Pattern extends string> {
    readonly params: Readonly<Record<ParamNames<Pattern>, string>>;
    /** The part of the path this route matched, from the start of the address. */
    readonly path: string;
}

interface Nested {
    /** What follows the matched part, for a router or tabs inside the view. It only changes while the view is the one shown. */
    readonly rest: () => string;
}

/**
 * What the view of a route is given. A pattern is the whole of an address, as `"/stocks/:code"`, unless it ends in
 * `/*`: `"/products/:code/*"` is also the address of everything under a product, and only the view of such a route
 * has the `rest` to show it by.
 */
export type RouteContext<Pattern extends string = string> =
    Pattern extends `${string}/*` ? Matched<Pattern> & Nested : Matched<Pattern>;

/** What an address shows. */
export interface RoutedView {
    /**
     * What this view alone adds to the title of the window. The routers put the parts together, the innermost first
     * and the name of the application last. A title that is not known yet is undefined, which only a function can
     * give: it is left out until it is there, and the focus waits for it. A view that adds nothing says null.
     */
    readonly title: string | null | (() => string | null | undefined);
    readonly content: Component;
    /**
     * Whether all of the view is there, where a part of it comes with data: `() => !query.loading.value`, which a fetch that
     * fails ends too. Until it is, an element that the address names is waited for. Nothing else waits for this, and a
     * view that does not say it is all there once its title is known.
     */
    readonly isReady?: () => boolean;
}

type View<Pattern extends string> = (context: RouteContext<Pattern>) => RoutedView;

export interface RouteOptions {
    /**
     * Whether a view that the user leaves is kept, to be shown again as it was left, which it is when this is left out. With
     * `false` it ends then, and is made anew when its address is shown again: for a page that is to start afresh each time,
     * and for one that there are thousands of, as the articles of a shop, which would all stay in memory. What is not saved
     * in an entity is not lost with the view, as it is in the entity. What the view has in signals of its own is.
     */
    readonly keep?: boolean;
}

export interface Route<Pattern extends string = string> extends RouteOptions {
    readonly pattern: Pattern;
    readonly view: (context: Matched<string> & Nested) => RoutedView | Promise<RoutedView>;
}

export const route = <Pattern extends string>(pattern: Pattern, view: View<Pattern>, options?: RouteOptions): Route<Pattern> =>
    ({...options, pattern, view: view as unknown as Route["view"]});

/** A route whose view is in a module of its own, fetched when the route is first shown. */
export const lazyRoute = <Pattern extends string>(pattern: Pattern, load: () => Promise<{
    default: View<Pattern>
}>, options?: RouteOptions): Route<Pattern> =>
    ({...options, pattern, view: context => load().then(module => building(() => module.default(context as unknown as RouteContext<Pattern>)))});

/** What is shown where no view of a route can be. A router inside a view shows what the one outside does. */
export interface RouterOptions {
    notFound: (path: string) => RoutedView;
    loading: () => Component;
    error: (error: unknown) => RoutedView;
}

export interface RootRouterOptions extends RouterOptions {
    /** The name of the application, which ends the title of the window. */
    name: Reactive<string>;
}

interface Match {
    route: Route;
    params: Record<string, string>;
    matched: string;
}

const segmentsOf = (path: string) => path.split("/").filter(segment => segment !== "");

/**
 * A pattern matches a path that has its segments and no more. One that ends in `/*` matches the first segments of a
 * path, and the rest is left for a router or tabs further in.
 */
function match(routes: readonly Route[], path: string): Match | undefined {
    const segments = segmentsOf(path);
    for (const candidate of routes) {
        const parts = segmentsOf(candidate.pattern);
        const takesRest = parts.at(-1) === "*";
        const pattern = takesRest ? parts.slice(0, -1) : parts;
        const params: Record<string, string> = {};
        const fits = takesRest ? pattern.length <= segments.length : pattern.length === segments.length;
        const matches = fits && pattern.every((part, index) => {
            if (part.startsWith(":")) {
                params[part.slice(1)] = unescaped(segments[index]!);
                return true;
            }
            return unescaped(part) === unescaped(segments[index]!);
        });
        if (matches) {
            return {route: candidate, params, matched: "/" + segments.slice(0, pattern.length).join("/")};
        }
    }
    return undefined;
}

/**
 * Whether the application shows an address of `pattern`, which is written as that of a route: `"/bills"` is that
 * address alone and `"/bills/*"` also all under it. This is for what is outside of the router and follows it, as the
 * item of a menu that is current. A pattern with a parameter would match what another route is for, so what a
 * parameter stands for is asked of the router: {@link Router.paramsOf}.
 */
export function isAt<Pattern extends string>(pattern: Pattern extends `${string}/:${string}` ? never : Pattern): boolean {
    if (segmentsOf(pattern).some(segment => segment.startsWith(":"))) {
        throw new Error(`isAt("${pattern}") has a parameter, which would match addresses that other routes are for. `
            + "Ask the router, which knows the route that is shown: pages.paramsOf(pattern) !== undefined.");
    }
    return match([{pattern} as unknown as Route], currentPath.value) !== undefined;
}

/** A place for one router: the page itself, or the view of a route that ends in `/*`. */
class Place {
    readonly routers = signal<readonly Router<string>[]>([]);
    readonly name: string;
    /** The address of the view, which those of its own views start with. */
    readonly base: string;
    readonly rest: () => string;
    readonly options: RouterOptions | undefined;

    constructor(name: string, base: string, rest: () => string, options?: RouterOptions) {
        this.name = name;
        this.base = base;
        this.rest = rest;
        this.options = options;
    }
}

const root = new Place("the page", "", () => currentPath.value);
const places = new WeakMap<object, Place>();

/** A view that a router has made, and keeps unless its route says that it does not. */
class Kept {
    readonly place: Place;
    /** Undefined while its module is fetched. */
    readonly view = signal<RoutedView | undefined>(undefined);
    readonly #endsWhenLeft: boolean;
    #hasEnded = false;

    constructor(place: Place, route?: RouteOptions) {
        this.place = place;
        this.#endsWhenLeft = route?.keep === false;
    }

    /** Whether its time is over, also when it has not come yet. */
    get hasEnded(): boolean {
        return this.#hasEnded || this.view.peek()?.content.destroyed === true;
    }

    /** The user has gone to another view. */
    leave(): void {
        if (this.#endsWhenLeft && !this.#hasEnded) {
            this.#hasEnded = true;
            // After what comes in its place is shown
            queueMicrotask(() => this.view.peek()?.content.destroy());
        }
    }

    /** What is around it has ended, and it with that, also when it was never shown. One that comes later ends then. */
    end(): void {
        this.#hasEnded = true;
        this.view.peek()?.content.destroy();
    }

    title(): string | null | undefined {
        const view = this.view.value;
        return view && read(view.title);
    }

    isWhole(): boolean {
        return this.title() !== undefined && this.view.value?.isReady?.() !== false;
    }
}

/** The views that are shown, from the outermost to the innermost. */
const trail = computed(() => {
    const views: Kept[] = [];
    for (let place: Place | undefined = root; place;) {
        const kept: Kept | undefined = place.routers.value[0]?.shown.value;
        if (kept) {
            views.push(kept);
        }
        place = kept?.place;
    }
    return views;
});

/** The last time the user went to another address, for as long as a view of it may still come. */
let arrival: {
    /** What was shown before. */
    readonly left: readonly Kept[];
    /** What had the focus, as the link that was clicked. */
    readonly origin: Element | null;
    /** What was given the focus since then, and the view it is of. */
    placed?: { readonly element: Element; readonly view: Kept };
    /** The element that the address names, once it is there. */
    section?: HTMLElement;
} | undefined;

function arrive(): void {
    const left = once(() => trail.value);
    // The first page is where the browser starts by itself
    arrival = left.length > 0 ? {left, origin: document.activeElement} : undefined;
}

/**
 * Puts the focus on the heading of what the user came to, as the browser does with a new document: the keyboard goes
 * on from there, and a screen reader says where it is. It is the innermost view that was not shown before, once it is
 * known what it is called, and the element that the address names, if it names one, which is waited for. A focus that
 * the user or the view has moved meanwhile is left alone.
 */
function moveFocus(): void {
    const view = once(() => trail.value).findLast(kept => !arrival?.left.includes(kept));
    if (!arrival || wantedSection || !view || view === arrival.placed?.view || once(() => view.title()) === undefined) {
        return;
    }
    const active = document.activeElement;
    if (active && active !== document.body && active !== arrival.origin && active !== arrival.placed?.element) {
        arrival = undefined;
        return;
    }
    const content = view.view.peek()!.content.el;
    // One that was left with `replace` is no longer on the page
    const section = arrival.section?.isConnected ? arrival.section : undefined;
    const element = section ?? content.querySelector<HTMLElement>("h1") ?? content;
    focusOn(element);
    arrival.placed = {element, view};
}

/**
 * Shows the view of the first route that matches the address. A view is created the first time its address is shown
 * and kept after that, so going back to it is immediate and finds it as it was left. One of a route with `{keep: false}`
 * ends when it is left, and is created anew the next time.
 */
export class Router<Patterns extends string> extends Component {
    /** The view of the address, for the routers alone: what is outside follows the address and not the view. @internal */
    readonly shown = signal<Kept | undefined>(undefined);
    readonly #routes: readonly Route[];
    readonly #place: Place;
    readonly #found: { readonly value: Match | undefined };

    /** @internal */
    constructor(routes: readonly Route[], place: Place, options: RouterOptions, name?: Reactive<string>) {
        super("div");
        this.#routes = routes;
        this.#place = place;
        const found = computed(() => match(routes, place.rest()));
        this.#found = found;
        const views = new Map<string, Kept>();
        const visits = signal(0);
        // Apart from showing the view, which happens again when the view has loaded
        const showing = this.effect(() => {
            visits.value;
            const path = place.rest();
            const match = found.value;
            // Two routes can match the same part of an address, as "/a" and "/a/*" do, and each has a view of its own
            const key = match ? `${match.route.pattern} ${match.matched}` : ` ${path}`;
            let kept = views.get(key);
            if (!kept || kept.hasEnded) {
                const forget = (one: Kept) => {
                    if (views.get(key) === one) {
                        views.delete(key);
                    }
                };
                // A view that could not be loaded is not kept, so that it is tried again the next time
                kept = keptByCaller(() => building(() => match ? createView(match, place, options, forget)
                    : keep(new Kept(new Place(path, place.base + path, () => "/")), options.notFound(path), path)));
                views.set(key, kept);
            }
            const before = this.shown.peek();
            this.shown.value = kept;
            if (before !== kept) {
                before?.leave();
            }
            // Nothing else would let go of those that are not shown again
            views.forEach((one, other) => one.hasEnded && views.delete(other));
        });
        this.onLeave(() => {
            // This router is in a view that is kept, and is shown again with it
            this.shown.peek()?.leave();
            if (this.shown.peek()?.hasEnded) {
                // Not before it is shown again, which it never is when this router ends
                showing.pause();
                visits.update(count => count + 1);
            }
        });
        this.onDestroy(() => views.forEach(view => view.end()));
        this.add(() => this.shown.value?.view.value?.content ?? options.loading());
        this.#takePlace();
        if (name !== undefined) {
            this.effect(() => {
                const parts = trail.value.map(kept => kept.title()).reverse();
                if (parts.length > 0) {
                    document.title = [...parts, read(name)].filter(Boolean).join(" · ");
                }
            });
            this.effect(() => {
                // Runs again when there is another view, and when more of one is there
                if (trail.value.map(kept => kept.isWhole()).length > 0) {
                    // After all that follows the address has caught up, so that the view is in its place
                    queueMicrotask(() => {
                        showSection();
                        moveFocus();
                    });
                }
            });
            this.onLeave(() => document.title = untracked(() => read(name)));
        }
    }

    /**
     * The parameters of the address if `pattern` is the route that is shown, and undefined if it is another: for
     * what is outside of the router and depends on them, as a menu with the name of the customer. It then gets the
     * customer itself, as with `Customer.follow`, which is the same object as the view has.
     */
    paramsOf<Pattern extends Patterns>(pattern: Pattern): Readonly<Record<ParamNames<Pattern>, string>> | undefined {
        if (!this.#routes.some(candidate => candidate.pattern === pattern)) {
            throw new Error(`"${pattern}" is not the pattern of a route of this router. Those are: ${
                this.#routes.map(candidate => candidate.pattern).join(", ")}`);
        }
        const found = this.#found.value;
        return found?.route.pattern === pattern ? found.params as Record<ParamNames<Pattern>, string> : undefined;
    }

    /** Is the router of its place for as long as it is shown. */
    #takePlace(): void {
        const {routers, name} = this.#place;
        const visits = signal(0);
        this.effect(() => {
            if (visits.value > 0 && !routers.peek().includes(this)) {
                routers.update(others => [...others, this]);
                if (routers.peek().length === 1) {
                    return;
                }
                // One that takes the place of another may come before that one has gone
                queueMicrotask(() => routers.peek().length > 1 && misuse(new Error(`Two routers are shown for ${name}. `
                    + "The router shows the page and names it, so there is one: let what is beside it follow the address "
                    + "in a function, with context.rest(), isAt(pattern) or paramsOf(pattern). A router inside the view "
                    + "of a route is given the context of that view: router(routes, context).")));
            }
        });
        // The effect waits until the router is shown, and again after it was left
        visits.value = 1;
        this.onLeave(() => {
            routers.update(others => others.filter(other => other !== this));
            visits.update(count => count + 1);
        });
        this.onDestroy(() => routers.update(others => others.filter(other => other !== this)));
    }
}

type PatternOf<Routes extends readonly Route[]> = Routes[number]["pattern"];

/** The router of the page. It gives the window its title and moves the focus to what the user goes to. */
export function router<const Routes extends readonly Route[]>(routes: Routes, options: RootRouterOptions): Router<PatternOf<Routes>>;
/** A router inside the view of a route that ends in `/*`. It is given the context of that view, as the view got it. */
export function router<const Routes extends readonly Route[]>(routes: Routes, context: Matched<string> & Nested,
                                                              options?: Partial<RouterOptions>): Router<PatternOf<Routes>>;
export function router(routes: readonly Route[], at: RootRouterOptions | (Matched<string> & Nested),
                       options?: Partial<RouterOptions>): Router<string> {
    if ("name" in at) {
        return new Router(routes, root, at, at.name);
    }
    const place = places.get(at);
    if (!place) {
        throw new Error("A router inside a view takes the context that the view was given, itself and not a copy, and "
            + "the pattern of the route of that view ends in /*. The router of the page takes options with a name.");
    }
    return new Router(routes, place, {...place.options!, ...options});
}

function keep(kept: Kept, view: RoutedView, path: string): Kept {
    if (!(view?.content instanceof Component) || view.title === undefined) {
        throw new Error(`The view of ${path} has to be {title, content}: what it is called in the title of the window, `
            + "or null if it adds nothing, and the component that it shows. A title that is not known yet is a function "
            + "that gives undefined.");
    }
    kept.view.value = view;
    return kept;
}

function createView(found: Match, outer: Place, options: RouterOptions, forget: (view: Kept) => void): Kept {
    const prefix = found.matched === "/" ? "" : found.matched;
    let lastRest = "/";
    const context: Matched<string> & Nested = {
        params: found.params,
        path: outer.base + prefix,
        rest: () => {
            const path = outer.rest();
            if (path === prefix || path.startsWith(prefix + "/")) {
                lastRest = path.slice(prefix.length) || "/";
            }
            return lastRest;
        },
    };
    const place = new Place(outer.base + found.route.pattern, context.path, context.rest, options);
    if (found.route.pattern.endsWith("/*")) {
        places.set(context, place);
    }
    const kept = new Kept(place, found.route);
    const created = found.route.view(context);
    if (!(created instanceof Promise)) {
        return keep(kept, created, context.path);
    }
    created.then(view => {
        keep(kept, view, context.path);
        if (kept.hasEnded) {
            // The user went on before it came
            view.content.destroy();
        }
    }).catch((error: unknown) => {
        console.error(`Could not load the view for ${context.path}`, error);
        forget(kept);
        if (!kept.hasEnded) {
            keep(kept, building(() => options.error(error)), context.path);
        }
    });
    return kept;
}
