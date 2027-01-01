import {batch, computed, signal} from "../core/signals.ts";
import {NotFoundError} from "./adapter.ts";
import {loadFailed} from "./failures.ts";
import type {AnyEntity, EntityObject, IdOf, ReadOnlyModel} from "./model.ts";
import {again, type KeepingUp} from "./query.ts";

/**
 * One entity that is kept up to date while its owner is shown, made by {@link ReadOnlyModel.follow}. It is fetched
 * when the id changes and by the rules of a {@link Query}: when the model may have others now. A fetch that fails is
 * in {@link error} and is told to what `onLoadFailure` was given.
 */
export class Followed<T extends AnyEntity> {
    /** Whether an answer is on its way, or has not been asked for yet as the owner is not shown. */
    readonly loading = signal(true);
    readonly error = signal<unknown>(undefined);
    readonly #value;
    readonly #reloads = signal(0);
    #lastRequest = 0;
    #lastId: IdOf<T> | undefined;

    constructor(model: ReadOnlyModel<T>, id: () => IdOf<T> | undefined, owner: { effect(body: () => unknown): unknown },
                keepingUp: KeepingUp = {}) {
        const isMissing = signal<IdOf<T> | undefined>(undefined);
        this.#value = computed(() => {
            const wanted = id();
            if (!model.$isId(wanted) || isMissing.value === wanted) {
                return undefined;
            }
            const entity = model.ingest(wanted);
            // Also when it is loaded, as it may be deleted
            (entity as unknown as EntityObject).$version.track();
            const {$isDeleted, $isGone} = entity as unknown as EntityObject;
            return entity.isLoaded && !$isDeleted && !$isGone ? entity : undefined;
        });
        const keepUp = () => {
            const wanted = id();
            model.revision.track();
            this.#reloads.track();
            const request = ++this.#lastRequest;
            const settle = (error?: unknown) => batch(() => {
                const isGone = error instanceof NotFoundError;
                // That there is none is an answer, which the page shows, and no failure
                this.error.value = isGone ? undefined : error;
                this.loading.value = false;
                isMissing.value = isGone ? wanted : undefined;
            });
            if (wanted !== this.#lastId) {
                // What went wrong with another one says nothing about this one
                this.error.value = undefined;
                this.#lastId = wanted;
            }
            const known = wanted === undefined ? undefined : model.peek(wanted) as unknown as EntityObject | undefined;
            if (wanted === undefined || known?.$isDeleted || known?.isNew) {
                settle();
                return;
            }
            this.loading.value = true;
            model.fetch(wanted).then(() => request === this.#lastRequest && settle(), (error: unknown) => {
                if (request === this.#lastRequest) {
                    settle(error);
                    if (!(error instanceof NotFoundError)) {
                        loadFailed(error, `${model.name} ${wanted}`);
                    }
                }
            });
        };
        owner.effect(() => {
            keepUp();
            return again(keepingUp);
        });
    }

    /**
     * The entity once it is here, at once if the page has it already. Never that of an earlier id, and undefined
     * when the server does not have it, or no longer.
     */
    get value(): T | undefined {
        return this.#value.value;
    }

    /** Has it fetched again, once its owner is shown if it is not. */
    reload(): void {
        this.#reloads.update(count => count + 1);
    }
}
