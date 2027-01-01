import {batch, isTracking, misuse, signal, untracked} from "../core/signals.ts";
import {loadFailed} from "./failures.ts";
import type {AnyEntity, ListOptions, Page, ReadOnlyModel} from "./model.ts";

/** How a {@link Query}, and what {@link ReadOnlyModel.follow} gives, is kept up to date. */
export interface KeepingUp {
    /**
     * Whether it is fetched again each time the user comes back to the view that it is of: for what others change
     * meanwhile. What the view had is shown until the answer is here. Without it, only what may be another by what was
     * written here, or by what `Model.changed` was told, is fetched again.
     */
    readonly reloadOnReturn?: boolean;
}

/** What an effect returns to run again each time its view is shown again: there is something to undo, which is nothing. */
export const again = ({reloadOnReturn}: KeepingUp): (() => void) | undefined => reloadOnReturn ? () => undefined : undefined;

/**
 * A list of entities that follows its options. It fetches again when the options change, when an entity of the
 * model is created or deleted and when the application says that the server has others now, with aggregates also when
 * one is changed, and with `reloadOnReturn` when the user comes back to it. An answer that a newer request has
 * overtaken is dropped. A fetch that fails is in {@link error} and is told to what `onLoadFailure` was given, so a
 * view shows it only where it has something of its own to show. It is an effect that fetches again: the one of the
 * owner, or one of the caller around {@link fetch} for a query made with {@link fetchedByCaller}.
 */
export class Query<T extends AnyEntity> {
    readonly rows = signal<readonly T[]>([]);
    /** How many rows there are with those that are not here. Undefined where the server does not count them. */
    readonly total = signal<number | undefined>(0);
    /** Whether there are rows after the ones that are here, which {@link loadMore} fetches. */
    readonly hasMore = signal(false);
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
    /** What the rows are of, to tell a list that is fetched again from another one. */
    #asked = "";
    #more: Page<T>["more"];
    /** How many rows are on the page or on their way to it, when more than the options ask for were loaded. */
    #wanted: number | undefined;
    #isLoadingMore = false;
    #pageSize = 0;

    /**
     * `options` returns undefined while the list cannot be fetched yet. The query runs in an effect of the `owner`,
     * as the component that shows the list: it fetches while the owner is shown and ends with it.
     */
    constructor(model: ReadOnlyModel<T>, options: () => ListOptions<T> | undefined, owner: { effect(body: () => unknown): unknown },
                keepingUp: KeepingUp = {}) {
        this.#model = model;
        this.#options = options;
        owner.effect(() => {
            this.fetch();
            return again(keepingUp);
        });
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
        this.#isLoadingMore = false;
        if (!options) {
            this.loading.value = false;
            return;
        }
        if (options.aggregates?.length) {
            // A sum is another one after a change to an entity too, which leaves the rows of a list as they are
            this.#model.writes.track();
        }
        const {firstRow, maxRows} = options;
        const asked = JSON.stringify([this.#model.$request(options), firstRow, maxRows]);
        if (asked !== this.#asked) {
            this.#asked = asked;
            this.#wanted = undefined;
        }
        // What was loaded with loadMore() is fetched again too, and not taken away from whoever reads it
        this.#take(request, this.#model.list({...options, maxRows: this.#wanted ?? maxRows}), page => {
            this.rows.value = page.rows;
            this.aggregates.value = page.aggregates;
            this.isAnswered.value = true;
            this.#pageSize = maxRows ?? (this.#wanted === undefined ? page.rows.length : this.#pageSize);
        });
    }

    /**
     * Fetches the rows after the ones that are here, and adds them: as many as `maxRows` of the options, or as the server
     * gives at once. They stay when the list is fetched again, until the options are others. While they are on their way
     * or when there are none, it does nothing, so a button can call it without asking first.
     */
    loadMore(): void {
        const [more, rows] = [this.#more, this.rows.peek()];
        if (!more || this.#isLoadingMore) {
            return;
        }
        // Also for when the list is fetched again before the answer is here
        this.#wanted = rows.length + this.#pageSize;
        if (this.loading.peek()) {
            // It is being fetched again already, by a request for fewer rows
            untracked(() => this.fetch());
        } else {
            this.#take(++this.#lastRequest, more(this.#pageSize), page => {
                this.rows.value = [...new Set([...rows, ...page.rows])];
            });
        }
        this.#isLoadingMore = true;
    }

    /** Takes in the answer to a request, unless there has been another one since. */
    #take(request: number, answer: Promise<Page<T>>, takeIn: (page: Page<T>) => void): void {
        const isLatest = () => request === this.#lastRequest;
        this.loading.value = true;
        answer.then(page => isLatest() && batch(() => {
            this.#isLoadingMore = false;
            this.#more = page.more;
            this.hasMore.value = !!page.more;
            this.total.value = page.total;
            this.error.value = undefined;
            this.loading.value = false;
            takeIn(page);
        }), (error: unknown) => {
            if (isLatest()) {
                batch(() => {
                    this.#isLoadingMore = false;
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
