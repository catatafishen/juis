import {Window} from "happy-dom";

/** Gives the tests a document, as the components create their elements through the global one. */
const window = new Window({url: "http://localhost/"});
Object.assign(globalThis, {
    window,
    document: window.document,
    Node: window.Node,
    HTMLElement: window.HTMLElement,
    history: window.history,
    location: window.location,
});
