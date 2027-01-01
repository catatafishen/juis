/** A module with several pages, for a route that takes one of them as its default. See `views.ts`. */
import {signal} from "juis/core";
import {type Component, h} from "juis/ui";

export const names = signal(["a"]);

export const listed = (): Component => h("p", names.value.join()); // unfollowed
export const listedElsewhere = (): Component => h("p", names.value.join()); // unfollowed
