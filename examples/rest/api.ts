import type {Json} from "juis/data";

/** The requests to the server, for the adapter and for the commands of the application. */

/** What the server answered instead of what was asked for. A network that is gone is another error. */
export class ApiError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

export interface RequestOptions {
    headers?: Record<string, string | number | undefined>;
    query?: Record<string, string | number | undefined>;
    body?: Json;
}

export interface Download {
    blob: Blob;
    name: string;
}

const RETRY_DELAY_MS = 1000;
const ATTEMPTS = 3;

const wait = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));
const whenOnline = () => navigator.onLine === false
    ? new Promise(resolve => addEventListener("online", resolve, {once: true}))
    : Promise.resolve();

async function errorOf(response: Response): Promise<ApiError> {
    const body = await response.json().catch(() => null) as { error?: string | { id?: string } } | null;
    if (response.status === 403) {
        return new ApiError(403, "Sorry, it seems you don't have the needed permissions to complete this operation.");
    }
    if (typeof body?.error === "string") {
        return new ApiError(response.status, body.error);
    }
    if (body?.error?.id) {
        return new ApiError(response.status, `Request failed. An error was logged with the following Id: ${body.error.id}`);
    }
    return new ApiError(response.status, `Request failed. Response status ${response.status}.`);
}

/** The REST API of one server. Header values are URI-encoded, which is how the server reads them. */
export class Api {
    /** Sent with every request. */
    headers: Record<string, string> = {};
    readonly #baseUrl: string;

    constructor(baseUrl = "/api") {
        this.#baseUrl = baseUrl;
    }

    /** Called with the `version` header of every response, for noticing that the server was updated. */
    onVersion: (version: string | null) => void = () => undefined;

    async request<T = Json>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
        const text = await (await this.#respond(method, path, options)).text();
        return (text === "" ? {} : JSON.parse(text)) as T;
    }

    /** Sends a file as the multipart form field `file`. */
    async upload<T = Json>(path: string, file: File, options: Omit<RequestOptions, "body"> = {}): Promise<T> {
        const form = new FormData();
        form.append("file", file);
        return JSON.parse(await (await this.#respond("POST", path, options, form)).text()) as T;
    }

    /** Fetches a file in the format that the media type names, with the name that the server gives it. */
    async download(path: string, mediaType: string, options: RequestOptions = {}): Promise<Download> {
        const response = await this.#respond("GET", path, {...options, headers: {...options.headers, Accept: mediaType}});
        const name = /filename="?([^";]+)/.exec(response.headers.get("content-disposition") ?? "")?.[1];
        return {blob: await response.blob(), name: name ?? "download"};
    }

    /** The browser sets the Content-Type header of a form itself, with the boundary between its parts. */
    async #respond(method: string, path: string, options: RequestOptions, form?: FormData): Promise<Response> {
        const query = Object.entries(options.query ?? {}).filter(([, value]) => value !== undefined)
            .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value!)}`).join("&");
        const headers = new Headers(form ? {} : {"Content-Type": "application/json"});
        Object.entries({...this.headers, ...options.headers}).filter(([, value]) => value !== undefined)
            .forEach(([name, value]) => headers.set(name, encodeURI(String(value))));
        const body = form ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
        const response = await this.#fetch(`${this.#baseUrl}/${path}${query && "?" + query}`, {method, headers, body});
        this.onVersion(response.headers.get("version"));
        if (!response.ok) {
            throw await errorOf(response);
        }
        return response;
    }

    /**
     * Waits for the network when the browser is offline. Only a read is tried again after a network failure: the
     * server may have carried out a write whose answer was lost.
     */
    async #fetch(url: string, init: RequestInit, attempt = 1): Promise<Response> {
        await whenOnline();
        try {
            return await fetch(url, init);
        } catch (error) {
            if (init.method !== "GET" || attempt >= ATTEMPTS) {
                throw error;
            }
            await wait(RETRY_DELAY_MS);
            return this.#fetch(url, init, attempt + 1);
        }
    }
}

export const api = new Api();
