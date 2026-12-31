import {h, route, type RouteContext, type RoutedView, router} from "../../src/ui.ts";
import {Contact} from "./examples.ts";

export default function customer(context: RouteContext<"/customers/:id/*">): RoutedView {
    const content = h("section");
    const contact = Contact.follow(() => Number(context.params.id), content);
    content.add(router([
        route("/", () => ({title: null, content: h("h1", () => contact.value?.name)})),
        route("/invoices", () => ({title: "Invoices", content: h("h1", "Invoices")})),
    ], context));
    return {title: () => contact.value?.name, content};
}
