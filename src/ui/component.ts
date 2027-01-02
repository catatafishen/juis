import {Emitter} from "../core/events.ts";
import {belongsToBuild, buildingLater, Effect, type Reactive, refuseInComputed, type Schedule, throwAny, untracked, viewsAre} from "../core/signals.ts";

type Tag = keyof HTMLElementTagNameMap;
/** A tag name, optionally followed by css classes: `"div.field.is-horizontal"`. */
export type TagSpec<K extends Tag = Tag> = K | `${K}.${string}`;

type Text = string | number | null | undefined | false;
/** What is left out where a child may be. */
type Nothing = null | undefined | false;
/**
 * What a function child may return: text, one component or a list of components, of which what is null, undefined or
 * false is left out. It is called again on changes.
 */
type DynamicChild = () => Text | Component | readonly (Component | Nothing)[];
export type Child = Component | Node | Text | DynamicChild;

/** An attribute is left out while its value is null, undefined or false, and stands without a value while it is true. */
type Attribute = string | number | boolean | null | undefined;
type Attributes<Names extends string> = { [Name in Names]?: Reactive<Attribute> };

type GlobalAttributes = Attributes<"id" | "title" | "tabindex" | "hidden" | "role" | "draggable" | "lang" | "dir" | "inert">;
type FormControlAttributes = Attributes<"name" | "disabled" | "required" | "autofocus">;
type TextControlAttributes = FormControlAttributes
    & Attributes<"value" | "placeholder" | "readonly" | "maxlength" | "minlength" | "autocomplete">;

/** The attributes that only some elements have. One that is missing here is added here, so that a name is checked. */
type ElementAttributes<E> =
    E extends HTMLInputElement ? TextControlAttributes
            & Attributes<"type" | "checked" | "min" | "max" | "step" | "multiple" | "accept" | "list" | "pattern" | "inputmode">
        : E extends HTMLTextAreaElement ? TextControlAttributes & Attributes<"rows" | "cols">
        : E extends HTMLSelectElement ? FormControlAttributes & Attributes<"value" | "multiple">
        : E extends HTMLOptionElement ? Attributes<"value" | "selected" | "disabled" | "label">
        : E extends HTMLButtonElement ? FormControlAttributes & { type?: "button" | "submit" | "reset" } & Attributes<"value">
        : E extends HTMLAnchorElement ? Attributes<"href" | "target" | "rel" | "download" | "referrerpolicy">
        : E extends HTMLLabelElement ? Attributes<"for">
        : E extends HTMLTableCellElement ? Attributes<"colspan" | "rowspan" | "scope">
        : E extends HTMLImageElement ? Attributes<"src" | "alt" | "width" | "height" | "loading" | "decoding" | "referrerpolicy">
        : E extends HTMLIFrameElement ? Attributes<"src" | "srcdoc" | "sandbox" | "width" | "height" | "referrerpolicy">
        : E extends HTMLFormElement ? Attributes<"action" | "method" | "novalidate" | "autocomplete">
        : E extends HTMLProgressElement ? Attributes<"value" | "max">
        // Not of a dialog, which showModal() opens as one
        : E extends HTMLDetailsElement ? Attributes<"open">
        : unknown;

/**
 * What an element is given besides its children: listeners (`onclick`), css classes, styles and attributes. The names
 * are checked against the kind of element, and anything else is an attribute for data or accessibility.
 */
export type Props<E extends HTMLElement = HTMLElement> = E extends unknown ? ElementProps<E> : never;

type ElementProps<E> = {
    [K in keyof HTMLElementEventMap as `on${K}`]?: (event: HTMLElementEventMap[K] & { readonly currentTarget: E }) => void;
} & {
    /** Css classes separated by spaces, or classes that are present while their value is true. */
    class?: string | Record<string, Reactive<boolean | null | undefined>>;
    style?: Record<string, Reactive<string | null | undefined>>;
} & GlobalAttributes & ElementAttributes<E> & { [Name in `data-${string}` | `aria-${string}`]?: Reactive<Attribute> };

/** Lets a stylesheet tell the elements of the application from markup it only displays, such as a template. */
const MARK = "juis";

/** Set as a property of the element: the attribute of the same name only gives the initial state. */
const ELEMENT_PROPERTIES = new Set(["value", "checked", "disabled", "selected"]);

/** What the value of a range has to fit: the browser changes one that does not. */
const RANGE_LIMITS = new Set(["min", "max", "step"]);

/** The tag and the classes of each spec: a table asks for the same few for every row. */
const specs = new Map<string, { tag: string; classes: string }>();

function createElement<E extends HTMLElement>(spec: string): E {
    let parts = specs.get(spec);
    if (!parts) {
        const [tag, ...classes] = spec.split(".");
        parts = {tag: tag!, classes: [...new Set([...classes.filter(Boolean), MARK])].join(" ")};
        specs.set(spec, parts);
    }
    const element = document.createElement(parts.tag) as E;
    element.className = parts.classes;
    return element;
}

const isNothing = (value: unknown): value is Nothing => value === null || value === undefined || value === false;

function setAttribute(element: HTMLElement, name: string, value: Attribute): void {
    const isLeftOut = isNothing(value);
    // A progress bar without a value says that it is not known how far it is, and the property can only say how far
    if (ELEMENT_PROPERTIES.has(name) && !(isLeftOut && element.localName === "progress")) {
        (element as unknown as Record<string, Attribute>)[name] = value ?? "";
    } else if (isLeftOut) {
        element.removeAttribute(name);
    } else {
        const text = value === true ? "" : String(value);
        // Written again, it would be a change of the page to the browser, and an iframe would load its `src` again. It is
        // compared with what the element has now, as code that is not of JuiS may have changed it.
        if (element.getAttribute(name) !== text) {
            element.setAttribute(name, text);
        }
    }
}

const optionsIn = (element: HTMLElement): Iterable<HTMLOptionElement> =>
    element.localName === "option" ? [element as HTMLOptionElement] : element.querySelectorAll("option");

/** What was thrown by things that are all done, or undefined, as nearly always: every component is shown with this. */
type Failures = unknown[] | undefined;

/** Does a step for each, also after one that fails, and gives the failures with what was thrown. */
function doForEach<T>(items: Iterable<T> | undefined, step: (item: T) => void, failures?: Failures): Failures {
    if (items) {
        for (const item of items) {
            try {
                step(item);
            } catch (error) {
                (failures ??= []).push(error);
            }
        }
    }
    return failures;
}

function throwFailures(failures: Failures, things: string): void {
    if (failures) {
        throwAny(failures, things);
    }
}

/** What failed to end in a list that a function child is about to show, which that tells once it shows the others. */
let failedToEnd: Failures;

function takeFailedToEnd(): Failures {
    const failures = failedToEnd;
    failedToEnd = undefined;
    return failures;
}

const optionOf = (select: HTMLSelectElement, value: string, options: Iterable<HTMLOptionElement> = select.options) =>
    [...options].some(option => option.value === value);

type Shown = Component | Node;
const nodeOf = (item: Shown): Node => item instanceof Component ? item.el : item;

/** The indexes of the most numbers that rise from one to the next, among them the one at `fixed` if there is one. */
function longestRising(numbers: readonly number[], fixed: number): Set<number> {
    /** For each length, the index where the run of that length ends that has the smallest end. */
    const ends: number[] = [];
    const before: number[] = [];
    numbers.forEach((number, index) => {
        if (fixed >= 0 && index !== fixed && index < fixed !== number < numbers[fixed]!) {
            return;
        }
        let [low, high] = [0, ends.length];
        while (low < high) {
            const middle = (low + high) >> 1;
            if (numbers[ends[middle]!]! < number) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        before[index] = ends[low - 1] ?? -1;
        ends[low] = index;
    });
    const rising = new Set<number>();
    for (let index = ends.at(-1) ?? -1; index >= 0; index = before[index]!) {
        rising.add(index);
    }
    return rising;
}

/** The function child that is being called, which the components it makes belong to. */
let makingFor: object | undefined;

function makeFor<T>(maker: object | undefined, make: () => T): T {
    const outer = makingFor;
    makingFor = maker;
    try {
        return make();
    } finally {
        makingFor = outer;
    }
}

/**
 * Makes components that are kept by whoever asked for them: a function child that is running does not own them, and
 * so does not destroy them when it stops returning them. This is for a function child that shows again later what
 * it made before.
 */
export const keptByCaller = <T>(make: () => T): T => makeFor(undefined, make);

/**
 * An element together with the components inside it. A component keeps working while it is not in the document: it
 * can be taken out and put back, and its effects wait meanwhile and catch up when it is shown again. What an effect
 * returned a function for is undone meanwhile. Only {@link destroy} ends it, and a component is destroyed with the
 * one it was last added to.
 */
export class Component<E extends HTMLElement = HTMLElement> extends Emitter {
    readonly el: E;
    // A page has thousands of components and most have none of these, so each is made when it is needed
    #children: Set<Component> | undefined;
    /** The children that were taken out. They are still destroyed with this component. */
    #removed: Set<Component> | undefined;
    #effects: Effect[] | undefined;
    #cleanups: (() => void)[] | undefined;
    #shows: (() => void)[] | undefined;
    #leaves: (() => void)[] | undefined;
    readonly #maker = makingFor;
    /**
     * Of a select that was given a value: the value while there is no option for it, as options are added after it was
     * given and may come from the server later still, and what the browser shows meanwhile. Of a range it is the same:
     * the value while the limits do not let it be shown.
     */
    #choice: { readonly missing: string | undefined; readonly shown: string } | undefined;
    /** Undefined until it is shown for the first time, and false once it was left. */
    #attached: boolean | undefined;
    #destroyed = false;

    constructor(element: E | TagSpec) {
        super();
        refuseInComputed();
        if (typeof element === "string") {
            this.el = createElement(element);
        } else {
            this.el = element;
            element.classList.add(MARK);
        }
    }

    /** Puts `root` into the document, which starts the effects of everything in it. */
    static mount<C extends Component>(root: C, target?: HTMLElement): C {
        target?.append(root.el);
        root.#setAttached(true);
        return root;
    }

    get attached(): boolean {
        return !!this.#attached;
    }

    get destroyed(): boolean {
        return this.#destroyed;
    }

    /** Adds a child at the end, or before `before`, and returns it so that it can be kept in a field. */
    add<C extends Child>(child: C, before?: Component): C {
        const reference = before?.el ?? null;
        if (child instanceof Component) {
            const choice = this.#choice?.missing === undefined ? undefined : this.#chosen();
            try {
                this.#adopt(child);
            } finally {
                // Also when an effect of it failed on being shown
                if (!child.#destroyed) {
                    this.el.insertBefore(child.el, reference);
                }
            }
            if (choice !== undefined) {
                this.#chooseAgain(choice, optionsIn(child.el));
            }
        } else if (typeof child === "function") {
            this.#addDynamic(child, reference);
        } else if (child instanceof Node) {
            this.el.insertBefore(child, reference);
        } else if (!isNothing(child)) {
            this.el.insertBefore(document.createTextNode(String(child)), reference);
        }
        return child;
    }

    /**
     * Takes a child out without destroying it. Its events still reach this component, it can be added again here or
     * somewhere else, and it is destroyed with this component unless it was.
     */
    detach(child: Component): void {
        if (this.#children?.delete(child)) {
            (this.#removed ??= new Set()).add(child);
            child.el.remove();
            child.#setAttached(false);
        }
    }

    set(props: Props<E>): this {
        const {class: classes, style} = props as Props;
        if (typeof classes === "string") {
            // No class at all is a text too, as where a class is there under a condition
            this.el.classList.add(...classes.split(" ").filter(Boolean));
        } else {
            for (const name in classes) {
                this.#bind(classes[name], isOn => this.el.classList.toggle(name, !!isOn));
            }
        }
        for (const name in style) {
            this.#bind(style[name], styleValue =>
                styleValue ? this.el.style.setProperty(name, styleValue) : this.el.style.removeProperty(name));
        }
        for (const [key, value] of Object.entries(props)) {
            if (key === "class" || key === "style" || key === "value") {
                continue;
            }
            if (key.startsWith("on") && typeof value === "function") {
                this.el.addEventListener(key.slice(2), value as EventListener);
            } else {
                this.#bind(value as Reactive<Attribute>, RANGE_LIMITS.has(key) ? limit => this.#setLimit(key, limit)
                    : attribute => setAttribute(this.el, key, attribute));
            }
        }
        if ("value" in props) {
            // Last, as the browser fits it to the kind and the limits that an input has by then
            this.#bind(props.value as Reactive<Attribute>, value => this.#setValue(value));
        }
        return this;
    }

    /**
     * An effect that belongs to this component: it waits while the component is not shown and ends with it. What it
     * returns, if that is a function, undoes what it did: before it runs again, when it ends, and each time the
     * component is taken from the page. It then runs again when the component is shown again, so what it did to the
     * whole page, as its background, does not stay behind for the next view.
     *
     * With a schedule it catches up when the schedule says so, which is for effects that are costly to run. Of a
     * component that was destroyed, as while something was waited for, it runs this once and has ended then.
     */
    effect(body: () => unknown, schedule?: Schedule): Effect {
        const effect = new Effect(body, schedule);
        if (this.#destroyed) {
            effect.dispose();
            return effect;
        }
        if (this.#attached === false) {
            // As after something was waited for, when the user has gone on to another view
            effect.leave();
        } else if (!this.#attached) {
            effect.pause();
        }
        (this.#effects ??= []).push(effect);
        return effect;
    }

    /**
     * Runs `cleanup` when the component is destroyed, and at once if it was already: for what belongs to the component
     * alone, as an observer of its element. The view of a route is kept when it is left, and destroyed only when its
     * router is. What must not last behind another view is undone by what {@link effect} or {@link onShow} returned.
     */
    onDestroy(cleanup: () => void): void {
        if (this.#destroyed) {
            cleanup();
            return;
        }
        (this.#cleanups ??= []).push(cleanup);
    }

    /**
     * Runs `start` once each time the component is shown, at once if it is shown now, and what `start` returns when it
     * is taken from the page or destroyed: for what must not go on behind a view that is kept but not shown, such as a
     * timer or a listener of the window. The component is in the document by then.
     *
     * Nothing that `start` reads is followed, so the read rule holds in it as it does in a build: what depends on a
     * value that can change is an {@link effect}, and a value as it is now is read in `once`.
     */
    onShow(start: () => unknown): void {
        if (this.#destroyed) {
            return;
        }
        const isBuild = belongsToBuild();
        let running: { stop?: unknown } | undefined;
        const end = ({stop}: { stop?: unknown }) => {
            if (typeof stop === "function") {
                (stop as () => void)();
            }
        };
        const show = () => {
            if (running || !this.#attached) {
                return;
            }
            const started: { stop?: unknown } = running = {};
            buildingLater(() => {
                started.stop = start();
            }, isBuild);
            // It may have been taken from the page by what `start` did, as by going to another address
            if (running !== started) {
                end(started);
            }
        };
        (this.#shows ??= []).push(show);
        this.onLeave(() => {
            const stopped = running;
            running = undefined;
            end(stopped ?? {});
        });
        show();
    }

    /**
     * Runs `left` each time the component is taken from the page, also when that is by destroying it: for what must
     * not go on behind a view that is kept but not shown, such as a camera. It runs at once if the component was
     * destroyed already.
     */
    onLeave(left: () => void): void {
        if (this.#destroyed) {
            left();
            return;
        }
        (this.#leaves ??= []).push(left);
    }

    destroy(): void {
        if (this.#destroyed) {
            return;
        }
        // All of it ends, also when something of it fails to
        let failures = this.#attached ? doForEach(this.#leaves, left => left()) : undefined;
        this.#destroyed = true;
        this.#attached = false;
        failures = doForEach(this.#effects, effect => effect.dispose(), failures);
        failures = doForEach([...this.#children ?? [], ...this.#removed ?? []], child => child.destroy(), failures);
        failures = doForEach(this.#cleanups, cleanup => cleanup(), failures);
        this.#children = this.#removed = undefined;
        const around = this.parent instanceof Component ? this.parent : undefined;
        if (around && !around.#destroyed) {
            around.#release(this);
        }
        // Else it goes with the element around it: the page is changed once, and not for each element in what ends
        if (!around?.destroyed || this.el.parentNode !== around.el) {
            this.el.remove();
        }
        throwFailures(failures, "parts of a view that was destroyed");
    }

    #setValue(value: Attribute): void {
        if (this.#isRange()) {
            this.#setRange(String(value ?? ""));
            return;
        }
        setAttribute(this.el, "value", value);
        const select = this.el as unknown as HTMLSelectElement;
        if (this.el.localName === "select" && !select.multiple) {
            const given = String(value ?? "");
            this.#choice = {missing: optionOf(select, given) ? undefined : given, shown: select.value};
        }
    }

    #isRange(): boolean {
        return this.el.localName === "input" && (this.el as unknown as HTMLInputElement).type === "range";
    }

    #setRange(given: string): void {
        const range = this.el as unknown as HTMLInputElement;
        range.value = given;
        this.#choice = {missing: range.value === given ? undefined : given, shown: range.value};
    }

    /**
     * The limits and the value of a range each follow their own signals, in an order that nobody decides. A value that
     * came before its limits was made to fit the old ones, so it is set again after each of them.
     */
    #setLimit(name: string, limit: Attribute): void {
        const chosen = this.#isRange() ? this.#chosen() : undefined;
        setAttribute(this.el, name, limit);
        if (chosen !== undefined) {
            this.#setRange(chosen);
        }
    }

    /** The select that what is in this element is an option of. */
    #select(): Component {
        return this.el.localName === "optgroup" && this.parent instanceof Component ? this.parent : this;
    }

    /**
     * What is to be chosen when the options of a select or the limits of a range are others: what it was given, or what
     * the user chose since.
     */
    #chosen(): string | undefined {
        if (!this.#choice) {
            return undefined;
        }
        const {missing, shown} = this.#choice;
        const {value} = this.el as unknown as HTMLSelectElement;
        return value === shown ? missing ?? value : value;
    }

    /** Chooses it again when there is an option for it: among `options`, or else among all that the select has. */
    #chooseAgain(choice: string | undefined, options?: Iterable<HTMLOptionElement>): void {
        if (choice === undefined) {
            return;
        }
        const select = this.el as unknown as HTMLSelectElement;
        const isThere = optionOf(select, choice, options);
        if (isThere && select.value !== choice) {
            select.value = choice;
        }
        this.#choice = {missing: isThere ? undefined : choice, shown: select.value};
    }

    #release(child: Component): void {
        this.#children?.delete(child);
        this.#removed?.delete(child);
    }

    #bind<T>(value: Reactive<T>, apply: (value: T) => void): void {
        if (typeof value === "function") {
            this.effect(() => apply((value as () => T)()));
        } else {
            apply(value);
        }
    }

    #adopt(child: Component): void {
        if (child.#destroyed) {
            throw new Error("A destroyed component cannot be added. A function child destroys what it made itself "
                + "once it no longer returns it. What is shown again later is made in keptByCaller(() => …), or outside the "
                + "function; a list whose items come and go is each(items, render).");
        }
        if (child.parent instanceof Component) {
            child.parent.#release(child);
        }
        child.parent = this;
        if (this.#destroyed) {
            // It would never be ended otherwise
            child.destroy();
            return;
        }
        (this.#children ??= new Set()).add(child);
        child.#setAttached(this.#attached);
    }

    /**
     * A function child owns the components that were made while it ran: one that it returned before and does not
     * return any more is destroyed. A component from elsewhere is only taken out, since whoever made it may show it
     * again.
     */
    #addDynamic(render: DynamicChild, reference: Node | null): void {
        /** Marks the place of what is no text. Most function children give a text always, which marks its place itself. */
        let end: Node | undefined;
        let text: CharacterData | undefined;
        let onlyText: readonly Node[] | undefined;
        const self = {};
        let shown: readonly Shown[] = [];
        const drop = (item: Shown) => {
            if (!(item instanceof Component)) {
                (item as ChildNode).remove();
            } else if (item.#maker === self) {
                item.destroy();
            } else {
                this.detach(item);
            }
        };
        const hasOptions = this.el.localName === "select" || this.el.localName === "optgroup";
        this.effect(() => {
            const select = hasOptions ? this.#select() : undefined;
            // As it is before the function destroys any of the options
            const choice = select ? select.#chosen() : undefined;
            const rendered = makeFor(self, render);
            let next: readonly Shown[];
            if (rendered instanceof Component) {
                next = [rendered];
            } else if (Array.isArray(rendered)) {
                const isShown = (item: Component | Nothing): item is Component => !isNothing(item);
                const list = rendered as readonly (Component | Nothing)[];
                next = list.every(isShown) ? list : list.filter(isShown);
            } else {
                const data = isNothing(rendered) ? "" : String(rendered as string | number);
                if (!text) {
                    text = document.createTextNode(data);
                    onlyText = [text];
                } else if (text.data !== data) {
                    // Only then, as the browser lays out again what is set, also when it is the same
                    text.data = data;
                }
                if (shown === onlyText) {
                    throwFailures(takeFailedToEnd(), "items of a list");
                    return;
                }
                next = onlyText!;
                if (!end) {
                    this.el.insertBefore(text, reference);
                    shown = next;
                    throwFailures(takeFailedToEnd(), "items of a list");
                    return;
                }
            }
            end ??= this.el.insertBefore(document.createComment(""), text ? text.nextSibling : reference);
            const last = end;
            let failures = takeFailedToEnd();
            untracked(() => {
                const staying = new Set(next);
                failures = doForEach(shown.filter(item => !staying.has(item)), drop, failures);
                this.#moveFewest(shown.filter(item => staying.has(item)), next, last);
                let following: Node = last;
                for (let index = next.length - 1; index >= 0; index--) {
                    const item = next[index]!;
                    const node = nodeOf(item);
                    if (item instanceof Component && !this.#children?.has(item)) {
                        try {
                            this.#adopt(item);
                        } catch (error) {
                            (failures ??= []).push(error);
                            if (item.#destroyed) {
                                continue;
                            }
                        }
                    }
                    // A node that is already in place is left alone: moving it would take the focus from an input
                    if (node.parentNode !== this.el || node.nextSibling !== following) {
                        this.el.insertBefore(node, following);
                    }
                    following = node;
                }
                if (select) {
                    select.#chooseAgain(choice);
                }
            });
            shown = next;
            throwFailures(failures, "parts of a view");
        });
    }

    /**
     * Puts what was shown already in its new order by moving as little of it as can be, as the browser lays out
     * again what is moved. What has the focus is not moved, which would take the focus from it.
     */
    #moveFewest(kept: readonly Shown[], next: readonly Shown[], end: Node): void {
        let found = 0;
        next.forEach(item => item === kept[found] && found++);
        if (found === kept.length) {
            return;
        }
        const places = new Map(kept.filter(item => nodeOf(item).parentNode === this.el).map((item, place) => [item, place]));
        const moved = next.filter(item => places.has(item));
        let focused: Node | null = document.activeElement;
        while (focused && focused.parentNode !== this.el) {
            focused = focused.parentNode;
        }
        const staying = longestRising(moved.map(item => places.get(item)!), moved.findIndex(item => nodeOf(item) === focused));
        let following = end;
        for (let index = moved.length - 1; index >= 0; index--) {
            const node = nodeOf(moved[index]!);
            if (!staying.has(index)) {
                this.el.insertBefore(node, following);
            }
            following = node;
        }
    }

    /** Takes over whether the component that this one is in is shown. */
    #setAttached(around: boolean | undefined): void {
        const before = this.#attached;
        // One that was shown somewhere is left when it is put into what was not shown yet
        const attached = around ?? (before === undefined ? undefined : false);
        if (attached === before || this.#destroyed) {
            return;
        }
        this.#attached = attached;
        // All of it is shown or taken out, also when something of it fails
        let failures = doForEach(this.#effects, effect => attached ? effect.resume() : effect.leave());
        failures = doForEach(this.#children, child => child.#setAttached(attached), failures);
        failures = doForEach(attached ? this.#shows : before ? this.#leaves : undefined, step => step(), failures);
        throwFailures(failures, "parts of a view");
    }
}

viewsAre(value => value instanceof Component);

/** Whether the first thing that an element is given says what it is like, and is not its first child. */
export const isProps = (value: unknown): value is Props =>
    typeof value === "object" && value !== null && !(value instanceof Component) && !(value instanceof Node);

/** Creates an element: `h("button.button", {type: "button", onclick}, "Save")`. */
export function h<K extends Tag>(spec: TagSpec<K>, props: Props<HTMLElementTagNameMap[K]>, ...children: Child[]): Component<HTMLElementTagNameMap[K]>;
export function h<K extends Tag>(spec: TagSpec<K>, ...children: Child[]): Component<HTMLElementTagNameMap[K]>;
export function h<K extends Tag>(spec: TagSpec<K>, ...content: (Props<HTMLElementTagNameMap[K]> | Child)[]): Component<HTMLElementTagNameMap[K]> {
    const component = new Component<HTMLElementTagNameMap[K]>(spec);
    content.forEach((item, index) => index === 0 && isProps(item)
        ? component.set(item as Props<HTMLElementTagNameMap[K]>) : component.add(item as Child));
    return component;
}

/**
 * A function child that is made again only when its key is another value, whatever else `make` reads:
 * `keyed(() => bill.locked, locked => billForms(bill, locked))`. What it made before is destroyed then. For a key that
 * nothing is shown for, `make` gives null, undefined or false.
 */
export function keyed<K, Made extends Component | Nothing>(key: () => K, make: (key: K) => Made): () => Made {
    let made: { key: K; component: Made } | undefined;
    return () => {
        const next = key();
        // One that the function child showed something else in the place of was destroyed with that
        if (!made || (made.component && made.component.destroyed) || !Object.is(made.key, next)) {
            made = {key: next, component: buildingLater(() => make(next))};
        }
        return made.component;
    };
}

/**
 * A list of components for a function child, one per item. The component of an item is kept for as long as the item
 * is in the list and destroyed when it leaves.
 */
export function each<T>(items: () => readonly T[], render: (item: T) => Component): () => Component[] {
    let rendered = new Map<T, Component>();
    return () => {
        const next = new Map<T, Component>();
        items().forEach(item => {
            const known = rendered.get(item);
            // One that the function child showed something else in the place of was destroyed with that
            next.set(item, known && !known.destroyed ? known : buildingLater(() => render(item)));
        });
        const before = rendered;
        rendered = next;
        const failures = doForEach(before, ([item, component]) => next.has(item) || component.destroy(), failedToEnd);
        if (makingFor) {
            failedToEnd = failures;
        } else {
            throwFailures(failures, "items of a list");
        }
        return [...next.values()];
    };
}
