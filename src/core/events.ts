/**
 * Typed events that travel up a tree of emitters. An {@link EventType} carries the type of its data and of the answer
 * a handler may give, so `emit`, `request` and `on` are checked against each other.
 */
export class EventType<Data = void, Answer = void> {
    declare readonly types: { data: Data; answer: Answer };
    readonly name: string;

    constructor(name: string) {
        this.name = name;
    }
}

export const eventType = <Data = void, Answer = void>(name: string): EventType<Data, Answer> => new EventType(name);

export class Emission<Data> {
    readonly data: Data;
    readonly origin: Emitter;
    stopped = false;

    constructor(data: Data, origin: Emitter) {
        this.data = data;
        this.origin = origin;
    }

    stop(): void {
        this.stopped = true;
    }
}

type Handler<Data, Answer> = (data: Data, emission: Emission<Data>) => Answer | Promise<Answer> | void;
type AnyHandler = Handler<unknown, unknown>;

export class Emitter {
    /** Where an event goes after this emitter. For a component this is the container it was added to. */
    parent: Emitter | undefined;
    #handlers: Map<EventType<unknown, unknown>, Set<AnyHandler>> | undefined;

    /** Returns a function that removes the handler again. */
    on<Data, Answer>(type: EventType<Data, Answer>, handler: Handler<Data, Answer>): () => void {
        this.#handlers ??= new Map();
        let handlers = this.#handlers.get(type);
        if (!handlers) {
            handlers = new Set();
            this.#handlers.set(type, handlers);
        }
        handlers.add(handler as AnyHandler);
        return () => handlers.delete(handler as AnyHandler);
    }

    /** Tells this emitter and its ancestors that something happened. Nobody has to listen. */
    emit<Data>(type: EventType<Data, void>, ...data: Data extends void ? [] : [Data]): void {
        this.#dispatch(type, data[0], false);
    }

    /**
     * Asks this emitter and its ancestors for something. The nearest handler that returns an answer ends the search;
     * the promise is rejected when there is none, since a request nobody answers is a mistake in the program.
     */
    ask<Data, Answer>(type: EventType<Data, Answer>, ...data: Data extends void ? [] : [Data]): Promise<Answer> {
        const answer = this.#dispatch(type, data[0], true);
        return answer === undefined
            ? Promise.reject(new Error(`Nothing handled the request "${type.name}"`))
            : Promise.resolve(answer as Answer | Promise<Answer>);
    }

    #dispatch(type: EventType<unknown, unknown>, data: unknown, untilAnswered: boolean): unknown {
        const emission = new Emission(data, this);
        for (let emitter: Emitter | undefined = this; emitter; emitter = emitter.parent) {
            for (const handler of emitter.#handlers?.get(type) ?? []) {
                const answer = handler(data, emission);
                if (untilAnswered && answer !== undefined) {
                    return answer;
                }
            }
            if (emission.stopped) {
                return undefined;
            }
        }
        return undefined;
    }
}
