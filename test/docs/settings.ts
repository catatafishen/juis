import {type Component, h, type RouteContext} from "../../src/ui.ts";

export default function settings(context: RouteContext<"/settings/*">): Component {
    return h("section", () => context.rest());
}
