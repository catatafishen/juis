import "./dom.ts";
import {test} from "node:test";
import assert from "node:assert/strict";
import {building, computed, effect, once, onMisuse, signal, untracked} from "../src/core/signals.ts";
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

test("a keyed child may show nothing for a key", () => {
    const open = signal(0);
    let made = 0;
    const box = Component.mount(h("div", "a", keyed(() => open.value % 3, key => {
        made++;
        return key === 0 ? null : key === 1 ? h("b", "one") : undefined;
    }), "z"));
    assert.deepEqual([box.el.textContent, made], ["az", 1]);
    // The same key
    open.value = 3;
    assert.deepEqual([box.el.textContent, made], ["az", 1]);
    open.value = 1;
    const one = box.el.querySelector("b");
    assert.equal(box.el.textContent, "aonez");
    open.value = 4;
    assert.ok(box.el.querySelector("b") === one, "another element");
    open.value = 2;
    assert.deepEqual([box.el.textContent, made], ["az", 3]);
    box.destroy();

    // One that always makes something is said to
    const always: () => Component = keyed(() => open.value, () => h("i"));
    assert.ok(always() instanceof Component);
    // @ts-expect-error a text is not made, but given by a function child of its own
    keyed(() => open.value, () => "text");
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

test("a component is not made in a computed value, where no view would destroy it", () => {
    const isPaid = signal(false);
    const refused = /A component was made in a computed value/;
    const label = computed(() => isPaid.value ? h("b", "Paid") : null);
    const view = mounted(h("div", () => label.value));
    assert.throws(() => isPaid.value = true, refused);
    // Not following what is read there makes no difference, nor does a view that is built
    assert.throws(() => computed(() => untracked(() => h("b"))).value, refused);
    assert.throws(() => building(() => h("div", () => computed(() => h("b")).value)), refused);
    view.destroy();

    const reported: Error[] = [];
    onMisuse(problem => reported.push(problem));
    const menu = computed(() => h("ul", h("li", "Bills"), h("li", "Tickets")));
    assert.equal(menu.value.el.textContent, "BillsTickets");
    onMisuse(problem => {
        throw problem;
    });
    assert.equal(reported.length, 1);

    // What a function child makes of a computed value is its own, also when it is made while that is read
    const names = computed(() => isPaid.value ? ["a", "b"] : ["a"]);
    const list = mounted(h("div", () => h("b", names.value.length), each(() => names.value, name => h("i", name))));
    const before = list.el.querySelector("b");
    isPaid.value = false;
    assert.equal(list.el.textContent, "1a");
    assert.equal(before?.isConnected, false);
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

test("what is started when a view is shown is stopped when it is left, each time", () => {
    const log: string[] = [];
    const other = signal(1);
    const page = h("p");
    page.onShow(() => {
        // Read, and not followed
        log.push(`start ${other.value}`);
        return () => log.push("stop");
    });
    page.onShow(() => log.length);
    assert.equal(log.length, 0);
    const root = Component.mount(h("div", page));
    other.value = 2;
    assert.deepEqual(log, ["start 1"]);
    root.detach(page);
    root.detach(page);
    assert.deepEqual(log, ["start 1", "stop"]);
    root.add(page);
    assert.deepEqual(log, ["start 1", "stop", "start 2"]);

    // At once in a page that is shown
    building(() => page.onShow(() => {
        log.push(`late ${once(() => other.value)}`);
        return () => log.push("late stop");
    }));
    page.destroy();
    assert.deepEqual(log.slice(3), ["late 2", "stop", "late stop"]);
    page.onShow(() => log.push("never"));
    assert.equal(log.length, 6);

    // One that was never shown has nothing to stop
    const unseen = h("p");
    unseen.onShow(() => () => log.push("never"));
    unseen.destroy();
    assert.equal(log.length, 6);
    root.destroy();
});

test("what the onShow of a view reads is held to the read rule, each time it is shown", () => {
    const name = signal("a");
    const stale = /was read while a view was built, or in what its onShow\(\.\.\.\) starts/;
    const root = mounted(h("div"));
    const page = building(() => h("p"));
    building(() => page.onShow(() => name.value));
    assert.throws(() => root.add(page), stale);
    root.detach(page);
    assert.throws(() => root.add(page), stale);
    assert.throws(() => building(() => page.onShow(() => effect(() => name.value))), /effect\(\.\.\.\) was called while .* onShow/);

    // What it starts may read later, as a build may, and so may what stops it
    const log: string[] = [];
    let listener = () => {};
    const fine = building(() => h("p"));
    building(() => fine.onShow(() => {
        listener = () => log.push(name.value);
        return () => log.push(`stop ${name.value}`);
    }));
    root.add(fine);
    listener();
    fine.destroy();
    assert.deepEqual(log, ["a", "stop a"]);
    root.destroy();
});

test("what an effect of a view did to the whole page is undone while the view is left", () => {
    const style = document.body.style;
    const background = signal("red");
    const isOpen = signal(true);
    let runs = 0;
    const form = building(() => keptByCaller(() => h("form")));
    const dressed = form.add(h("p"));
    dressed.effect(() => {
        runs++;
        style.backgroundColor = background.value;
        return () => style.backgroundColor = "";
    });
    const root = mounted(h("div", () => isOpen.value ? form : null));
    // Once, though it was built before it was shown
    assert.deepEqual([style.backgroundColor, runs], ["red", 1]);
    isOpen.value = false;
    background.value = "blue";
    assert.deepEqual([style.backgroundColor, runs], ["", 1]);
    isOpen.value = true;
    assert.deepEqual([style.backgroundColor, runs], ["blue", 2]);

    // Of one that is added while the view is left, as after something was waited for
    isOpen.value = false;
    form.effect(() => {
        document.title = "late";
        return () => document.title = "";
    });
    const added = h("i");
    added.onLeave(() => assert.fail("It was not shown"));
    added.effect(() => {
        style.color = "green";
        return () => style.color = "";
    });
    form.add(added);
    assert.deepEqual([document.title, style.color], ["", ""]);
    added.destroy();
    isOpen.value = true;
    assert.equal(document.title, "late");
    root.destroy();
    assert.deepEqual([document.title, style.backgroundColor], ["", ""]);
    form.destroy();
});

test("a part that is moved from what is shown into what is not yet is left, and shown with that", () => {
    const log: string[] = [];
    const part = h("b");
    part.onShow(() => {
        log.push("show");
        return () => log.push("leave");
    });
    const [root, next] = [mounted(h("div", part)), h("p")];
    next.add(part);
    assert.deepEqual(log, ["show", "leave"]);
    assert.equal(part.attached, false);
    root.add(next);
    assert.deepEqual(log, ["show", "leave", "show"]);
    root.destroy();
});

test("what is started when a view is shown and takes it from the page is stopped, and starts once", () => {
    const log: string[] = [];
    const page = h("p");
    const root = Component.mount(h("div"));
    let isLeaving = true;
    // As an effect of a part of it, which runs before the page itself has been told
    page.add(h("i")).effect(() => page.onShow(() => {
        log.push("start");
        if (isLeaving) {
            root.detach(page);
        }
        return () => log.push("stop");
    }));
    root.add(page);
    assert.deepEqual(log, ["start", "stop"]);
    isLeaving = false;
    root.add(page);
    assert.deepEqual(log, ["start", "stop", "start"]);
    root.destroy();
    assert.deepEqual(log, ["start", "stop", "start", "stop"]);
});

test("what is null, undefined or false in a list of a function child is left out", () => {
    const isShown = signal(false);
    const [first, last] = [h("b", "first"), h("b", "last")];
    const list = Component.mount(h("div", () => [null, first, isShown.value && h("i", "between"), undefined, last]));
    assert.equal(list.el.textContent, "firstlast");
    isShown.value = true;
    assert.equal(list.el.textContent, "firstbetweenlast");
    isShown.value = false;
    assert.equal(list.el.textContent, "firstlast");
    assert.equal(first.destroyed || last.destroyed, false);
    list.destroy();
});

test("a progress bar without a value does not say how far it is", () => {
    const done = signal<number | null>(null);
    const bar = Component.mount(h("progress", {max: 10, value: () => done.value}));
    assert.equal(bar.el.hasAttribute("value"), false);
    done.value = 0;
    assert.equal(bar.el.getAttribute("value"), "0");
    done.value = 4;
    assert.equal(bar.el.value, 4);
    done.value = null;
    assert.equal(bar.el.hasAttribute("value"), false);
    bar.destroy();
    assert.equal(h("input", {value: null}).el.value, "");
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
    h("img", {alt: "", decoding: "async", referrerpolicy: "no-referrer"});
    h("a", {href: "/", referrerpolicy: "no-referrer"});
    const details = h("details", {inert: () => false, open: () => true}, h("summary", "more"));
    assert.deepEqual([details.el.hasAttribute("open"), details.el.hasAttribute("inert")], [true, false]);
    // @ts-expect-error a listener with a misspelt name
    h("button", {onclik: () => {}});
    // @ts-expect-error an attribute that no element has
    h("div", {colour: "red"});
    // @ts-expect-error an attribute of another kind of element
    h("div", {href: "/"});
    // @ts-expect-error a kind of button that there is not
    h("button", {type: "text"});
    // @ts-expect-error a dialog is opened with showModal()
    h("dialog", {open: true});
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

const option = (value: string) => h("option", {value}, value.toUpperCase());

test("a select shows the value that it was given, also when its options come later", () => {
    assert.equal(h("select", {value: "b"}, option("a"), option("b")).el.value, "b");
    assert.equal(h("select", {value: "b"}, h("optgroup", option("a"), option("b"))).el.value, "b");
    const options = signal<string[]>([]);
    const chosen = signal("b");
    const select = mounted(h("select", {value: () => chosen.value}, each(() => options.value, option)));
    options.value = ["a", "b", "c"];
    assert.equal(select.el.value, "b");
    // It is the same one when the options are made anew, and when they are gone for a while
    options.value = ["c", "b"];
    assert.equal(select.el.value, "b");
    options.value = [];
    options.value = ["a", "b", "c"];
    assert.equal(select.el.value, "b");
    // Nothing chosen is a choice too, when there is an option for it
    assert.equal(h("select", {value: ""}, option("a"), option("")).el.value, "");
    const grouped = mounted(h("select", {value: "b"}, h("optgroup", each(() => options.value, option))));
    options.value = ["c", "b"];
    options.value = ["a", "c", "b"];
    assert.equal(grouped.el.value, "b");
    grouped.destroy();
    // What the user has chosen since goes before what there was no option for
    chosen.value = "later";
    select.el.value = "c";
    options.value = ["a", "c", "later"];
    assert.equal(select.el.value, "c");
    select.destroy();
});

test("the value of an input is set after what it has to fit, in whatever order they are written", () => {
    const order: string[] = [];
    const input = h("input");
    Object.defineProperty(input.el, "value", {set: () => order.push("value")});
    const {setAttribute} = input.el;
    input.el.setAttribute = function (name: string, value: string) {
        order.push(name);
        setAttribute.call(this, name, value);
    };
    input.set({value: 500, type: "range", max: () => 1000});
    assert.deepEqual(order, ["type", "max", "value"]);
});

/** A range as in a browser, which fits the value to the limits that there are when it is set, and when they change. */
function likeABrowser(range: HTMLInputElement): void {
    let value = 50;
    const limit = (name: string, otherwise: number) => Number(range.getAttribute(name) ?? otherwise);
    const fit = (given: number) => {
        const [min, step] = [limit("min", 0), limit("step", 1)];
        value = min + Math.round((Math.max(min, Math.min(given, limit("max", 100))) - min) / step) * step;
    };
    Object.defineProperty(range, "value", {get: () => String(value), set: (given: string) => fit(Number(given))});
    const {setAttribute} = range;
    range.setAttribute = function (name: string, text: string) {
        setAttribute.call(this, name, text);
        fit(value);
    };
}

test("a range shows the value that it was given, in whatever order the value and its limits change", () => {
    const at = signal(0);
    const ranges = ["nothing", "style", "title"].map(reader => {
        // Of its own, as what reads the value before the limits has the value set before them
        const chapter = computed(() => [[0, 300], [300, 900], [900, 7000]].find(([, to]) => at.value < to!)!);
        const [min, max, value] = [computed(() => chapter.value[0]!), computed(() => chapter.value[1]!), computed(() => at.value)];
        const part = () => `${value.value / max.value}`;
        const range = h("input");
        likeABrowser(range.el);
        return mounted(range.set({
            ...reader === "style" && {style: {"--part": part}}, ...reader === "title" && {title: part},
            type: "range", min: () => min.value, max: () => max.value, value: () => value.value,
        }));
    });
    for (const second of [6445, 20, 899, 300, 6999, 0]) {
        at.value = second;
        assert.deepEqual(ranges.map(range => range.el.value), ranges.map(() => String(second)));
    }
    ranges.forEach(range => range.destroy());
});

test("a range whose limits come late shows its value then, and keeps what the user chose", () => {
    const [max, step] = [signal(100), signal(1)];
    const range = h("input");
    likeABrowser(range.el);
    mounted(range.set({type: "range", max: () => max.value, step: () => step.value, value: 500.5}));
    assert.equal(range.el.value, "100");
    max.value = 7000;
    assert.equal(range.el.value, "501");
    step.value = 0.5;
    assert.equal(range.el.value, "500.5");
    // As the user does, which tells nobody until the button is let go
    range.el.value = "70";
    max.value = 200;
    assert.equal(range.el.value, "70");
    max.value = 50;
    assert.equal(range.el.value, "50");
    max.value = 100;
    assert.equal(range.el.value, "70");
    range.destroy();

    // The browser leaves the value of any other input as it is, so it is not written while the user types
    const field = mounted(h("input", {type: "number", max: () => max.value, value: 5}));
    Object.defineProperty(field.el, "value", {set: () => assert.fail("the value was written")});
    max.value = 300;
    field.destroy();
});

test("an attribute is written when it is another one, and when something else has changed it", () => {
    const seconds = signal(0);
    const isHidden = signal(true);
    const view = mounted(h("p", {
        "aria-label": () => `Chapter ${Math.floor(seconds.value / 60)}`,
        "data-live": () => seconds.value >= 0,
        hidden: () => seconds.value >= 0 && isHidden.value,
    }));
    const written: string[] = [];
    const {setAttribute} = view.el;
    view.el.setAttribute = function (name: string, value: string) {
        written.push(`${name}=${value}`);
        setAttribute.call(this, name, value);
    };
    seconds.value = 30;
    assert.deepEqual(written, []);
    // As by code that is not of JuiS
    view.el.removeAttribute("hidden");
    seconds.value = 60;
    assert.deepEqual(written, ["aria-label=Chapter 1", "hidden="]);
    isHidden.value = false;
    assert.equal(view.el.hasAttribute("hidden"), false);
    view.destroy();
});

test("a list or a keyed part can be shown again after something else was in its place", () => {
    const names = signal(["a"]);
    const list = each(() => names.value, name => h("li", name));
    const part = keyed(() => 1, () => h("b", "part"));
    const view = mounted(h("div", () => names.value.length > 0 ? list() : "Nothing", () => names.value.length > 0 ? part() : null));
    names.value = [];
    assert.equal(view.el.textContent, "Nothing");
    names.value = ["a", "b"];
    assert.equal(view.el.textContent, "abpart");
    view.destroy();
});

test("what is added to a component that was destroyed meanwhile ends at once", () => {
    const total = signal(1);
    let runs = 0;
    const log: string[] = [];
    const part = mounted(h("div"));
    part.destroy();
    assert.equal(part.attached, false);
    part.effect(() => {
        runs++;
        void total.value;
        return () => log.push("cleanup");
    });
    const child = h("p", () => {
        runs++;
        return total.value;
    });
    part.add(child);
    part.add(() => {
        runs++;
        return total.value;
    });
    part.onDestroy(() => log.push("destroyed"));
    part.onLeave(() => log.push("left"));
    assert.equal(child.destroyed, true);
    assert.deepEqual([runs, log], [3, ["cleanup", "destroyed", "left"]]);
    total.value = 2;
    assert.equal(runs, 3);
});

test("a part that fails does not keep the others from being shown, taken out or destroyed", () => {
    const count = signal(0);
    const isBroken = signal(false);
    const fail = (what: string) => () => {
        throw new Error(what);
    };
    const page = h("div");
    page.effect(() => isBroken.value && fail("broken")());
    const shown = page.add(h("p", () => count.value));
    const root = mounted(h("div", page));
    root.detach(page);
    count.value = 1;
    isBroken.value = true;
    assert.throws(() => root.add(page), /broken/);
    assert.equal(page.el.parentNode === root.el, true);
    count.value = 2;
    assert.equal(shown.el.textContent, "2");

    const names = signal(["a"]);
    const list = root.add(h("ul", each(() => names.value, name => {
        const row = h("li", name);
        row.onDestroy(() => name === "a" && fail("row")());
        return row;
    })));
    assert.throws(() => names.value = ["b", "c"], /row/);
    assert.equal(list.el.textContent, "bc");

    const [first, second] = [root.add(h("i")), root.add(h("b"))];
    first.onDestroy(fail("first"));
    second.onDestroy(fail("second"));
    assert.throws(() => root.destroy(), /2 parts of a view that was destroyed failed, the first with: first/);
    assert.deepEqual([page, first, second].map(one => one.destroyed), [true, true, true]);
    assert.equal(root.el.isConnected, false);
});
