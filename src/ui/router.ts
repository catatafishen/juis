import {building, computed, type Signal, signal, untracked} from "../core/signals.ts";
import {type Child, type Component, h, keptByCaller, type Props} from "./component.ts";

/** The path the application shows, without the prefix it is served under. */
export const currentPath = signal("/");
let basePath = "";

const withoutBase = (path: string) => path.startsWith(basePath) ? path.slice(basePath.length) || "/" : path;

const followAddress = () => currentPath.value = withoutBase(location.pathname);

/**
 * Follows the address bar. `base` is the prefix the application is served under, such as `/next`. Calling it again
 * changes the prefix and listens no second time: a listener that is already added is not added again.
 */
export function startRouting(base = ""): void {
    basePath = base;
    addEventListener("popstate", followAddress);
    followAddress();
}

export function navigate(path: string, options: { replace?: boolean } = {}): void {
    history[options.replace ? "replaceState" : "pushState"](null, "", basePath + path);
    currentPath.value = path.split(/[?#]/)[0]!;
    scrollTo(0, 0);
}

/** A link that changes the path without loading the page again. Modified clicks keep their browser meaning. */
export function link(path: string | (() => string), props: Props<HTMLAnchorElement>, ...children: Child[]): Component<HTMLAnchorElement>;
export function link(path: string | (() => string), ...children: Child[]): Component<HTMLAnchorElement>;
export function link(path: string | (() => string), ...content: (Props<HTMLAnchorElement> | Child)[]): Component<HTMLAnchorElement> {
    const target = () => typeof path === "string" ? path : path();
    const anchor = (h<"a"> as (spec: "a", ...content: (Props<HTMLAnchorElement> | Child)[]) => Component<HTMLAnchorElement>)("a", ...content);
    return anchor.set({
        href: () => basePath + target(),
        onclick: (event: MouseEvent) => {
            if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
                event.preventDefault();
                navigate(untracked(target));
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

type View<Pattern extends string> = (context: RouteContext<Pattern>) => Component;

export interface Route {
    readonly pattern: string;
    readonly view: (context: Matched<string> & Nested) => Component | Promise<Component>;
}

export const route = <Pattern extends string>(pattern: Pattern, view: View<Pattern>): Route =>
    ({pattern, view: view as unknown as Route["view"]});

/** A route whose view is in a module of its own, fetched when the route is first shown. */
export const lazyRoute = <Pattern extends string>(pattern: Pattern, load: () => Promise<{
    default: View<Pattern>
}>): Route =>
    ({pattern, view: context => load().then(module => building(() => module.default(context as unknown as RouteContext<Pattern>)))});

export interface RouterOptions {
    /** The address of the view this router is in, which the paths of its own views start with. */
    base?: string;
    notFound: (path: string) => Component;
    loading: () => Component;
    error: (error: unknown) => Component;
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
                params[part.slice(1)] = decodeURIComponent(segments[index]!);
                return true;
            }
            return part === segments[index];
        });
        if (matches) {
            return {route: candidate, params, matched: "/" + segments.slice(0, pattern.length).join("/")};
        }
    }
    return undefined;
}

/**
 * Shows the view of the first route that matches `rest`. A view is created the first time its address is shown and
 * kept after that, so going back to it is immediate and finds it as it was left.
 */
export function router(routes: readonly Route[], rest: () => string, options: RouterOptions): () => Component {
    const views = new Map<string, Signal<Component>>();
    const shown = computed(() => {
        const path = rest();
        const found = match(routes, path);
        if (!found) {
            return signal(building(() => options.notFound(path)));
        }
        // Two routes can match the same part of an address, as "/a" and "/a/*" do, and each has a view of its own
        const key = `${found.route.pattern} ${found.matched}`;
        let view = views.get(key);
        if (!view || view.peek().destroyed) {
            // A view that could not be loaded is not kept, so that it is tried again the next time
            view = keptByCaller(() => building(() => createView(found, rest, options, () => views.delete(key))));
            views.set(key, view);
        }
        return view;
    });
    return () => shown.value.value;
}

function createView(found: Match, rest: () => string, options: RouterOptions, forget: () => void): Signal<Component> {
    const prefix = found.matched === "/" ? "" : found.matched;
    let lastRest = "/";
    const context: Matched<string> & Nested = {
        params: found.params,
        path: (options.base ?? "") + prefix,
        rest: () => {
            const path = rest();
            if (path === prefix || path.startsWith(prefix + "/")) {
                lastRest = path.slice(prefix.length) || "/";
            }
            return lastRest;
        },
    };
    const created = found.route.view(context);
    if (!(created instanceof Promise)) {
        return signal(created);
    }
    const loading = options.loading();
    const view = signal(loading);
    created.then(component => view.value = component, error => {
        console.error(`Could not load the view for ${context.path}`, error);
        forget();
        view.value = options.error(error);
    }).finally(() => loading.destroy());
    return view;
}
