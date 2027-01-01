/** A page that is the default of its module without a name. See `views.ts`. */
import {type Component, h} from "juis/ui";
import {names} from "./pages.ts";

export default (): Component => h("p", names.value.join()); // unfollowed
