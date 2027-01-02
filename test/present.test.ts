import {test} from "node:test";
import assert from "node:assert/strict";
import {onMisuse} from "../src/core/signals.ts";
import {type Entity, Field, Model, type Ref} from "../src/data/model.ts";
import {language} from "../src/i18n/i18n.ts";
import {
    type AnyField,
    cellOf,
    type Defaults,
    entityCell,
    fieldIn,
    fieldViewOf,
    invalidReason,
    isLabelled,
    labelOf,
    mayDelete,
    mayEdit,
    mayEditField,
    orderFieldOf,
    present,
    presentDefaults,
    problemOf,
    textsOf,
    titleOf,
    wasRefused,
    withView,
} from "../src/present/present.ts";

interface Contact extends Entity {
    name: string | null;
    city: string | null;
}

interface Unit extends Entity {
    name: string | null;
}

interface Bill extends Entity {
    number: number | null;
    paid: boolean;
    contact: Ref<Contact> | null;
    unit: Ref<Unit> | null;
}

const Contact = new Model<Contact>("Contact", "contacts", {name: "string", city: "string"});
const Unit = new Model<Unit>("Unit", "units", {name: "string"});
const Bill = new Model<Bill>("Bill", "bills", {
    number: "number",
    paid: "boolean",
    contact: {to: "Contact"},
    unit: {to: "Unit"},
});

const text = (value: unknown) => `text:${String(value)}`;
const noEditor = (shown: AnyField): never => {
    throw new Error(`No editor is asked for ${fieldIn(shown).name} here`);
};

function defaults(): Defaults {
    return {
        cells: {
            string: text,
            number: (value: number) => `number:${value}`,
            boolean: (value: boolean) => value ? "yes" : "no",
            date: text,
            timestamp: text,
            json: text,
        },
        editors: {
            string: noEditor, number: noEditor, boolean: noEditor, date: noEditor, timestamp: noEditor, json: noEditor,
            relation: noEditor,
        },
        reference: (model, entity) => `→${String(entityCell(model, entity))}`,
        list: cells => cells.join(", "),
    };
}

const bill = Bill.ingest({
    id: 1,
    number: 7,
    paid: true,
    contact: {id: 10, name: "Ada", city: "Vasa"},
    unit: {id: 20, name: "kg"}
});

test("nothing is shown before the application has said how it shows fields", () => {
    present(Bill, {fields: {number: {label: "No."}, paid: {label: "Paid"}, contact: {label: "Contact"}}});
    assert.throws(() => cellOf(Bill.fields.number, bill), /presentDefaults\(\)/);
});

test("a field without a cell of its own is shown as the application shows its kind", () => {
    presentDefaults(defaults());
    assert.equal(cellOf(Bill.fields.number, bill), "number:7");
    assert.equal(cellOf(Bill.fields.paid, bill), "yes");
    assert.equal(labelOf(Bill.fields.number), "No.");
    assert.equal(labelOf(Bill.fields.paid), "Paid");
});

test("showing a model that was never presented is an error that says what to do", () => {
    assert.throws(() => labelOf(Contact.fields.name), /Contact is shown but was never presented.*present\(Contact, \{}\)/);
    assert.throws(() => titleOf(Contact, bill.contact!.loaded!), /Contact is shown but was never presented/);
    assert.throws(() => cellOf(Bill.fields.contact, bill), /Contact is shown but was never presented/);
    assert.throws(() => labelOf(Bill.fieldAt("contact.name")), /Contact is shown but was never presented/);
});

test("a model with nothing to say about itself is presented as such", () => {
    present(Unit, {});
    assert.equal(isLabelled(Unit.fields.name), false);
    assert.throws(() => labelOf(Unit.fields.name), /Unit.name is shown under its name/);
    assert.equal(cellOf(Bill.fields.unit, bill), "→kg");
});

test("a model is presented once", () => {
    assert.throws(() => present(Unit, {}), /Unit is presented twice/);
});

test("a field at a path is shown as the field at its end, with the entity that has it, and labelled as of the reference", () => {
    present(Contact, {
        title: contact => `${contact.name} of ${contact.city}`,
        orderBy: Contact.fields.city,
        fields: {name: {label: "Name", cell: (name, contact) => `${name} (${contact.city})`}},
    });
    const name = Bill.fieldAt("contact.name");
    assert.equal(labelOf(name), "Contact: Name");
    assert.equal(labelOf(withView(name, {label: "Customer"})), "Customer");
    assert.equal(cellOf(name, bill), "Ada (Vasa)");
    assert.equal(cellOf(Bill.fields.contact, bill), "→Ada of Vasa");
    assert.equal(orderFieldOf(Bill.fields.contact)?.name, "contact.city");
});

test("what a field at a path is called is for the application to say, which has the texts of its fields", () => {
    interface Depot extends Entity {
        name: string | null;
    }

    interface Round extends Entity {
        depot: Ref<Depot> | null;
    }

    const Depot = new Model<Depot>("PathDepot", "depots", {name: "string"});
    const Round = new Model<Round>("Round", "rounds", {depot: {to: "PathDepot"}});
    present(Depot, {texts: {en: {name: {label: "Name"}}, de: {name: {label: "Name"}}}});
    present(Round, {texts: {en: {depot: {label: "Depot", genitive: "Depot's"}}, de: {depot: {label: "Lager", genitive: "Lagers"}}}});
    const name = Round.fieldAt("depot.name");
    assert.equal(labelOf(name), "Depot: Name");
    presentDefaults({
        ...defaults(),
        pathLabel: (reference, rest) => language.value === "de" ? `${labelOf(rest)} des ${String(textsOf(reference)?.genitive)}`
            : `${String(textsOf(reference)?.genitive)} ${labelOf(rest).toLowerCase()}`,
    });
    try {
        assert.equal(labelOf(name), "Depot's name");
        language.value = "de";
        assert.equal(labelOf(name), "Name des Lagers");
        assert.equal(labelOf(withView(name, {label: "Ort"})), "Ort");
    } finally {
        language.value = "en";
        presentDefaults(defaults());
    }
    assert.throws(() => present(new Model<Depot>("WrongDepot", "", {name: "string"}), {texts: {sv_FI: {}}}), /"sv_FI" is not how a language is written/);
});

test("a field shown another way keeps what its model says about it, also when that is said later", () => {
    interface Stock extends Entity {
        name: string | null;
    }

    const Stock = new Model<Stock>("Stock", "stocks", {name: "string"});
    const shouted = withView(Stock.fields.name, {cell: name => String(name).toUpperCase()});
    present(Stock, {fields: {name: {label: "Stock", required: true}}});
    const stock = Stock.ingest({id: 1, name: "main"});
    assert.equal(cellOf(shouted, stock), "MAIN");
    assert.equal(labelOf(shouted), "Stock");
    assert.equal(fieldViewOf(shouted).required, true);
    assert.equal(cellOf(Stock.fields.name, stock), "text:main");
});

test("an entity cannot be saved without what its fields require", () => {
    interface Item extends Entity {
        name: string | null;
        price: number | null;
    }

    const Item = new Model<Item>("Item", "items", {name: "string", price: "number"});
    present(Item, {
        fields: {
            name: {label: "Name", required: true},
            price: {label: "Price", validate: (price, label) => price < 0 ? `${label} cannot be negative.` : undefined},
        },
    });
    const fields = [Item.fields.name, Item.fields.price];
    assert.equal(invalidReason(fields, Item.create({price: 1})), "Name is a required field.");
    assert.equal(invalidReason(fields, Item.create({name: "a", price: -1})), "Price cannot be negative.");
    assert.equal(invalidReason(fields, Item.create({name: "a"})), undefined);
    // What an entity was saved with is not held against a form that did not change it
    const item = Item.ingest({id: 1, name: null, price: -1});
    assert.equal(invalidReason(fields, item), undefined);
    item.price = -2;
    assert.equal(invalidReason(fields, item), "Price cannot be negative.");
    item.price = 2;
    assert.equal(invalidReason(fields, item), undefined);
    const named = Item.ingest({id: 2, name: "a", price: 1});
    named.name = null;
    assert.equal(invalidReason(fields, named), "Name is a required field.");
    // Each field answers for itself, and a form can ask whether the entity was refused
    assert.equal(problemOf(Item.fields.name, named), "Name is a required field.");
    assert.equal(problemOf(Item.fields.price, named), undefined);
    assert.equal(wasRefused(named), true);
    named.name = "b";
    assert.equal(invalidReason(fields, named), undefined);
    assert.equal(wasRefused(named), false);
});

test("a field shown another way is not another field: it refers to the one there is", () => {
    interface Part extends Entity {
        size: number | null;
    }

    const Part = new Model<Part>("Part", "parts", {size: "number"});
    present(Part, {fields: {size: {label: "Size", required: true}}});
    const wide = withView(Part.fields.size, {label: "Width"});
    assert.equal(wide instanceof Field, false);
    assert.equal(wide.field, Part.fields.size);
    assert.equal(fieldIn(wide), fieldIn(Part.fields.size));
    // Shown yet another way, it keeps what it was shown with already
    const helped = withView(wide, {help: "In metres"});
    assert.equal(helped.field, Part.fields.size);
    assert.equal(labelOf(helped), "Width");
    assert.equal(fieldViewOf(helped).help, "In metres");
    assert.equal(fieldViewOf(helped).required, true);
    assert.equal(labelOf(Part.fields.size), "Size");
});

test("what the editor of a field fills in besides it is said with the field, and saved with it", () => {
    interface Letter extends Entity {
        name: string | null;
        street: string | null;
        text: string | null;
    }

    const Letter = new Model<Letter>("Letter", "letters", {name: "string", street: "string", text: "string"});
    present(Letter, {fields: {name: {fills: ["street"]}}});
    assert.deepEqual(Letter.fields.name.sentNames, [["name"], ["street"]]);
    assert.deepEqual(Letter.fields.text.sentNames, [["text"]]);
});

test("a value that is not saved is marked as the application says, with the saved value at hand", () => {
    interface Shelf extends Entity {
        name: string | null;
    }

    const Shelf = new Model<Shelf>("Shelf", "shelves", {name: "string"});
    present(Shelf, {fields: {name: {label: "Name"}}});
    const shelf = Shelf.ingest({id: 1, name: "A"});
    presentDefaults({...defaults(), unsaved: (cell, before) => `${String(cell)} (was ${String(before())})`});
    assert.equal(cellOf(Shelf.fields.name, shelf), "text:A");
    shelf.name = "B";
    assert.equal(cellOf(Shelf.fields.name, shelf), "text:B (was text:A)");
    assert.equal(cellOf(Shelf.fields.name, Shelf.create({name: "New"})), "text:New");
    presentDefaults(defaults());
    assert.equal(cellOf(Shelf.fields.name, shelf), "text:B");
});

test("a model says which of its entities and fields may be changed and deleted, and all may when it says nothing", () => {
    interface Order extends Entity {
        note: string | null;
        closed: boolean;
    }

    const Order = new Model<Order>("Order", "orders", {note: "string", closed: "boolean"});
    present(Order, {
        editable: order => !order.closed,
        deletable: order => order.note === null,
        fieldEditable: (order, field) => field.name !== "closed" || order.note !== null,
    });
    const open = Order.ingest({id: 1, note: null, closed: false});
    const closed = Order.ingest({id: 2, note: "sent", closed: true});
    assert.deepEqual([mayEdit(Order, open), mayEdit(Order, closed)], [true, false]);
    assert.deepEqual([mayDelete(Order, open), mayDelete(Order, closed)], [true, false]);
    assert.equal(mayEditField(Order.fields.closed, open), false);
    assert.equal(mayEditField(Order.fields.closed, closed), true);
    assert.equal(mayEditField(Order.fields.note, open), true);
    assert.equal(mayEdit(Order, Order.create({closed: true})), true, "what is not saved yet can be filled in");
    assert.equal(mayEdit(Unit, bill.unit!.loaded!), true);
    assert.equal(mayDelete(Unit, bill.unit!.loaded!), true);
    assert.equal(mayEditField(Unit.fields.name, bill.unit!.loaded!), true);
});

/** What is reported as misuse while `body` runs, where the application has asked to be told rather than have it fail. */
function misuseIn(body: () => void): string[] {
    const told: string[] = [];
    onMisuse(problem => told.push(problem.message));
    try {
        body();
    } finally {
        onMisuse(problem => {
            throw problem;
        });
    }
    return told;
}

test("an unpresented model is misuse, which an application may be told of once rather than have it fail", () => {
    interface Depot extends Entity {
        name: string | null;
    }

    const Depot = new Model<Depot>("Depot", "depots", {name: "string"});
    const depot = Depot.ingest({id: 1, name: "north"});
    const told = misuseIn(() => {
        assert.equal(cellOf(Depot.fields.name, depot), "text:north");
        assert.equal(titleOf(Depot, depot), "north");
    });
    assert.equal(told.length, 1);
    assert.match(told[0]!, /Depot is shown but was never presented/);
});

test("a field that is shown under its name for want of a label is misuse, told once", () => {
    interface Shelf extends Entity {
        name: string | null;
        height: number | null;
    }

    const Shelf = new Model<Shelf>("Shelf", "shelves", {name: "string", height: "number"});
    present(Shelf, {fields: {name: {label: "Name"}}});
    assert.equal(labelOf(Shelf.fields.name), "Name");
    assert.equal(isLabelled(Shelf.fields.height), false);
    const told = misuseIn(() => {
        assert.equal(labelOf(Shelf.fields.height), "height");
        assert.equal(labelOf(Shelf.fields.height), "height");
    });
    assert.deepEqual(told.map(message => message.split(" ")[0]), ["Shelf.height"]);
});

test("the label of a field is asked for only when something is wrong with its value", () => {
    interface Box extends Entity {
        height: number | null;
    }

    const Box = new Model<Box>("Box", "boxes", {height: "number"});
    present(Box, {fields: {height: {validate: (height, label) => height < 0 ? `${label} cannot be negative.` : undefined}}});
    assert.deepEqual(misuseIn(() => assert.equal(problemOf(Box.fields.height, Box.create({height: 1})), undefined)), []);
    assert.equal(misuseIn(() => assert.equal(problemOf(Box.fields.height, Box.create({height: -1})), "height cannot be negative.")).length, 1);
});

test("many behind a reference are an empty cell while it is missing, and a required list has something in it", () => {
    interface Group extends Entity {
        name: string | null;
    }

    interface Member extends Entity {
        groups: Ref<Group>[];
    }

    interface Membership extends Entity {
        member: Ref<Member> | null;
        groups: Ref<Group>[];
    }

    const Group = new Model<Group>("RequiredGroup", "groups", {name: "string"});
    const Member = new Model<Member>("GroupMember", "members", {groups: {to: "RequiredGroup", many: true}});
    const Membership = new Model<Membership>("Membership", "memberships", {
        member: {to: "GroupMember"}, groups: {to: "RequiredGroup", many: true},
    });
    present(Group, {});
    present(Member, {});
    present(Membership, {fields: {groups: {required: true, label: "Groups", validate: () => "An empty one is not asked about"}}});
    presentDefaults(defaults());
    assert.equal(cellOf(Membership.fieldAt("member.groups"), Membership.ingest({id: 1, member: null, groups: []})), "");
    const membership = Membership.create({});
    assert.match(problemOf(Membership.fields.groups, membership)!, /^Groups is a required field/);
    membership.groups = [Group.ingest({id: 1, name: "A"})];
    assert.equal(problemOf(Membership.fields.groups, membership), "An empty one is not asked about");
});
