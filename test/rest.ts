import {connect, type Filter, type Json} from "juis/data";
import {restAdapter, whereOf} from "../examples/rest/adapter.ts";

/** The tests that say what is sent speak to a server through the adapter of the examples, which is tested with them. */
connect(restAdapter);

export {ApiError} from "../examples/rest/api.ts";
export {exportRows} from "../examples/rest/reports.ts";
/** The filter as the server of the examples is sent it. */
export const sent = (filter: Filter): Json => whereOf(filter.condition!);
