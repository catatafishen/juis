import type {AnyEntity, Field, Filter, Json, JsonObject, ListOptions, ReadOnlyModel} from "juis/data";
import {narrowing} from "./adapter.ts";
import {api, type Download} from "./api.ts";

/**
 * What this server also says about the rows of a list. It gives no entities, so it is no part of the adapter and
 * JuiS knows nothing of it.
 */

export type ExportFormat = "csv" | "excel" | "html" | "pdf";

const MEDIA_TYPES: Record<ExportFormat, string> = {
    csv: "text/csv",
    excel: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    html: "text/html",
    pdf: "application/pdf",
};

export interface ExportColumn<T = unknown> {
    /** A reference has no text of its own; export a field of what it refers to: `Ticket.fieldAt("status.name")`. */
    field: Field<T>;
    /** What stands above the column. The file has that row only when every column has a title, and never as csv. */
    title?: string;
    /** Adds a row with the sum of the column under the rows, which csv does not have. Only amounts are summed. */
    summed?: boolean;
}

export interface ExportOptions<T = unknown> extends Pick<ListOptions<T>, "filter" | "orderBy" | "search" | "query"> {
    format: ExportFormat;
    columns: readonly ExportColumn<T>[];
}

/** As the server is told which rows a list has. "false" is its word for none. */
function headersOf<T>({filter, orderBy = [], search}: Pick<ListOptions<T>, "filter" | "orderBy" | "search">) {
    return {
        ...narrowing({
            filter: filter?.condition, orderBy, search: search?.text ? {...search, orderBy: search.orderBy ?? []} : undefined,
        }),
        ...filter?.isNone && {"Where": "false"},
    };
}

/** Every row that the options leave, not a page of them, as a file. */
export function exportRows<T extends AnyEntity>(model: ReadOnlyModel<T>, options: ExportOptions<T>): Promise<Download> {
    const {columns} = options;
    // The server takes the titles apart at their commas
    const titles = columns.flatMap(({title}) => title === undefined ? [] : [title.replaceAll(",", " ")]);
    return api.download(model.path, MEDIA_TYPES[options.format], {
        query: options.query,
        headers: {
            ...headersOf(options),
            "Columns": columns.map(({field}) => field.name).join(","),
            "Column-Names": titles.length === columns.length ? titles.join(",") : undefined,
            "Summed-Columns": columns.filter(({summed}) => summed).map(({field}) => field.name).join(",") || undefined,
        },
    });
}

/** What another endpoint of the model says about the rows that the options leave, as `stats` of the bills. */
export const report = <R extends Json, T extends AnyEntity = AnyEntity>(
    model: ReadOnlyModel<T>, endpoint: string, options: Pick<ListOptions<T>, "filter" | "search" | "query"> = {},
): Promise<{ data: R; metadata: JsonObject }> =>
    api.request("GET", `${model.path}/${endpoint}`, {query: options.query, headers: headersOf(options)});

/** The different values that a field has among the entities that the filter leaves, of the list at `path` if given. */
export async function distinct<T extends AnyEntity, V>(
    model: ReadOnlyModel<T>, field: Field<T, V>, options: { filter?: Filter } & Pick<ListOptions, "query" | "path"> = {},
): Promise<V[]> {
    const {data} = await api.request<{ data: V[] }>("GET", `${options.path ?? model.path}/distinct/${field.name}`, {
        query: options.query,
        headers: {"Where": "true", ...headersOf(options).Where && {"Where": headersOf(options).Where}},
    });
    return data;
}
