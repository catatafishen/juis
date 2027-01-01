import {test} from "node:test";
import assert from "node:assert/strict";
import {batch, building, computed, effect, signal, untracked} from "../src/core/signals.ts";

test("an effect runs again when a signal it read changes", () => {
    const name = signal("a");
    const seen: string[] = [];
    effect(() => void seen.push(name.value));
    name.value = "b";
    name.value = "b";
    assert.deepEqual(seen, ["a", "b"]);
});

test("a computed value is only calculated when read and after a change", () => {
    const price = signal(10);
    let calculations = 0;
    const withVat = computed(() => {
        calculations++;
        return price.value * 1.25;
    });
    assert.equal(calculations, 0);
    assert.equal(withVat.value, 12.5);
    assert.equal(withVat.value, 12.5);
    assert.equal(calculations, 1);
    price.value = 20;
    assert.equal(withVat.value, 25);
    assert.equal(calculations, 2);
});

test("an effect does not run again when what it read came out the same", () => {
    const price = signal(10);
    const isCostly = computed(() => price.value > 100);
    const isVeryCostly = computed(() => isCostly.value && price.value > 1000);
    const seen: boolean[] = [];
    effect(() => {
        seen.push(isVeryCostly.value);
    });
    price.value = 20;
    batch(() => {
        price.value = 2000;
        price.value = 20;
    });
    assert.deepEqual(seen, [false]);
    price.value = 2000;
    assert.deepEqual(seen, [false, true]);
});

test("an effect that catches up at once sees the new value of a computed value it read after the signal", () => {
    const price = signal(0);
    const doubled = computed(() => price.value * 2);
    const seen: number[] = [];
    effect(() => {
        seen.push(price.value + doubled.value);
    }, catchUp => catchUp());
    price.value = 1;
    assert.equal(seen.at(-1), 3);
});

test("a computed value that nothing reads is let go of by what it read", () => {
    const price = signal(10);
    const doubled = computed(() => price.value * 2);
    const reader = effect(() => doubled.value);
    assert.equal(price.subscribers.size, 1);
    reader.dispose();
    price.value = 20;
    assert.equal(price.subscribers.size, 0);
    assert.equal(doubled.value, 40);
});

test("effects that keep changing what they read are stopped", () => {
    const count = signal(0);
    assert.throws(() => effect(() => count.value = count.value + 1), /Effects keep changing/);
});

test("an effect behind a computed value sees a consistent state once per batch", () => {
    const first = signal("Ada");
    const last = signal("Lovelace");
    const full = computed(() => `${first.value} ${last.value}`);
    const seen: string[] = [];
    effect(() => void seen.push(full.value));
    batch(() => {
        first.value = "Grace";
        last.value = "Hopper";
    });
    assert.deepEqual(seen, ["Ada Lovelace", "Grace Hopper"]);
});

test("an effect stops depending on what it no longer reads", () => {
    const showDetails = signal(true);
    const details = signal("x");
    let runs = 0;
    effect(() => {
        runs++;
        return showDetails.value ? void details.value : undefined;
    });
    showDetails.value = false;
    details.value = "y";
    assert.equal(runs, 2);
});

test("untracked reads do not create a dependency", () => {
    const tracked = signal(1);
    const ignored = signal(1);
    let runs = 0;
    effect(() => {
        runs++;
        void tracked.value;
        untracked(() => ignored.value);
    });
    ignored.value = 2;
    assert.equal(runs, 1);
});

test("a computed value is peeked at as it is now, without a dependency", () => {
    const count = signal(1);
    let runs = 0;
    const doubled = computed(() => {
        runs++;
        return count.value * 2;
    });
    const seen: number[] = [];
    const reading = effect(() => seen.push(doubled.peek()));
    assert.deepEqual([doubled.peek(), runs], [2, 1]);
    count.value = 2;
    assert.deepEqual([seen, doubled.peek()], [[2], 4]);
    // Nothing of a view goes on showing it, so it is no misuse to peek in a build
    assert.equal(building(() => doubled.peek()), 4);
    reading.dispose();

    let tries = 0;
    const failing = computed(() => {
        tries++;
        throw new Error("not yet");
    });
    assert.throws(() => failing.peek(), /not yet/);
    assert.equal(tries, 1);
});

test("a value that is read in untracked while a view is built is told to be read in once", () => {
    const name = signal("a");
    assert.throws(() => building(() => untracked(() => name.value)), /say so: once\(.*untracked\(\.\.\.\)/);
});

test("the cleanup of an effect runs before the next run and on dispose", () => {
    const value = signal(1);
    const log: string[] = [];
    const handle = effect(() => {
        const current = value.value;
        log.push(`run ${current}`);
        return () => log.push(`cleanup ${current}`);
    });
    value.value = 2;
    handle.dispose();
    value.value = 3;
    assert.deepEqual(log, ["run 1", "cleanup 1", "run 2", "cleanup 2"]);
});

test("a paused effect runs once on resume, and only if something changed", () => {
    const value = signal(1);
    let runs = 0;
    const handle = effect(() => {
        runs++;
        void value.value;
    });
    handle.pause();
    value.value = 2;
    value.value = 3;
    assert.equal(runs, 1);
    handle.resume();
    assert.equal(runs, 2);
    handle.pause();
    handle.resume();
    assert.equal(runs, 2);
});

test("an effect that is left undoes what it did, and does it again on resume, also when nothing changed", () => {
    const value = signal(1);
    const log: string[] = [];
    const handle = effect(() => {
        const current = value.value;
        log.push(`do ${current}`);
        return () => log.push(`undo ${current}`);
    });
    handle.leave();
    handle.leave();
    value.value = 2;
    assert.deepEqual(log.splice(0), ["do 1", "undo 1"]);
    assert.equal(value.subscribers.size, 0);
    handle.resume();
    handle.leave();
    handle.resume();
    assert.deepEqual(log.splice(0), ["do 2", "undo 2", "do 2"]);
    handle.leave();
    handle.dispose();
    handle.resume();
    assert.deepEqual(log, ["undo 2"]);
});

test("an effect that has nothing to undo only waits when it is left", () => {
    const value = signal(1);
    let runs = 0;
    const handle = effect(() => {
        runs++;
        void value.value;
    });
    handle.leave();
    handle.resume();
    assert.equal(runs, 1);
    handle.leave();
    value.value = 2;
    assert.equal(runs, 1);
    handle.resume();
    assert.equal(runs, 2);
    handle.dispose();
});

test("an effect that is left or ended by what it does undoes that", () => {
    const log: string[] = [];
    const isOn = signal(false);
    for (const end of ["leave", "dispose"] as const) {
        const handle = effect(() => {
            if (isOn.value) {
                log.push("do");
                handle[end]();
                return () => log.push(`undo on ${end}`);
            }
            return undefined;
        });
        isOn.value = true;
        isOn.value = false;
        handle.dispose();
    }
    assert.deepEqual(log, ["do", "undo on leave", "do", "undo on dispose"]);
});

test("nothing follows what an effect reads to undo what it did", () => {
    const [value, other] = [signal(1), signal(1)];
    const inner = effect(() => () => void other.value);
    let runs = 0;
    const outer = effect(() => {
        runs++;
        void value.value;
        inner.leave();
    });
    other.value = 2;
    assert.equal(runs, 1);
    [inner, outer].forEach(one => one.dispose());
});

test("an effect that changes a signal makes dependent effects run after it", () => {
    const source = signal(1);
    const doubled = signal(0);
    const seen: number[] = [];
    effect(() => {
        doubled.value = source.value * 2;
    });
    effect(() => void seen.push(doubled.value));
    source.value = 5;
    assert.deepEqual(seen, [2, 10]);
});

test("a scheduled effect catches up once, when its schedule says so", () => {
    const name = signal("a");
    const seen: string[] = [];
    let catchUp = () => {};
    let scheduled = 0;
    effect(() => void seen.push(name.value), run => {
        scheduled++;
        catchUp = run;
    });
    name.value = "b";
    name.value = "c";
    assert.deepEqual(seen, ["a"]);
    assert.equal(scheduled, 2);
    catchUp();
    catchUp();
    assert.deepEqual(seen, ["a", "c"]);
});

test("a paused scheduled effect waits until it is resumed", () => {
    const name = signal("a");
    const seen: string[] = [];
    let catchUp = () => {};
    const scheduled = effect(() => void seen.push(name.value), run => catchUp = run);
    name.value = "b";
    scheduled.pause();
    catchUp();
    assert.deepEqual(seen, ["a"]);
    scheduled.resume();
    assert.deepEqual(seen, ["a", "b"]);
});

test("an effect that fails does not keep the others from running", () => {
    const name = signal("a");
    const seen: string[] = [];
    effect(() => {
        if (name.value === "b") {
            throw new Error("broken");
        }
    });
    effect(() => void seen.push(name.value));
    assert.throws(() => name.value = "b", /broken/);
    assert.deepEqual(seen, ["a", "b"]);
    name.value = "c";
    assert.deepEqual(seen, ["a", "b", "c"]);
});

test("an effect that fails the first time it runs is ended, as nobody gets it to end it", () => {
    const name = signal("a");
    const seen: string[] = [];
    assert.throws(() => effect(() => {
        seen.push(name.value);
        throw new Error("broken");
    }), /broken/);
    name.value = "b";
    assert.deepEqual(seen, ["a"]);
});

test("an effect that is ended twice cleans up once", () => {
    let cleanups = 0;
    const counting = effect(() => () => cleanups++);
    counting.dispose();
    counting.dispose();
    assert.equal(cleanups, 1);
});

test("when several effects fail, what is thrown tells the first failure", () => {
    const name = signal("a");
    const failing = (problem: string) => effect(() => {
        if (name.value === "b") {
            throw new Error(problem);
        }
    });
    failing("first is broken");
    failing("second is broken");
    assert.throws(() => name.value = "b", (thrown: AggregateError) =>
        thrown.message === "2 effects failed, the first with: first is broken" && thrown.errors.length === 2);
});

test("a computed value that fails is followed like any other, and works again when what it read allows it", () => {
    const price = signal(1);
    const checked = computed(() => {
        if (price.value < 0) {
            throw new Error("too low");
        }
        return price.value;
    });
    const seen: number[] = [];
    const reader = effect(() => void seen.push(checked.value));
    assert.throws(() => price.value = -1, /too low/);
    assert.throws(() => checked.value, /too low/);
    // The same value as before the failure is another one than the failure
    price.value = 1;
    price.value = 2;
    assert.deepEqual(seen, [1, 1, 2]);
    reader.dispose();
    // One that read nothing before it failed is tried again, as nothing would tell that it may work
    let isReady = false;
    const late = computed(() => {
        if (!isReady) {
            throw new Error("not ready");
        }
        return price.value;
    });
    assert.throws(() => late.value, /not ready/);
    isReady = true;
    assert.equal(late.value, 2);
});
