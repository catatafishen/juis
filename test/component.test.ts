import "./dom.ts";
import {test} from "node:test";
import assert from "node:assert/strict";
import {building, effect, once, onMisuse, signal, untracked} from "../src/core/signals.ts";
import {eventType} from "../src/core/events.ts";
import {Component, each, h, keptByCaller, keyed} from "../src/ui/component.ts";

const mounted = <C extends Component>(component: C): C => Component.mount(component, document.body);

test("a keyed child is made again for another key only, and what it made before is destroyed", () => {
    const locked = signal(false);
    const name = signal("Bill");
    const made: Component[] = [];
    const view = mounted(h("div", keyed(() => locked.value, isLocked => {
        made.push(h("span", `${once(() => name.value)} ${isLocked ? "locked" : "open"}`));
        return made.at(-1)!;
    })));
    name.value = "Invoice";
    assert.equal(view.el.textContent, "Bill open");
    locked.value = true;
    assert.equal(view.el.textContent, "Invoice locked");
    assert.deepEqual(made.map(component => component.destroyed), [true, false]);
});

test("what is built reads a value that can change where it is followed, or once, and anything else is an error", () => {
    const name = signal("Bill");
    const items = signal<string[]>([]);
    const stale = /read while a view was built.*once\(/;
    assert.throws(() => building(() => mounted(h("div", keyed(() => 1, () => h("span", name.value))))), stale);
    const list = building(() => mounted(h("div", each(() => items.value, item => h("span", item, name.value)))));
    // What a view builds later is built as the view was
    assert.throws(() => items.value = ["b"], stale);
    list.destroy();
    // A view is not made in once, where it would not be held to what it reads, nor what it builds later
    assert.throws(() => building(() => once(() => h("div", name.value))), /once\(\.\.\.\) gave a view/);
    // An effect that no component ends is not made while a view is built
    assert.throws(() => building(() => effect(() => name.value)), /effect\(\.\.\.\) was called while a view was built/);
    // Not depending on a value is not the same as meaning the value as it is now
    assert.throws(() => building(() => untracked(() => name.value)), stale);
    const reported: Error[] = [];
    onMisuse(problem => reported.push(problem));
    assert.equal(building(() => name.value), "Bill");
    onMisuse(problem => {
        throw problem;
    });
    assert.equal(reported.length, 1);
    let clicked = "";
    const view = building(() => mounted(h("div", keyed(() => 1, () => h("button", {onclick: () => clicked = name.value},
        () => name.value, " ", once(() => name.value))))));
    name.value = "Invoice";
    assert.equal(view.el.textContent, "Invoice Bill");
    view.el.querySelector("button")!.click();
    assert.equal(clicked, "Invoice");
    // Changing a value is no read of it
    const count = signal(0);
    building(() => count.update(value => value + 1));
    assert.equal(count.peek(), 1);
});

test("h creates an element with classes, attributes, listeners and children", () => {
    let clicks = 0;
    const button = h("button.button.is-small", {type: "button", title: "Edit", onclick: () => clicks++}, "Edit");
    assert.equal(button.el.outerHTML, `<button class="button is-small juis" type="button" title="Edit">Edit</button>`);
    button.el.click();
    assert.equal(clicks, 1);
    assert.equal(h("span", {class: ""}).set({class: "is-bold  is-wide"}).el.className, "juis is-bold is-wide");
});

test("reactive text, attributes and classes follow their signals", () => {
    const name = signal("Stock");
    const hidden = signal(false);
    const view = mounted(h("span", {
        title: () => name.value,
        class: {"is-hidden": () => hidden.value}
    }, () => name.value));
    name.value = "Lager";
    hidden.value = true;
    assert.equal(view.el.getAttribute("title"), "Lager");
    assert.equal(view.el.textContent, "Lager");
    assert.equal(view.el.className, "juis is-hidden");
});

test("a component that is taken out catches up when it is put back", () => {
    const name = signal("a");
    let paints = 0;
    const parent = mounted(h("div"));
    const child = parent.add(h("span", () => {
        paints++;
        return name.value;
    }));
    parent.detach(child);
    name.value = "b";
    name.value = "c";
    assert.equal(paints, 1);
    parent.add(child);
    assert.equal(child.el.textContent, "c");
    assert.equal(paints, 2);
});

test("an event from a component that was taken out still reaches its parent", () => {
    const saved = eventType<string>("saved");
    const parent = mounted(h("div"));
    const child = parent.add(h("span"));
    const received: string[] = [];
    parent.on(saved, name => void received.push(name));
    parent.detach(child);
    child.emit(saved, "bill");
    assert.deepEqual(received, ["bill"]);
});

test("a request is answered by the nearest handler and rejected without one", async () => {
    const confirm = eventType<string, boolean>("confirm");
    const root = mounted(h("div"));
    const leaf = root.add(h("div")).add(h("span"));
    await assert.rejects(leaf.ask(confirm, "Delete?"), /Nothing handled the request "confirm"/);
    root.on(confirm, question => question === "Delete?");
    assert.equal(await leaf.ask(confirm, "Delete?"), true);
});

test("each keeps the component of an item and destroys it when the item leaves", () => {
    const items = signal(["a", "b", "c"]);
    const created: string[] = [];
    const list = mounted(h("ul", each(() => items.value, item => {
        created.push(item);
        return h("li", item);
    })));
    const [first, second] = [...list.el.children];
    items.value = ["c", "a"];
    assert.equal(list.el.textContent, "ca");
    assert.equal(list.el.children[1], first);
    assert.equal(second!.parentNode, null);
    assert.deepEqual(created, ["a", "b", "c"]);
});

test("a function child can switch between components without destroying them", () => {
    const showFirst = signal(true);
    const first = h("p", "first");
    const second = h("p", "second");
    const view = mounted(h("div", () => showFirst.value ? first : second));
    showFirst.value = false;
    assert.equal(view.el.textContent, "second");
    assert.equal(first.destroyed, false);
    showFirst.value = true;
    assert.equal(view.el.firstElementChild, first.el);
});

test("a function child destroys what it made once it no longer returns it", () => {
    const name = signal("a");
    const made: Component[] = [];
    const view = mounted(h("div", () => {
        const item = h("p", name.value);
        made.push(item);
        return item;
    }));
    name.value = "b";
    assert.equal(view.el.textContent, "b");
    assert.deepEqual(made.map(item => item.destroyed), [true, false]);
});

test("a kept view is told each time it leaves the page, and once more when it is destroyed while shown", () => {
    const shown = signal(true);
    let left = 0;
    const page = keptByCaller(() => h("p", h("span", "inside")));
    page.onLeave(() => left++);
    const view = mounted(h("div", () => shown.value ? page : null));
    shown.value = false;
    assert.equal(left, 1);
    shown.value = true;
    assert.equal(left, 1);
    view.destroy();
    assert.equal(left, 2);
});

test("what a function child keeps can be shown again, and what it did not keep cannot", () => {
    const shown = signal(true);
    let keptPage: Component | undefined;
    const view = mounted(h("div", () => shown.value ? keptPage ??= keptByCaller(() => h("p", "page")) : null));
    shown.value = false;
    shown.value = true;
    assert.equal(view.el.textContent, "page");

    let lostPage: Component | undefined;
    const broken = mounted(h("div", () => shown.value ? lostPage ??= h("p", "page") : null));
    shown.value = false;
    assert.throws(() => shown.value = true, /A destroyed component cannot be added/);
    broken.destroy();
});

test("a child that was taken out is destroyed with the component it was taken out of", () => {
    const parent = mounted(h("div"));
    const child = parent.add(h("span"));
    const moved = parent.add(h("span"));
    parent.detach(child);
    parent.detach(moved);
    const other = mounted(h("div", moved));
    parent.destroy();
    assert.equal(child.destroyed, true);
    assert.equal(moved.destroyed, false);
    other.destroy();
});

test("the properties of an element are checked against the kind of element", () => {
    const input = h("input.input", {type: "number", step: 1, "data-header": "Price", oninput: event => event.currentTarget.value});
    assert.equal(input.el.getAttribute("step"), "1");
    // @ts-expect-error a listener with a misspelt name
    h("button", {onclik: () => {}});
    // @ts-expect-error an attribute that no element has
    h("div", {colour: "red"});
    // @ts-expect-error an attribute of another kind of element
    h("div", {href: "/"});
    // @ts-expect-error a kind of button that there is not
    h("button", {type: "text"});
    // @ts-expect-error a property of a DOM node is no attribute
    h("div", {textContent: "text"});
});

test("destroy ends the effects of a component and of its children", () => {
    const name = signal("a");
    let paints = 0;
    const parent = mounted(h("div"));
    parent.add(h("span", () => {
        paints++;
        return name.value;
    }));
    parent.destroy();
    name.value = "b";
    assert.equal(paints, 1);
    assert.equal(parent.el.parentNode, null);
});

test("what is destroyed is taken from the page as one, and a component in it ends in its own way", () => {
    const log: string[] = [];

    class Panel extends Component {
        override destroy(): void {
            log.push("own destroy");
            super.destroy();
        }
    }

    const parent = mounted(h("div"));
    const panel = parent.add(new Panel("section"));
    panel.onDestroy(() => log.push(`in the page: ${panel.el.isConnected}`));
    // One whose element was put somewhere else, as a dialog
    const dialog = parent.add(h("dialog"));
    document.body.append(dialog.el);
    parent.destroy();
    assert.deepEqual(log, ["own destroy", "in the page: true"]);
    assert.equal(parent.el.isConnected, false);
    assert.equal(dialog.el.isConnected, false);
    assert.equal(dialog.destroyed, true);
});

test("a list in another order moves as few elements as it can, and never the one with the focus", () => {
    const items = signal(["a", "b", "c", "d", "e"]);
    const list = mounted(h("ul", each(() => items.value, item => h("li", h("button", item)))));
    let moves = 0;
    const {insertBefore} = list.el;
    list.el.insertBefore = function <T extends Node>(this: Node, node: T, child: Node | null): T {
        moves++;
        return insertBefore.call(this, node, child) as T;
    };
    const show = (order: string): number => {
        moves = 0;
        items.value = [...order];
        assert.equal(list.el.textContent, order);
        return moves;
    };
    assert.equal(show("eabcd"), 1);
    assert.equal(show("dabce"), 2);
    assert.equal(show("dabce"), 0);
    assert.equal(show("abce"), 0);
    assert.equal(show("xabcye"), 2);
    // With the focus in "e", everything that it passes is moved and it is not
    const button = [...list.el.querySelectorAll("button")].at(-1)!;
    button.focus();
    assert.equal(show("exabcy"), 5);
    assert.equal(document.activeElement, button);
    list.destroy();
});
