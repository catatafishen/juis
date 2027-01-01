/** A page that has a name in its module and is its default under another. See `views.ts`. */
import {type Component, h} from "juis/ui";
import {names} from "./pages.ts";

const page = (): Component => h("p", names.value.join()); // unfollowed

export default page;
