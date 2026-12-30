import {signal} from "./signals.ts";

/**
 * Something that the user starts and that takes a while, as sending a form. What starts it shows {@link busy}, and
 * {@link problem} where the user reads what went wrong.
 */
export class Action<Args extends unknown[] = []> {
    readonly busy = signal(false);
    /** What went wrong the last time, in words, or nothing. It may be set, for what is wrong before a run. */
    readonly problem = signal("");
    readonly #body: (...args: Args) => unknown;
    readonly #failed: (error: unknown) => void;

    /** `failed` is told of an error instead of the console, for showing it in another place than {@link problem}. */
    constructor(body: (...args: Args) => unknown, failed: (error: unknown) => void = console.error) {
        this.#body = body;
        this.#failed = failed;
    }

    /** Does nothing while the last run is on its way: a second click is not a second order. */
    async run(...args: Args): Promise<void> {
        if (this.busy.peek()) {
            return;
        }
        this.problem.value = "";
        try {
            const done = this.#body(...args);
            // Not busy for what is done at once: a button would flash
            if (done instanceof Promise) {
                this.busy.value = true;
                await done;
            }
        } catch (error) {
            this.problem.value = error instanceof Error ? error.message : JSON.stringify(error);
            this.#failed(error);
        } finally {
            this.busy.value = false;
        }
    }
}
