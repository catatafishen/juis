import type {ConditionValue, EntityId, ListChanges, Row} from "juis/data";

/**
 * What the adapter and the server of this example say to each other, all of it in plain HTTP and JSON:
 *
 *     GET    /api/bills              a list, of which the header List-Query says which rows, see {@link ListQuery}
 *     QUERY  /api/bills              the same where that is too long for a header: it is the content then (RFC 10008)
 *     GET    /api/bills/7            one of them, or 404
 *     POST   /api/bills              makes one, and answers with it
 *     PATCH  /api/bills/7            changes what is in the content and nothing else, and answers with all of it
 *     DELETE /api/bills/7            is done as well when it was gone already
 *     PUT    /api/bills/7/scan       the file itself, for one field
 *     POST   /api/bills/7/send       an action, with its values
 *
 * An error is a problem in JSON as RFC 9457 has it, and its `detail` is for the user to read.
 *
 * Nothing of what is searched for is in an address. Addresses are written to the logs of servers and proxies and to the
 * history of the browser, and they go to other sites as the referrer. A header and the content of a request are not kept
 * unless somebody sets that up. All of it has to go over HTTPS, as anything has.
 */

/** A condition is its operator and what that is used on. A field is its name, or the path to it: `customer.name`. */
export type Where =
    | ["and" | "or", ...Where[]]
    /** As JuiS has it, no value fits only `=` and `!=` with null. A field to compare with is `{"field": "sentAt"}`. */
    | ["=" | "!=" | "<" | "<=" | ">" | ">=", field: string, to: ConditionValue | { field: string }]
    | ["in", field: string, values: ConditionValue[]]
    /** In capitals or not. */
    | ["contains", field: string, text: string]
    | ["month" | "day", field: string, value: number]
    /** One of the many that the field has fits all of the condition, which is on the fields of that one. */
    | ["any", field: string, Where];

/** Which rows a list has. What is left out is not asked for, and `{}` is every row in the order that the server likes. */
export interface ListQuery {
    where?: Where;
    /** The names of fields, the first of which counts most, with a `-` before one that goes down: `["-date", "id"]`. */
    sort?: string[];
    /** The rows with the text in one of the fields, first those that have it at the start of one of `sort`. */
    search?: { text: string; fields: string[]; sort: string[] };
    skip?: number;
    /** The server may give fewer. */
    limit?: number;
    /** Of every row that is left, and not only of those that are in the answer. */
    aggregates?: ["sum" | "countDistinct", field: string][];
    /** With the fields that lists leave out otherwise, as they are long. */
    whole?: true;
    /** For an answer that is a file: what is in its columns. */
    columns?: string[];
}

export interface ListResult {
    rows: Row[];
    total: number;
    aggregates?: number[];
}

/** RFC 9457. */
export interface Problem {
    status: number;
    title: string;
    detail?: string;
}

export type {EntityId, ListChanges, Row};

/** What every parser of structured header fields takes, in RFC 9651. */
const LONGEST_HEADER = 1024;

/**
 * The query as the value of a header: a String of RFC 9651 with JSON in it. Such a String is ASCII in double quotes, with a
 * backslash before a quote and before another backslash. JSON may be written in ASCII alone, and a JSON string of that is such
 * a String. So no library is needed on either side. Undefined when it is too long and has to be the content of a request.
 */
export function headerOf(query: ListQuery): string | undefined {
    const json = JSON.stringify(query).replace(/[\u007f-\uffff]/g, letter => `\\u${letter.charCodeAt(0).toString(16).padStart(4, "0")}`);
    return json.length > LONGEST_HEADER ? undefined : JSON.stringify(json);
}

/** Reads what {@link headerOf} wrote. What is in it is from outside, and is to be checked before it is used. */
export const queryOf = (header: string): unknown => JSON.parse(JSON.parse(header) as string);
