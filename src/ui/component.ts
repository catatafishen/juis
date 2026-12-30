import {Emitter} from "../core/events.ts";
import {buildingLater, Effect, type Reactive, type Schedule, untracked, viewsAre} from "../core/signals.ts";

type Tag = keyof HTMLElementTagNameMap;
/** A tag name, optionally followed by css classes: `"div.field.is-horizontal"`. */
export type TagSpec<K extends Tag = Tag> = K | `${K}.${string}`;

type Text = string | number | null | undefined | false;
/** What a function child may return: text, one component or a list of components. It is called again on changes. */
type DynamicChild = () => Text | Component | readonly Component[];
export type Child = Component | Node | Text | DynamicChild;

/** An attribute is left out while its value is null, undefined or false, and stands without a value while it is true. */
type Attribute = string | number | boolean | null | undefined;
type Attributes<Names extends string> = { [Name in Names]?: Reactive<Attribute> };

type GlobalAttributes = Attributes<"id" | "title" | "tabindex" | "hidden" | "role" | "draggable" | "lang" | "dir">;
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
        : E extends HTMLAnchorElement ? Attributes<"href" | "target" | "rel" | "download">
        : E extends HTMLLabelElement ? Attributes<"for">
        : E extends HTMLTableCellElement ? Attributes<"colspan" | "rowspan" | "scope">
        : E extends HTMLImageElement ? Attributes<"src" | "alt" | "width" | "height" | "loading">
        : E extends HTMLIFrameElement ? Attributes<"src" | "srcdoc" | "sandbox" | "width" | "height">
        : E extends HTMLFormElement ? Attributes<"action" | "method" | "novalidate" | "autocomplete">
        : E extends HTMLProgressElement ? Attributes<"value" | "max">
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

/** Set as a property of the element: the attribute of the same name only gives the initial state. */
const ELEMENT_PROPERTIES = new Set(["value", "checked", "disabled", "selected"]);

function createElement<E extends HTMLElement>(spec: string): E {
    const [tag, ...classes] = spec.split(".");
    const element = document.createElement(tag!) as E;
    if (classes.length > 0) {
        element.className = classes.join(" ");
    }
    return element;
}

function setAttribute(element: HTMLElement, name: string, value: Attribute): void {
    if (ELEMENT_PROPERTIES.has(name)) {
        (element as unknown as Record<string, Attribute>)[name] = value ?? "";
    } else if (value === null || value === undefined || value === false) {
        element.removeAttribute(name);
    } else {
        element.setAttribute(name, value === true ? "" : String(value));
    }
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
 * can be taken out and put back, and its effects wait meanwhile and catch up when it is shown again. Only
 * {@link destroy} ends it, and a component is destroyed with the one it was last added to.
 */
export class Component<E extends HTMLElement = HTMLElement> extends Emitter {
    readonly el: E;
    readonly #children = new Set<Component>();
    /** The children that were taken out. They are still destroyed with this component. */
    readonly #removed = new Set<Component>();
    readonly #effects = new Set<Effect>();
    readonly #cleanups: (() => void)[] = [];
    readonly #leaves: (() => void)[] = [];
    readonly #maker = makingFor;
    #attached = false;
    #destroyed = false;

    constructor(element: E | TagSpec) {
        super();
        this.el = typeof element === "string" ? createElement(element) : element;
        // Lets a stylesheet tell the elements of the application from markup it only displays, such as a template
        this.el.classList.add("juis");
    }

    /** Puts `root` into the document, which starts the effects of everything in it. */
    static mount<C extends Component>(root: C, target?: HTMLElement): C {
        target?.append(root.el);
        root.#setAttached(true);
        return root;
    }

    get attached(): boolean {
        return this.#attached;
    }

    get destroyed(): boolean {
        return this.#destroyed;
    }

    /** Adds a child at the end, or before `before`, and returns it so that it can be kept in a field. */
    add<C extends Child>(child: C, before?: Component): C {
        const reference = before?.el ?? null;
        if (child instanceof Component) {
            this.#adopt(child);
            this.el.insertBefore(child.el, reference);
        } else if (typeof child === "function") {
            this.#addDynamic(child, reference);
        } else if (child instanceof Node) {
            this.el.insertBefore(child, reference);
        } else if (child !== null && child !== undefined && child !== false) {
            this.el.insertBefore(document.createTextNode(String(child)), reference);
        }
        return child;
    }

    /**
     * Takes a child out without destroying it. Its events still reach this component, it can be added again here or
     * somewhere else, and it is destroyed with this component unless it was.
     */
    detach(child: Component): void {
        if (this.#children.delete(child)) {
            this.#removed.add(child);
            child.el.remove();
            child.#setAttached(false);
        }
    }

    set(props: Props<E>): this {
        const {class: classes, style, ...others} = props as Props;
        if (typeof classes === "string") {
            // No class at all is a text too, as where a class is there under a condition
            this.el.classList.add(...classes.split(" ").filter(Boolean));
        } else {
            Object.entries(classes ?? {}).forEach(([name, on]) =>
                this.#bind(on, isOn => this.el.classList.toggle(name, !!isOn)));
        }
        Object.entries(style ?? {}).forEach(([name, value]) => this.#bind(value, styleValue =>
            styleValue ? this.el.style.setProperty(name, styleValue) : this.el.style.removeProperty(name)));
        for (const [key, value] of Object.entries(others)) {
            if (key.startsWith("on") && typeof value === "function") {
                this.el.addEventListener(key.slice(2), value as EventListener);
            } else {
                this.#bind(value as Reactive<Attribute>, attribute => setAttribute(this.el, key, attribute));
            }
        }
        return this;
    }

    /**
     * An effect that belongs to this component: it waits while the component is not shown and ends with it. With a
     * schedule it catches up when the schedule says so, which is for effects that are costly to run.
     */
    effect(body: () => unknown, schedule?: Schedule): Effect {
        const effect = new Effect(body, schedule);
        if (!this.#attached) {
            effect.pause();
        }
        this.#effects.add(effect);
        return effect;
    }

    onDestroy(cleanup: () => void): void {
        this.#cleanups.push(cleanup);
    }

    /**
     * Runs `left` each time the component is taken from the page, also when that is by destroying it: for what must
     * not go on behind a view that is kept but not shown, such as a camera.
     */
    onLeave(left: () => void): void {
        this.#leaves.push(left);
    }

    destroy(): void {
        if (this.#destroyed) {
            return;
        }
        if (this.#attached) {
            this.#leaves.forEach(left => left());
        }
        this.#destroyed = true;
        this.#effects.forEach(effect => effect.dispose());
        [...this.#children, ...this.#removed].forEach(child => child.destroy());
        this.#cleanups.forEach(cleanup => cleanup());
        if (this.parent instanceof Component) {
            this.parent.#release(this);
        }
        this.el.remove();
    }

    #release(child: Component): void {
        this.#children.delete(child);
        this.#removed.delete(child);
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
        this.#children.add(child);
        child.#setAttached(this.#attached);
    }

    /**
     * A function child owns the components that were made while it ran: one that it returned before and does not
     * return any more is destroyed. A component from elsewhere is only taken out, since whoever made it may show it
     * again.
     */
    #addDynamic(render: DynamicChild, reference: Node | null): void {
        const end = this.el.insertBefore(document.createComment(""), reference);
        const text = document.createTextNode("");
        const self = {};
        let shown: readonly (Component | Node)[] = [];
        const drop = (item: Component | Node) => {
            if (!(item instanceof Component)) {
                (item as ChildNode).remove();
            } else if (item.#maker === self) {
                item.destroy();
            } else {
                this.detach(item);
            }
        };
        this.effect(() => {
            const rendered = makeFor(self, render);
            let next: readonly (Component | Node)[];
            if (rendered instanceof Component) {
                next = [rendered];
            } else if (Array.isArray(rendered)) {
                next = rendered as readonly Component[];
            } else {
                text.data = rendered === null || rendered === undefined || rendered === false ? "" : String(rendered as string | number);
                next = [text];
            }
            untracked(() => {
                const staying = new Set(next);
                shown.filter(item => !staying.has(item)).forEach(drop);
                let following: Node = end;
                for (const item of next.toReversed()) {
                    const node = item instanceof Component ? item.el : item;
                    if (item instanceof Component) {
                        this.#adopt(item);
                    }
                    // A node that is already in place is left alone: moving it would take the focus from an input
                    if (node.parentNode !== this.el || node.nextSibling !== following) {
                        this.el.insertBefore(node, following);
                    }
                    following = node;
                }
            });
            shown = next;
        });
    }

    #setAttached(attached: boolean): void {
        if (attached === this.#attached || this.#destroyed) {
            return;
        }
        this.#attached = attached;
        this.#effects.forEach(effect => attached ? effect.resume() : effect.pause());
        this.#children.forEach(child => child.#setAttached(attached));
        if (!attached) {
            this.#leaves.forEach(left => left());
        }
    }
}

viewsAre(value => value instanceof Component);

const isProps = (value: unknown): value is Props =>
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
 * `keyed(() => bill.locked, locked => billForms(bill, locked))`. What it made before is destroyed then.
 */
export function keyed<K>(key: () => K, make: (key: K) => Component): () => Component {
    let made: { key: K; component: Component } | undefined;
    return () => {
        const next = key();
        if (!made || !Object.is(made.key, next)) {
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
        items().forEach(item => next.set(item, rendered.get(item) ?? buildingLater(() => render(item))));
        rendered.forEach((component, item) => next.has(item) || component.destroy());
        rendered = next;
        return [...next.values()];
    };
}
