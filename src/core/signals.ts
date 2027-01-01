/**
 * Reactive values. A {@link Signal} holds a value, a {@link Computed} derives one, and an {@link Effect} is a function
 * that runs again when a value it read has changed. Dependencies are found by reading: there is nothing to declare.
 */

interface Subscriber {
    /** What it read when it last ran, each with the version it had then. */
    readonly sources: Map<Source, number>;

    notify(): void;
}

let activeSubscriber: Subscriber | undefined;
/** Whether a view is being built and nothing that runs again is reading: see {@link building}. */
let isBuilding = false;
/** Whether what runs now belongs to a view that was built so: an effect of it, and what that effect builds later. */
let isPartOfBuild = false;
/** Whether a computed value is being worked out, also in what it runs without following it. */
let isComputing = false;
let reportMisuse = (problem: Error): void => {
    throw problem;
};
let isView = (_value: unknown): boolean => false;
let batchDepth = 0;
const pendingEffects = new Set<Effect>();

/** What reading a value that can change is where nothing runs again for it: misuse while a view is built. */
export function readUntracked(name?: () => string): void {
    if (isBuilding) {
        const what = name ? `${name()}, a value that can change,` : "A value that can change";
        reportMisuse(new Error(`${what} was read while a view was built, or in what its onShow(...) starts, where nothing `
            + "runs again when it changes: the view would go on showing what the value was. Read it where it is "
            + "shown, in a function child, an effect or a computed value, as in h(\"span\", () => entity.name). "
            + "Where the value as it is now is what is meant, say so: once(() => entity.name). "
            + "That is not what untracked(...) says, which is for an effect and changes nothing here."));
    }
}

/** What making a component is where a computed value is worked out: misuse, as no view owns it and so destroys it. */
export function refuseInComputed(): void {
    if (isComputing) {
        // Once for each time it is worked out, as what it makes is often many components
        isComputing = false;
        reportMisuse(new Error("A component was made in a computed value. No view owns it there, so it is never destroyed "
            + "and stays in memory with its listeners once the value is another one. Make it in a function child, which "
            + "destroys what it no longer returns, and let the computed value give what is shown in it, as in "
            + "h(\"div\", () => h(\"b\", total.value)). What is made again only for another key is keyed(() => key, make), and "
            + "a list is each(items, render)."));
    }
}

const NOBODY: ReadonlySet<Subscriber> = new Set();

class Source {
    /** Made when something reads the value where it is followed, as most values never are. */
    #subscribers: Set<Subscriber> | undefined;
    /** Counts the times the value became another one. */
    protected changes = 0;

    get subscribers(): ReadonlySet<Subscriber> {
        return this.#subscribers ?? NOBODY;
    }

    /**
     * Makes the effect or computed value that is running depend on this one, as reading it does. What the value is
     * called, as `Ticket.title`, is said when it is read where nothing follows it.
     */
    track(name?: () => string): void {
        if (activeSubscriber) {
            (this.#subscribers ??= new Set()).add(activeSubscriber);
            activeSubscriber.sources.set(this, this.version());
        } else {
            readUntracked(name);
        }
    }

    version(): number {
        return this.changes;
    }

    unsubscribe(subscriber: Subscriber): void {
        this.#subscribers?.delete(subscriber);
    }

    protected notifySubscribers(): void {
        // Of a copy, as one that catches up at once leaves and comes back meanwhile
        [...this.subscribers].forEach(subscriber => subscriber.notify());
    }
}

function unsubscribe(subscriber: Subscriber): void {
    subscriber.sources.forEach((_, source) => source.unsubscribe(subscriber));
    subscriber.sources.clear();
}

/**
 * Whether something that the subscriber read is another value now. A computed value that was told of a change and
 * came out the same has not changed, so what reads it does not run again.
 */
function hasChanged(subscriber: Subscriber): boolean {
    for (const [source, seen] of subscriber.sources) {
        if (source.version() !== seen) {
            return true;
        }
    }
    return false;
}

function runTracked<T>(subscriber: Subscriber | undefined, body: () => T, builds = false, belongsToBuild = builds): T {
    const previous = activeSubscriber;
    const wasBuilding = isBuilding;
    const wasPartOfBuild = isPartOfBuild;
    const wasComputing = isComputing;
    activeSubscriber = subscriber;
    isBuilding = builds;
    isPartOfBuild = belongsToBuild;
    if (subscriber) {
        isComputing = subscriber instanceof Computed;
    }
    try {
        return body();
    } finally {
        activeSubscriber = previous;
        isBuilding = wasBuilding;
        isPartOfBuild = wasPartOfBuild;
        isComputing = wasComputing;
    }
}

export class Signal<T> extends Source {
    #value: T;

    constructor(value: T) {
        super();
        this.#value = value;
    }

    get value(): T {
        this.track();
        return this.#value;
    }

    set value(value: T) {
        if (!Object.is(value, this.#value)) {
            this.#value = value;
            this.changes++;
            if (this.subscribers.size > 0) {
                batch(() => this.notifySubscribers());
            }
        }
    }

    /** The value, without making the reader depend on it. */
    peek(): T {
        return this.#value;
    }

    /** Sets the value to what `change` makes of it, which is no read: `counter.update(count => count + 1)`. */
    update(change: (value: T) => T): void {
        this.value = change(this.#value);
    }
}

export class Computed<T> extends Source implements Subscriber {
    readonly sources = new Map<Source, number>();
    readonly #compute: () => T;
    #value!: T;
    /** What was thrown when the value was worked out, which whoever reads it gets in the place of the value. */
    #failure: { readonly error: unknown } | undefined;
    #stale = true;

    constructor(compute: () => T) {
        super();
        this.#compute = compute;
    }

    get value(): T {
        this.#refresh();
        // Also of a failure, so that the reader runs again when what it came from has changed
        this.track();
        return this.#given();
    }

    /** The value, without making the reader depend on it. */
    peek(): T {
        this.#refresh();
        return this.#given();
    }

    #given(): T {
        if (this.#failure) {
            throw this.#failure.error;
        }
        return this.#value;
    }

    override version(): number {
        this.#refresh();
        return this.changes;
    }

    notify(): void {
        const wasStale = this.#stale;
        // Before the subscribers are told: one that catches up at once asks for the value
        this.#stale = true;
        if (this.subscribers.size === 0) {
            // Nothing reads it now, so it is let go of. It works its value out anew if it is read again
            unsubscribe(this);
        } else if (!wasStale) {
            this.notifySubscribers();
        }
    }

    #refresh(): void {
        if (!this.#stale) {
            return;
        }
        if (this.sources.size === 0 || hasChanged(this)) {
            unsubscribe(this);
            try {
                const value = runTracked(this, this.#compute);
                if (this.changes === 0 || this.#failure || !Object.is(value, this.#value)) {
                    this.#value = value;
                    this.changes++;
                }
                this.#failure = undefined;
            } catch (error) {
                this.#failure = {error};
                this.changes++;
                if (this.sources.size === 0) {
                    // Nothing would tell that it may work now, so it is tried again the next time it is read
                    return;
                }
            }
        }
        this.#stale = false;
    }
}

type Cleanup = () => void;

/**
 * Decides when an effect catches up with a change. It is called on every change with the function that catches up,
 * which does nothing when there is nothing left to catch up with, so calling it more than once is harmless.
 */
export type Schedule = (catchUp: () => void) => void;

/** Once nothing has changed for this many milliseconds. Each effect needs a schedule of its own. */
export function afterQuiet(milliseconds: number): Schedule {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return catchUp => {
        clearTimeout(timer);
        timer = setTimeout(catchUp, milliseconds);
    };
}

export class Effect implements Subscriber {
    readonly sources = new Map<Source, number>();
    readonly #body: () => unknown;
    readonly #schedule: (() => void) | undefined;
    readonly #belongsToBuild = isPartOfBuild;
    #cleanup: Cleanup | undefined;
    #paused = false;
    /** Whether it was left, and not only paused: what it does from then on is undone at once. */
    #left = false;
    /** Whether what it did was undone when it was left, so that it has to run again, whatever has changed. */
    #undone = false;
    #stale = false;
    #disposed = false;

    /** Without a schedule the effect runs again as soon as a value it read has changed. */
    constructor(body: () => unknown, schedule?: Schedule) {
        this.#body = body;
        if (schedule) {
            const catchUp = () => {
                if (this.#stale && !this.#paused) {
                    this.catchUp();
                }
            };
            this.#schedule = () => schedule(catchUp);
        }
        try {
            this.run();
        } catch (error) {
            // Nobody gets an effect whose first run fails, so nobody could end it: it must not run again
            this.dispose();
            throw error;
        }
    }

    notify(): void {
        if (this.#paused) {
            this.#stale = true;
        } else if (this.#schedule) {
            this.#stale = true;
            this.#schedule();
        } else {
            pendingEffects.add(this);
            flushIfIdle();
        }
    }

    /** Runs again if something it read is another value now: a change that was taken back is no reason to. */
    catchUp(): void {
        if (this.#paused) {
            this.#stale = true;
        } else if (hasChanged(this)) {
            this.run();
        } else {
            this.#stale = false;
        }
    }

    run(): void {
        if (this.#disposed) {
            return;
        }
        this.#cleanUp();
        unsubscribe(this);
        this.#stale = false;
        this.#undone = false;
        const cleanup = runTracked(this, this.#body, false, this.#belongsToBuild);
        // An arrow function with an expression body returns whatever the expression gives, which is no cleanup
        this.#cleanup = typeof cleanup === "function" ? cleanup as Cleanup : undefined;
        // What it did may have ended it or had its view left, as by going to another address
        if (this.#disposed) {
            this.dispose();
        } else if (this.#left) {
            this.leave();
        }
    }

    /** A paused effect keeps its dependencies but waits with running again until it is resumed. */
    pause(): void {
        this.#paused = true;
    }

    /**
     * Pauses the effect of a view that is left. One that returned a function has done something that must not last
     * behind another view: it is undone now, and done again on {@link resume}, also when nothing has changed.
     */
    leave(): void {
        this.#paused = true;
        this.#left = true;
        if (this.#cleanup) {
            this.#undone = true;
            unsubscribe(this);
            this.#cleanUp();
        }
    }

    resume(): void {
        this.#paused = false;
        this.#left = false;
        if (this.#undone) {
            this.run();
        } else if (this.#stale) {
            this.catchUp();
        }
    }

    dispose(): void {
        this.#disposed = true;
        pendingEffects.delete(this);
        unsubscribe(this);
        this.#cleanUp();
    }

    /** What is read while something is undone is read as it is then, wherever that happens: nothing follows it. */
    #cleanUp(): void {
        const cleanup = this.#cleanup;
        this.#cleanup = undefined;
        if (cleanup) {
            runTracked(undefined, cleanup);
        }
    }
}

const MAX_RUNS_IN_A_ROW = 100_000;

function flushIfIdle(): void {
    if (batchDepth > 0 || pendingEffects.size === 0) {
        return;
    }
    batchDepth++;
    const errors: unknown[] = [];
    let runs = 0;
    try {
        for (const effect of pendingEffects) {
            if (++runs > MAX_RUNS_IN_A_ROW) {
                // Effects that change what they read themselves would keep the page busy forever
                pendingEffects.clear();
                errors.push(new Error("Effects keep changing the values that they read"));
                break;
            }
            pendingEffects.delete(effect);
            // An effect that fails must not keep the others from catching up
            try {
                effect.catchUp();
            } catch (error) {
                errors.push(error);
            }
        }
    } finally {
        batchDepth--;
    }
    throwAny(errors, "effects");
}

/** Throws what has failed among several `things` that were all done, if anything has: the failure itself when it is one. */
export function throwAny(errors: readonly unknown[], things: string): void {
    if (errors.length === 0) {
        return;
    }
    // What is thrown shows as its message alone where nothing catches it, so the first failure is told in it
    const [first] = errors;
    if (errors.length === 1) {
        throw first;
    }
    const told = first instanceof Error ? first.message : JSON.stringify(first);
    throw new AggregateError(errors, `${errors.length} ${things} failed, the first with: ${told}`, {cause: first});
}

/** Runs `body` and lets effects run once afterwards, however many values it changed. */
export function batch<T>(body: () => T): T {
    batchDepth++;
    try {
        return body();
    } finally {
        batchDepth--;
        flushIfIdle();
    }
}

/** Whether an effect or a computed value is running that depends on what is read now, and so runs again when it changes. */
export const isTracking = (): boolean => activeSubscriber !== undefined;

/**
 * Runs `body` without making the surrounding effect or computed value depend on what it reads. In a view that is
 * being built it changes nothing: there {@link once} is the way to read a value as it is now.
 */
export const untracked = <T>(body: () => T): T => runTracked(undefined, body, isBuilding, isPartOfBuild);

/**
 * Runs `make`, which builds a view: something that is made once and then kept, as the view of a route. Nothing runs
 * again for what `make` reads itself, so a value that can change is an error to read there, unless in a function
 * child, an effect or a computed value, which follow it, or in {@link once}. The same holds for what the view builds
 * later, as the component of an item that comes into a list. A handler of an event and what comes after an `await`
 * are not part of the build.
 */
export const building = <T>(make: () => T): T => runTracked(undefined, make, true);

/** Whether what runs now belongs to a view that was built, for {@link buildingLater} when something else runs by then. */
export const belongsToBuild = (): boolean => isPartOfBuild;

/**
 * Runs `make` for an effect that builds a part of its view later: a build if the view was one. It does not make the
 * effect depend on what `make` reads.
 */
export const buildingLater = <T>(make: () => T, isBuild = isPartOfBuild): T => runTracked(undefined, make, isBuild);

/**
 * The value as it is now, read on purpose where it is not followed: `once(() => list.code)`. What is made of it
 * stays as it is when the value changes. It gives values and no view: a view that was made in it would not be held
 * to what it reads, so the view is made outside, of what is read here.
 */
export function once<T>(read: () => T): T {
    const value = runTracked(undefined, read);
    if (isBuilding && isView(value)) {
        reportMisuse(new Error("once(...) gave a view while a view was built. A view that is made in once is not held "
            + "to what it reads. Read the values in once and make the view outside of it, as in "
            + "new TableView(model, once(() => optionsOf(settings)))."));
    }
    return value;
}

/** Says what a view is, for {@link once}. */
export function viewsAre(test: (value: unknown) => boolean): void {
    isView = test;
}

/**
 * Says what happens when the program is written against a rule that JuiS can only see while it runs, as a view that
 * reads a value that can change while it is built. The problem is thrown unless something else is asked for here, as
 * logging it where the users are.
 */
export function onMisuse(report: (problem: Error) => void): void {
    reportMisuse = report;
}

/** Reports a problem of the kind that {@link onMisuse} is about. */
export const misuse = (problem: Error): void => reportMisuse(problem);

export const signal = <T>(value: T): Signal<T> => new Signal(value);
export const computed = <T>(compute: () => T): Computed<T> => new Computed(compute);

/**
 * An effect that lives as long as the program, or until it is disposed of. `body` may return a function that cleans
 * up before the next run and when the effect ends. An effect of a view is made with `component.effect(...)`, which
 * ends with the component, and also cleans up when the view is left.
 */
export function effect(body: () => unknown, schedule?: Schedule): Effect {
    if (isBuilding) {
        reportMisuse(new Error("effect(...) was called while a view was built, or in what its onShow(...) starts. Such an "
            + "effect ends with nothing of the view. An effect of a view is made with component.effect(...), which ends with "
            + "the component. What it returns to undo what it did runs each time the view is left too."));
    }
    return new Effect(body, schedule);
}

/**
 * A value that is either fixed or read again whenever it changes. It is the type of what is often a constant, as an
 * attribute, a label or the address of a link. What is there only to follow a value takes a function and nothing
 * else, as the options of a query or the key of `keyed`: a plain value there would be read once and never again.
 */
export type Reactive<T> = T | (() => T);

export const read = <T>(value: Reactive<T>): T => typeof value === "function" ? (value as () => T)() : value;
