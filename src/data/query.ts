import {batch, isTracking, misuse, signal} from "../core/signals.ts";
import {loadFailed} from "./failures.ts";
import type {AnyEntity, ListOptions, Page, ReadOnlyModel} from "./model.ts";

/**
 * A list of entities that follows its options. It fetches again when the options change, when an entity of the
 * model is created or deleted and when the application says that the server has others now, with aggregates also when one is changed, and an answer that a newer request has
 * overtaken is dropped. A fetch that fails is in {@link error} and is told to what `onLoadFailure` was given, so a
 * view shows it only where it has something of its own to show. It is an effect that fetches again: the one of the
 * owner, or one of the caller around {@link fetch} for a query made with {@link fetchedByCaller}.
 */
export class Query<T extends AnyEntity> {
    readonly rows = signal<readonly T[]>([]);
    readonly total = signal(0);
    readonly aggregates = signal<Page<T>["aggregates"]>(new Map());
    readonly loading = signal(false);
    /**
     * Whether the server has answered. Before it has, {@link rows} is empty too, so a view that says that there is
     * nothing asks for this first: `() => query.isAnswered.value && query.rows.value.length === 0`.
     */
    readonly isAnswered = signal(false);
    readonly error = signal<unknown>(undefined);
    readonly #model: ReadOnlyModel<T>;
    readonly #options: () => ListOptions<T> | undefined;
    readonly #reloads = signal(0);
    #lastRequest = 0;
    #isFollowed = false;

    /**
     * `options` returns undefined while the list cannot be fetched yet. The query runs in an effect of the `owner`,
     * as the component that shows the list: it fetches while the owner is shown and ends with it.
     */
    constructor(model: ReadOnlyModel<T>, options: () => ListOptions<T> | undefined, owner: { effect(body: () => void): unknown }) {
        this.#model = model;
        this.#options = options;
        owner.effect(() => this.fetch());
    }

    /**
     * A query that fetches nothing by itself: the caller calls {@link fetch}, in an effect when the list is to
     * follow its options, as where the effect has to come after others of the caller.
     */
    static fetchedByCaller<T extends AnyEntity>(model: ReadOnlyModel<T>, options: () => ListOptions<T> | undefined): Query<T> {
        return new Query(model, options, {effect: () => undefined});
    }

    /** Asks the server for the list now. An effect that calls it runs again when the list has to be fetched again. */
    fetch(): void {
        this.#isFollowed ||= isTracking();
        const options = this.#options();
        this.#model.revision.track();
        this.#reloads.track();
        // Also when nothing is asked for: an answer that is still on its way is to options that no longer hold
        const request = ++this.#lastRequest;
        if (!options) {
            this.loading.value = false;
            return;
        }
        if (options.aggregates?.length) {
            // A sum is another one after a change to an entity too, which leaves the rows of a list as they are
            this.#model.writes.track();
        }
        const isLatest = () => request === this.#lastRequest;
        this.loading.value = true;
        this.#model.list(options).then(page => isLatest() && batch(() => {
            this.rows.value = page.rows;
            this.total.value = page.total;
            this.aggregates.value = page.aggregates;
            this.error.value = undefined;
            this.loading.value = false;
            this.isAnswered.value = true;
        }), (error: unknown) => {
            if (isLatest()) {
                batch(() => {
                    this.error.value = error;
                    this.loading.value = false;
                });
                loadFailed(error, `the list of ${this.#model.name}`);
            }
        });
    }

    /** Has the effect that fetches the list fetch it again. */
    reload(): void {
        if (!this.#isFollowed) {
            misuse(new Error(`reload() was called on a query of ${this.#model.name} that no effect fetches, so nothing `
                + "would be fetched. Give the query an owner, or call fetch() from an effect."));
        }
        this.#reloads.update(count => count + 1);
    }
}
