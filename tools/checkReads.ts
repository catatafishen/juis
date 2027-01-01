#!/usr/bin/env node
/**
 * Finds the values that a view reads while it is built without following them, by reading the program instead of
 * running it: `juis-check-reads [tsconfig.json]`, the command of the package. What JuiS throws for when the view is opened is
 * reported here for every page, form and tab at once, opened or not. So is a free `effect(...)` that a view starts while
 * it is built, or in its `onShow`.
 *
 * It starts at what `building(...)` is given and follows the calls from there. A read is a call of `track` in the
 * signals of JuiS, or a field of an entity. What is handed to an effect, a computed value or an element as a
 * function is followed and so may read; `once(...)` is left out; what `each` and `keyed` build later is a build.
 * A function that is kept somewhere and called from there, as an option or a hook of a model, is found by where it
 * is kept: everything that is put there counts when it is called in a build.
 *
 * It is not a proof. A function that is reached through an interface is not followed, a record that is looked up
 * by key holds all that any of its keys holds, and what stands after an `await` in the source is taken as after it.
 * The error that JuiS throws stays the rule.
 */
import {mkdtempSync, realpathSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {API, type Checker, isUnionType, type NodeHandle, type Project, SymbolFlags, type Type} from "typescript/sync";
import {
    type ArrowFunction,
    type BindingElement,
    type CallExpression,
    type ClassDeclaration,
    type ClassExpression,
    type ConstructorDeclaration,
    type FunctionDeclaration,
    type FunctionExpression,
    type GetAccessorDeclaration,
    isArrowFunction,
    isAsExpression,
    isAwaitExpression,
    isBinaryExpression,
    isBindingElement,
    isCallExpression,
    isClassDeclaration,
    isClassExpression,
    isConditionalExpression,
    isConstructorDeclaration,
    isElementAccessExpression,
    isExportAssignment,
    isExpressionWithTypeArguments,
    isFunctionDeclaration,
    isFunctionExpression,
    isFunctionLike,
    isGetAccessorDeclaration,
    isIdentifier,
    isInterfaceDeclaration,
    isMethodDeclaration,
    isNewExpression,
    isNonNullExpression,
    isObjectLiteralExpression,
    isParameterDeclaration,
    isParenthesizedExpression,
    isPropertyAccessExpression,
    isPropertyAssignment,
    isPropertyDeclaration,
    isPropertySignatureDeclaration,
    isReturnStatement,
    isSatisfiesExpression,
    isShorthandPropertyAssignment,
    isStringLiteral,
    isTypeAssertion,
    isTypeNode,
    isVariableDeclaration,
    type MethodDeclaration,
    type NewExpression,
    type Node,
    type ObjectLiteralExpression,
    type PropertyAccessExpression,
    SyntaxKind,
} from "typescript/ast";

/** The folder of the package: this tool is in `tools` of it, and in `dist/tools` where it is built. */
const PACKAGE = path.resolve(import.meta.dirname, path.basename(path.dirname(import.meta.dirname)) === "dist" ? "../.." : "..");
/** The source of JuiS, wherever the package is: its files as TypeScript names them. */
const JUIS = `${path.join(PACKAGE, "src").split(path.sep).join("/")}/`;
/** The condition that the entry points of the package give their source under: see `exports` in its `package.json`. */
const SOURCE_CONDITION = "juis-source";
const SIGNALS = `${JUIS}core/signals.ts`;
const MODEL = `${JUIS}data/model.ts`;
/** The functions of the signals that say what a build is. */
const SPECIAL = ["once", "runTracked", "track", "building", "buildingLater", "effect"] as const;
/** Methods of arrays and texts that call what they are given before they return. */
const CALLS_AT_ONCE = new Set(["map", "forEach", "filter", "flatMap", "some", "every", "find", "findIndex", "findLast",
    "findLastIndex", "reduce", "reduceRight", "sort", "toSorted", "from", "replace", "replaceAll"]);
const HELD_THROUGH = 4;

type Literal = ArrowFunction | FunctionExpression;
type Made = Literal | FunctionDeclaration | MethodDeclaration | GetAccessorDeclaration | ConstructorDeclaration;
type Class = ClassDeclaration | ClassExpression;
type Call = CallExpression | NewExpression;
type Special = typeof SPECIAL[number];
/** How a function treats what it is given: builds with it later, calls it before it returns, or keeps it. */
type Handing = "later" | "at once" | "kept";

/** Everything that a record holds under any of its keys, as the editors of `editors[kind]`. */
interface Elements {
    readonly elementsOf: string;
}

/** Where a function is kept to be called from: a parameter, a property, a field, the elements of a record. */
type Slot = Node | Elements;

/** What an expression that is called stands for: functions, and slots that hold one. */
interface Held {
    functions: Made[];
    slots: Slot[];
}

/** One step from a build to a read: the call that leads on, or a word about where the walk went. */
type Link = Node | string;

/** What a walk through the code of a function does about what it meets. */
interface Flow {
    /** Nothing after an `await` belongs to the build. */
    stopped: boolean;

    reads(site: Node): void;

    /** A free effect is made, which is not of any view. */
    startsEffect(site: Node): void;

    calls(target: Made | Class, site: Node): void;

    /** A function that is written where it is called, as the one of `map`. */
    inline(literal: Literal): void;

    callsSlot(slot: Slot, site: Node): void;

    /** A function that is written here and called some other time. */
    defers(literal: Literal): void;

    buildsLater(held: Held, site: Node): void;
}

export interface Finding {
    /** A value that is read and not followed, or a free `effect(...)`, which does not end with the view. */
    kind: "read" | "effect";
    /** The file and the line of it. */
    at: string;
    what: string;
    /** One way from a build to it: where the build starts, and every call on the way. */
    chain: string[];
    /** Where every build starts that the read is reached from: a read in a shared part is reached from many. */
    builds: string[];
}

const SEED = "seed ";

const ignore = (): void => undefined;
const walkingNothing = (): Flow =>
    ({
        stopped: false, reads: ignore, startsEffect: ignore, calls: ignore, inline: ignore, callsSlot: ignore,
        defers: ignore, buildsLater: ignore,
    });

const fileOf = (node: Node): string => node.getSourceFile().fileName;
const keyOf = (node: Node): string => `${fileOf(node)}:${node.pos}:${node.end}:${node.kind}`;
const slotKey = (slot: Slot): string => "elementsOf" in slot ? slot.elementsOf : keyOf(slot);
const inJuis = (node: Node): boolean => fileOf(node).startsWith(JUIS);
/** The source of the project and of JuiS, wherever JuiS is installed. What other packages do is not looked into. */
const isFollowed = (file: string): boolean => !file.endsWith(".d.ts") && (file.startsWith(JUIS) || !file.includes("/node_modules/"));

/** The name of a property of an object literal and what it is given, where the name is written out. */
function namedValue(property: ObjectLiteralExpression["properties"][number]): { name: string; value: Node } | undefined {
    if (!isPropertyAssignment(property) && !isShorthandPropertyAssignment(property) && !isMethodDeclaration(property)) {
        return undefined;
    }
    const {name} = property;
    if (!isIdentifier(name) && !isStringLiteral(name)) {
        return undefined;
    }
    if (isPropertyAssignment(property)) {
        return {name: name.text, value: property.initializer};
    }
    return {name: name.text, value: isShorthandPropertyAssignment(property) ? name : property};
}

const isLiteral = (node: Node): node is Literal => isArrowFunction(node) || isFunctionExpression(node);
const isMade = (node: Node): node is Made => isLiteral(node) || isFunctionDeclaration(node) || isMethodDeclaration(node)
    || isGetAccessorDeclaration(node) || isConstructorDeclaration(node);
/** A function, or a name that may stand for one. */
const mayHoldFunction = (value: Node): boolean => isMade(value) || isIdentifier(value) || isPropertyAccessExpression(value);
const isClass = (node: Node): node is Class => isClassDeclaration(node) || isClassExpression(node);
const isCall = (node: Node): node is Call => isCallExpression(node) || isNewExpression(node);
const isInside = (node: Node, ancestor: Node): boolean =>
    fileOf(node) === fileOf(ancestor) && ancestor.pos <= node.pos && node.end <= ancestor.end;
/** A parameter that is called inside its own function: where the function is called says what that means. */
const isOwnParameter = (slot: Slot, site: Node): boolean =>
    !("elementsOf" in slot) && isParameterDeclaration(slot) && isInside(site, slot.parent);
const isUndefined = (node: Node | undefined): boolean => !!node && isIdentifier(node) && node.text === "undefined";
const isAssignment = (node: Node): boolean => isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken;
const constructorOf = (made: Class): ConstructorDeclaration | undefined =>
    made.members.find((member): member is ConstructorDeclaration => isConstructorDeclaration(member) && !!member.body);
const signatureOf = (made: Made | Class | undefined): Made | undefined => made && isClass(made) ? constructorOf(made) : made;

function unwrap(node: Node): Node {
    let inner = node;
    while (isParenthesizedExpression(inner) || isAsExpression(inner) || isNonNullExpression(inner)
    || isSatisfiesExpression(inner) || isTypeAssertion(inner)) {
        inner = inner.expression;
    }
    return inner;
}

/** A handler of an event, which is no part of a build: `onclick: () => …`. */
function isHandler(literal: Literal): boolean {
    const holder = literal.parent;
    return isPropertyAssignment(holder) && isIdentifier(holder.name) && holder.name.text.startsWith("on");
}

function parameterAt(made: { readonly parameters: readonly Node[] }, index: number): Node | undefined {
    const last = made.parameters.at(-1);
    return made.parameters[index] ?? (last && isParameterDeclaration(last) && last.dotDotDotToken ? last : undefined);
}

const parameterIndex = (made: Made, slot: Slot): number =>
    made.parameters.findIndex(parameter => slotKey(parameter) === slotKey(slot));

/** The function that a function returns, as `lexicon(texts)` returns the one that gives a phrase. */
function returnedBy(made: Made): Literal | undefined {
    if (!made.body) {
        return undefined;
    }
    const body = unwrap(made.body);
    if (isLiteral(body)) {
        return body;
    }
    let returned: Literal | undefined;
    const scan = (node: Node): void => {
        if (isMade(node) || isClass(node)) {
            return;
        }
        const value = isReturnStatement(node) && node.expression ? unwrap(node.expression) : undefined;
        if (value && isLiteral(value)) {
            returned ??= value;
        }
        node.forEachChild(scan);
    };
    scan(made.body);
    return returned;
}

class ReadCheck {
    readonly #project: Project;
    readonly #checker: Checker;
    readonly #root: string;
    readonly #calleeOfCall = new Map<string, Node | undefined>();
    readonly #declarationsOfName = new Map<string, Node[]>();
    readonly #putInto = new Map<string, Node[]>();
    /** The declarations that an object literal is put into, for the keys of it that are not declared. */
    readonly #recordsIn = new Map<string, Node[]>();
    /** By name, the properties of object literals that are asked for no type, or for the one they have themselves. */
    readonly #undeclared = new Map<string, { literal: ObjectLiteralExpression; value: Node }[]>();
    readonly #entities = new Map<string, boolean>();
    readonly #atOnce = new Map<string, Set<number>>();
    readonly #later = new Map<string, Set<number>>();
    readonly #juisReads = new Map<string, boolean>();
    readonly #seeds: Node[] = [];
    /** Each with what was walked when it was found: a function, or what a slot holds. */
    readonly #findings = new Map<string, { finding: Finding; foundIn: Set<string> }>();
    /** What was walked, each with what led to it: another one that was walked, or a seed. */
    readonly #reachedFrom = new Map<string, Set<string>>();
    readonly #lineStarts = new Map<string, number[]>();

    constructor(project: Project, root: string) {
        this.#project = project;
        this.#checker = project.checker;
        this.#root = root;
    }

    run(): Finding[] {
        const program = this.#project.program;
        // A test builds views that read on purpose, to see the error
        const files = program.getSourceFileNames()
            .filter(name => isFollowed(name) && !name.endsWith(".test.ts"))
            .flatMap(name => program.getSourceFile(name) ?? []);
        files.forEach(file => this.#collect(file));
        for (const seed of this.#seeds) {
            const held = this.#heldBy(seed);
            const from = SEED + this.#where(seed);
            held.functions.forEach(made => this.#build(made, [seed], from));
            held.slots.forEach(slot => this.#callSlot(slot, [seed], from));
        }
        return [...this.#findings.values()].map(({finding, foundIn}) => ({...finding, builds: this.#seedsOf(foundIn)}));
    }

    /** Says what led to something that is walked, and whether it is walked for the first time. */
    #isFirstWalk(id: string, from: string): boolean {
        const known = this.#reachedFrom.get(id);
        if (known) {
            known.add(from);
            return false;
        }
        this.#reachedFrom.set(id, new Set([from]));
        return true;
    }

    /** Where the builds start that lead to any of what was walked. */
    #seedsOf(walked: ReadonlySet<string>): string[] {
        const seen = new Set(walked);
        for (const id of seen) {
            this.#reachedFrom.get(id)?.forEach(from => seen.add(from));
        }
        return [...seen].filter(id => id.startsWith(SEED)).map(id => id.slice(SEED.length))
            .sort((a, b) => a.localeCompare(b));
    }

    #inProject(node: Node): boolean {
        return isFollowed(fileOf(node));
    }

    #resolved(handle: NodeHandle | undefined): Node | undefined {
        try {
            return handle?.resolve(this.#project);
        } catch {
            // A declaration in a file that the program does not have
            return undefined;
        }
    }

    #where(node: Node): string {
        const file = node.getSourceFile();
        let starts = this.#lineStarts.get(file.fileName);
        if (!starts) {
            starts = [0];
            for (let at = file.text.indexOf("\n"); at >= 0; at = file.text.indexOf("\n", at + 1)) {
                starts.push(at + 1);
            }
            this.#lineStarts.set(file.fileName, starts);
        }
        const start = node.getStart();
        const line = starts.findLastIndex(lineStart => lineStart <= start) + 1;
        return `${path.relative(this.#root, file.fileName)}:${line}`;
    }

    /** The declaration of what a call calls: a function with its code, or only the type of one. */
    #calleeOf(call: Call): Node | undefined {
        const id = keyOf(call);
        if (!this.#calleeOfCall.has(id)) {
            let declaration: Node | undefined;
            try {
                declaration = this.#resolved(this.#checker.getResolvedSignature(call).declaration);
            } catch {
                declaration = undefined;
            }
            if (!declaration && isNewExpression(call)) {
                declaration = this.#declarationsOf(unwrap(call.expression)).find(isClass);
            }
            this.#calleeOfCall.set(id, declaration);
        }
        return this.#calleeOfCall.get(id);
    }

    /** The declarations of what an identifier, or the name of a property that is read, stands for. */
    #declarationsOf(node: Node): Node[] {
        const name = isPropertyAccessExpression(node) ? node.name : node;
        const id = keyOf(name);
        let declarations = this.#declarationsOfName.get(id);
        if (!declarations) {
            declarations = this.#declarationsOfSymbolAt(name);
            this.#declarationsOfName.set(id, declarations);
        }
        return declarations;
    }

    #declarationsOfSymbolAt(name: Node): Node[] {
        try {
            let symbol = this.#checker.getSymbolAtLocation(name);
            if (symbol && symbol.flags & SymbolFlags.Alias) {
                symbol = this.#checker.getAliasedSymbol(symbol);
            }
            const found = new Map<string, Node>();
            for (const handle of symbol ? [symbol.valueDeclaration, ...symbol.declarations] : []) {
                const declaration = this.#resolved(handle);
                if (declaration) {
                    found.set(keyOf(declaration), declaration);
                }
            }
            return [...found.values()];
        } catch {
            // A name that the checker has no symbol for
            return [];
        }
    }

    #propertyDeclarations(type: Type, name: string): Node[] {
        try {
            const types = isUnionType(type) ? type.getTypes() : [type];
            return types.flatMap(one => one.getProperty(name)?.declarations ?? [])
                .flatMap(handle => this.#resolved(handle) ?? []);
        } catch {
            // A type that has no properties
            return [];
        }
    }

    #special(declaration: Node): Special | undefined {
        if (fileOf(declaration) !== SIGNALS) {
            return undefined;
        }
        const holder = declaration.parent;
        let name: string | undefined;
        if ((isFunctionDeclaration(declaration) || isMethodDeclaration(declaration)) && declaration.name && isIdentifier(declaration.name)) {
            name = declaration.name.text;
        } else if (isVariableDeclaration(holder) && isIdentifier(holder.name)) {
            name = holder.name.text;
        }
        return SPECIAL.find(special => special === name);
    }

    #heldBy(expression: Node, depth = 0): Held {
        const node = unwrap(expression);
        const held: Held = {functions: [], slots: []};
        if (depth > HELD_THROUGH) {
            return held;
        }
        const add = (more: Held): void => {
            held.functions.push(...more.functions);
            held.slots.push(...more.slots);
        };
        if (isMade(node)) {
            held.functions.push(node);
        } else if (isConditionalExpression(node)) {
            add(this.#heldBy(node.whenTrue, depth + 1));
            add(this.#heldBy(node.whenFalse, depth + 1));
        } else if (isBinaryExpression(node) && [SyntaxKind.QuestionQuestionToken, SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) {
            add(this.#heldBy(node.left, depth + 1));
            add(this.#heldBy(node.right, depth + 1));
        } else if (isElementAccessExpression(node)) {
            held.slots.push(...this.#declarationsOf(unwrap(node.expression)).filter(declaration => this.#inProject(declaration))
                .map(declaration => ({elementsOf: `elements of ${keyOf(declaration)}`})));
        } else if (isIdentifier(node) || isPropertyAccessExpression(node)) {
            this.#declarationsOf(node).filter(declaration => this.#inProject(declaration))
                .forEach(declaration => add(this.#heldByDeclaration(declaration, depth)));
        }
        return held;
    }

    #heldByDeclaration(declaration: Node, depth: number): Held {
        if (isMade(declaration) && declaration.body) {
            return {functions: [declaration], slots: []};
        }
        if (isBindingElement(declaration)) {
            return {functions: [], slots: this.#propertyOfBinding(declaration)};
        }
        if (isShorthandPropertyAssignment(declaration)) {
            return this.#heldBy(declaration.name, depth + 1);
        }
        const initializer = (isVariableDeclaration(declaration) || isPropertyAssignment(declaration)) && declaration.initializer
            ? unwrap(declaration.initializer) : undefined;
        if (!initializer) {
            return {functions: [], slots: [declaration]};
        }
        if (isVariableDeclaration(declaration) && isCallExpression(initializer)) {
            // const t = lexicon(texts) holds the function that lexicon returns
            const factory = this.#calleeOf(initializer);
            const returned = factory && isMade(factory) && this.#inProject(factory) ? returnedBy(factory) : undefined;
            return returned ? {functions: [returned], slots: []} : {functions: [], slots: [declaration]};
        }
        const held = this.#heldBy(initializer, depth + 1);
        return {functions: held.functions, slots: [...held.slots, declaration]};
    }

    /** `const {cell} = column` holds what the property `cell` holds. */
    #propertyOfBinding(element: BindingElement): Node[] {
        const name = element.propertyName ?? element.name;
        if (!name || !isIdentifier(name)) {
            return [element];
        }
        try {
            const type = this.#checker.getNonNullableType(this.#checker.getTypeAtLocation(element.parent));
            const declarations = this.#propertyDeclarations(type, name.text);
            return declarations.length > 0 ? declarations : [element];
        } catch {
            // A pattern that the checker has no type for
            return [element];
        }
    }

    #put(slot: Slot, expression: Node): void {
        const value = unwrap(expression);
        if (mayHoldFunction(value)) {
            const id = slotKey(slot);
            this.#putInto.set(id, [...this.#putInto.get(id) ?? [], value]);
        }
    }

    /** Notes what is put into each slot, anywhere in the program, and what `building` is given. */
    #collect(node: Node): void {
        if (isCall(node)) {
            this.#collectCall(node);
        } else if (isObjectLiteralExpression(node)) {
            this.#collectObject(node);
        } else if (isBinaryExpression(node) && isAssignment(node) && isPropertyAccessExpression(unwrap(node.left))) {
            this.#declarationsOf(unwrap(node.left)).filter(declaration => this.#inProject(declaration))
                .forEach(declaration => this.#put(declaration, node.right));
        } else if (isPropertyDeclaration(node) && node.initializer) {
            this.#put(node, node.initializer);
        }
        node.forEachChild(child => this.#collect(child));
    }

    #collectCall(call: Call): void {
        const given = call.arguments ?? [];
        if (given.length === 0) {
            return;
        }
        const declaration = this.#calleeOf(call);
        if (!declaration) {
            return;
        }
        const first = given[0];
        if (first && this.#special(declaration) === "building") {
            this.#seeds.push(first);
        }
        const signature = isClass(declaration) ? constructorOf(declaration) : declaration;
        if (!signature || !isFunctionLike(signature) || !this.#inProject(signature)) {
            return;
        }
        given.forEach((argument, index) => {
            const parameter = parameterAt(signature, index);
            if (parameter) {
                this.#put(parameter, argument);
                this.#collectImport(argument);
            }
        });
    }

    /**
     * `() => import("./page.ts")` where a module with a default is asked for: the default of the module is put where
     * the type that is asked for declares `default`.
     */
    #collectImport(argument: Node): void {
        const [loader] = this.#heldBy(argument).functions;
        const body = loader?.body && unwrap(loader.body);
        try {
            const made = body ? this.#defaultOfImport(body) : [];
            const asked = made.length > 0
                ? this.#checker.getContextualType(argument as Parameters<Checker["getContextualType"]>[0]) : undefined;
            const [signature] = asked ? this.#checker.getNonNullableType(asked).getCallSignatures() : [];
            const module = signature && this.#checker.getAwaitedType(signature.getReturnType());
            for (const slot of module ? this.#propertyDeclarations(module, "default") : []) {
                made.forEach(value => this.#put(slot, value));
            }
        } catch {
            // A module that the checker does not know
        }
    }

    /**
     * The default of the module of `import("./page.ts")`, or what is given as the default of one:
     * `import("./pages.ts").then(pages => ({default: pages.first}))`.
     */
    #defaultOfImport(body: Node): Node[] {
        if (!isCallExpression(body)) {
            return [];
        }
        const [given] = body.arguments;
        if (body.expression.kind === SyntaxKind.ImportKeyword) {
            const exported = given && isStringLiteral(given)
                ? this.#checker.getSymbolAtLocation(given)?.getExports().get("default" as never) : undefined;
            const made = exported && exported.flags & SymbolFlags.Alias ? this.#checker.getAliasedSymbol(exported) : exported;
            // `export default () => …` is declared by the export itself, which holds the function
            return (made?.declarations ?? []).flatMap(handle => this.#resolved(handle) ?? [])
                .map(declaration => isExportAssignment(declaration) ? declaration.expression
                    : isVariableDeclaration(declaration) && declaration.initializer ? declaration.initializer : declaration);
        }
        const callee = unwrap(body.expression);
        const named = given && unwrap(given);
        const module = named && isLiteral(named) ? unwrap(named.body) : undefined;
        if (!isPropertyAccessExpression(callee) || callee.name.text !== "then" || !module || !isObjectLiteralExpression(module)) {
            return [];
        }
        return module.properties.flatMap(property => {
            const value = namedValue(property);
            return value?.name === "default" ? value.value : [];
        });
    }

    #collectObject(literal: ObjectLiteralExpression): void {
        let type: Type | undefined;
        try {
            type = this.#checker.getContextualType(literal);
            type = type && this.#checker.getNonNullableType(type);
        } catch {
            type = undefined;
        }
        for (const property of literal.properties) {
            const named = namedValue(property);
            const isOnItsOwn = !!named && (!type || this.#collectProperty(literal, type, named.name, named.value));
            if (named && isOnItsOwn && mayHoldFunction(unwrap(named.value))) {
                this.#undeclared.set(named.name, [...this.#undeclared.get(named.name) ?? [], {literal, value: named.value}]);
            }
        }
    }

    /**
     * Puts the property where the type that is asked for declares it. Whether that is the object itself, as where the
     * type is inferred from the object: then nothing says where it is put.
     */
    #collectProperty(literal: ObjectLiteralExpression, type: Type, name: string, value: Node): boolean {
        const declared = this.#propertyDeclarations(type, name);
        const declarations = declared.filter(declaration => this.#inProject(declaration));
        declarations.forEach(declaration => this.#put(declaration, value));
        if (isObjectLiteralExpression(unwrap(value))) {
            this.#recordsIn.set(keyOf(unwrap(value)), declarations);
        }
        if (declarations.length === 0) {
            (this.#recordsIn.get(keyOf(literal)) ?? [])
                .forEach(record => this.#put({elementsOf: `elements of ${keyOf(record)}`}, value));
        }
        return declared.length > 0 && declared.every(declaration => isInside(declaration, literal));
    }

    /**
     * What is put into a slot. An object that is asked for no type, as one that a function of `map` or `once` returns
     * or one in an array that is spread into another, holds it where the object can be given as what has the slot.
     */
    #valuesIn(slot: Slot): Node[] {
        const put = this.#putInto.get(slotKey(slot)) ?? [];
        if ("elementsOf" in slot || !isPropertySignatureDeclaration(slot) || !isIdentifier(slot.name)) {
            return put;
        }
        const undeclared = this.#undeclared.get(slot.name.text) ?? [];
        try {
            const asked = undeclared.length > 0 ? this.#checker.getTypeAtLocation(slot.parent) : undefined;
            return [...put, ...undeclared.filter(({literal}) => !!asked
                && this.#checker.isTypeAssignableTo(this.#checker.getTypeAtLocation(literal), asked)).map(({value}) => value)];
        } catch {
            // A declaration that the checker has no type for
            return put;
        }
    }

    #isEntityField(declaration: Node): boolean {
        const holder = declaration.parent;
        if (declaration.kind !== SyntaxKind.PropertySignature || !isInterfaceDeclaration(holder)) {
            return false;
        }
        const id = keyOf(holder);
        let isEntity = this.#entities.get(id);
        if (isEntity === undefined) {
            isEntity = (holder.heritageClauses ?? []).some(clause => clause.types.some(extended => {
                const name = isExpressionWithTypeArguments(extended) ? extended.expression : extended.typeName;
                return isIdentifier(name) && (name.text === "Entity" || name.text === "ReadOnlyEntity")
                    && this.#declarationsOf(name).some(entity => fileOf(entity) === MODEL);
            }));
            this.#entities.set(id, isEntity);
        }
        return isEntity;
    }

    #walk(node: Node | undefined, flow: Flow): void {
        if (!node || flow.stopped) {
            return;
        }
        if (isLiteral(node)) {
            if (!isHandler(node)) {
                flow.defers(node);
            }
        } else if (isMade(node) || isClass(node) || isTypeNode(node)) {
            // Its code runs when it is called, and a type does not run
        } else if (isAwaitExpression(node)) {
            this.#walk(node.expression, flow);
            flow.stopped = true;
        } else if (isCall(node)) {
            this.#call(node, flow);
        } else if (isPropertyAccessExpression(node)) {
            this.#walk(node.expression, flow);
            this.#access(node, flow);
        } else if (isBinaryExpression(node) && isAssignment(node) && isPropertyAccessExpression(unwrap(node.left))) {
            // Setting a property is no read of it
            this.#walk((unwrap(node.left) as PropertyAccessExpression).expression, flow);
            this.#walk(node.right, flow);
        } else {
            node.forEachChild(child => this.#walk(child, flow));
        }
    }

    #access(node: PropertyAccessExpression, flow: Flow): void {
        if (flow.stopped) {
            // What it is a property of was awaited
            return;
        }
        for (const declaration of this.#declarationsOf(node)) {
            if (isGetAccessorDeclaration(declaration) && declaration.body && this.#inProject(declaration)) {
                flow.calls(declaration, node);
            } else if (this.#isEntityField(declaration)) {
                flow.reads(node);
            }
        }
    }

    #call(node: Call, flow: Flow): void {
        const callee = unwrap(node.expression);
        if (isPropertyAccessExpression(callee)) {
            this.#walk(callee.expression, flow);
        } else if (!isIdentifier(callee)) {
            this.#walk(callee, flow);
        }
        if (flow.stopped) {
            return;
        }
        const declaration = this.#calleeOf(node);
        const special = declaration && this.#special(declaration);
        if (special === "once") {
            return;
        }
        if (special === "track") {
            flow.reads(node);
            return;
        }
        if (special === "effect") {
            flow.startsEffect(node);
        }
        const ours = !!declaration && this.#inProject(declaration);
        const target = ours && (isClass(declaration) || (isMade(declaration) && declaration.body)) ? declaration : undefined;
        const handing = this.#handingOf(node, callee, special, target, ours);
        (node.arguments ?? []).forEach((argument, index) => this.#hand(unwrap(argument), handing(index), node, flow));
        if (flow.stopped) {
            // It is called with what was awaited
            return;
        }
        if (target) {
            flow.calls(target, node);
        } else if (!declaration || ours) {
            // What is called is known by its type only: a function that is kept somewhere
            const held = this.#heldBy(callee);
            held.functions.forEach(made => flow.calls(made, node));
            held.slots.forEach(slot => flow.callsSlot(slot, node));
        }
    }

    /** What the function that is called does with each of its arguments. */
    #handingOf(node: Call, callee: Node, special: Special | undefined, target: Made | Class | undefined,
               ours: boolean): (index: number) => Handing {
        if (special === "runTracked") {
            // With a subscriber, what is run is followed and no part of the build
            const [subscriber] = node.arguments ?? [];
            return index => index === 1 && isUndefined(subscriber && unwrap(subscriber)) ? "at once" : "kept";
        }
        if (special === "buildingLater") {
            return () => "later";
        }
        const signature = signatureOf(target);
        if (signature) {
            const later = this.#builtLater(signature);
            const atOnce = this.#calledAtOnce(signature);
            return index => {
                const parameter = parameterAt(signature, index);
                const at = parameter ? parameterIndex(signature, parameter) : -1;
                if (later.has(at)) {
                    return "later";
                }
                return atOnce.has(at) ? "at once" : "kept";
            };
        }
        const callsAtOnce = !ours && isPropertyAccessExpression(callee) && CALLS_AT_ONCE.has(callee.name.text);
        return () => callsAtOnce ? "at once" : "kept";
    }

    #hand(value: Node, handing: Handing, site: Node, flow: Flow): void {
        if (handing === "later") {
            flow.buildsLater(this.#heldBy(value), site);
        } else if (handing === "at once") {
            const held = this.#heldBy(value);
            held.functions.forEach(made => made === value && isLiteral(made) ? flow.inline(made) : flow.calls(made, site));
            held.slots.forEach(slot => flow.callsSlot(slot, site));
        } else if (isLiteral(value)) {
            flow.defers(value);
        }
        if (!isLiteral(value)) {
            this.#walk(value, flow);
        }
    }

    #walkFunction(made: Made, flow: Flow): void {
        const own = {...flow, stopped: false};
        made.parameters.forEach(parameter => this.#walk(parameter.initializer, own));
        this.#walk(made.body, own);
    }

    #walkMade(made: Made | Class, flow: Flow): void {
        if (!isClass(made)) {
            this.#walkFunction(made, flow);
            return;
        }
        for (const member of made.members) {
            const isStatic = (member.getModifiers() ?? []).some(modifier => modifier.kind === SyntaxKind.StaticKeyword);
            if (isPropertyDeclaration(member) && !isStatic) {
                this.#walk(member.initializer, {...flow, stopped: false});
            } else if (isConstructorDeclaration(member) && member.body) {
                this.#walkFunction(member, flow);
            }
        }
    }

    /** Which of its parameters a function calls itself, before it returns. */
    #calledAtOnce(made: Made): Set<number> {
        const id = keyOf(made);
        let indexes = this.#atOnce.get(id);
        if (!indexes) {
            indexes = new Set();
            this.#atOnce.set(id, indexes);
            this.#walkFunction(made, this.#noting(made, indexes));
        }
        return indexes;
    }

    /** A walk that only notes which parameters of `made` are called. */
    #noting(made: Made, indexes: Set<number>): Flow {
        const flow: Flow = {
            ...walkingNothing(),
            inline: literal => this.#walkFunction(literal, flow),
            callsSlot: slot => {
                const index = parameterIndex(made, slot);
                if (index >= 0) {
                    indexes.add(index);
                }
            },
        };
        return flow;
    }

    /** Which of its parameters a function builds with later, as `each(items, render)` does with `render`. */
    #builtLater(made: Made): Set<number> {
        const id = keyOf(made);
        let indexes = this.#later.get(id);
        if (!indexes) {
            indexes = new Set();
            this.#later.set(id, indexes);
            if (made.parameters.length > 0 && made.body) {
                this.#scanForLater(made.body, made, indexes);
            }
        }
        return indexes;
    }

    #scanForLater(node: Node, made: Made, indexes: Set<number>): void {
        if (isCall(node)) {
            const declaration = this.#calleeOf(node);
            const special = declaration && this.#special(declaration);
            const target = declaration && (isMade(declaration) || isClass(declaration)) && this.#inProject(declaration)
                ? signatureOf(declaration) : undefined;
            (node.arguments ?? []).forEach((argument, index) => {
                const parameter = target && target !== made ? parameterAt(target, index) : undefined;
                const isLater = special === "buildingLater"
                    || (!!target && !!parameter && this.#builtLater(target).has(parameterIndex(target, parameter)));
                if (isLater) {
                    this.#noteLater(unwrap(argument), made, indexes);
                }
            });
        }
        node.forEachChild(child => this.#scanForLater(child, made, indexes));
    }

    /** What is built with later is a parameter of `made`, or a function that calls one. */
    #noteLater(value: Node, made: Made, indexes: Set<number>): void {
        if (isLiteral(value)) {
            this.#walkFunction(value, this.#noting(made, indexes));
        } else if (isIdentifier(value)) {
            this.#heldBy(value).slots.map(slot => parameterIndex(made, slot)).filter(index => index >= 0)
                .forEach(index => indexes.add(index));
        }
    }

    /** Whether a function of JuiS reads a value itself, as the getter of a signal does. */
    #readsInJuis(made: Made | Class): boolean {
        if (!inJuis(made) || isClass(made)) {
            return false;
        }
        const id = keyOf(made);
        let reads = this.#juisReads.get(id);
        if (reads === undefined) {
            this.#juisReads.set(id, false);
            let found = false;
            const flow: Flow = {
                ...walkingNothing(),
                reads: () => found = true,
                calls: target => found ||= this.#readsInJuis(target),
                inline: literal => this.#walkFunction(literal, flow),
            };
            this.#walkFunction(made, flow);
            reads = found;
            this.#juisReads.set(id, reads);
        }
        return reads;
    }

    #build(made: Made | Class, chain: Link[], from: string): void {
        const id = `build ${keyOf(made)}`;
        if (!this.#isFirstWalk(id, from)) {
            return;
        }
        const flow: Flow = {
            stopped: false,
            reads: site => this.#report("read", site, chain, id),
            startsEffect: site => this.#report("effect", site, chain, id),
            calls: (target, site) => {
                if (this.#readsInJuis(target)) {
                    this.#report("read", site, chain, id);
                }
                this.#build(target, [...chain, site], id);
            },
            inline: literal => this.#walkFunction(literal, flow),
            callsSlot: (slot, site) => {
                if (!isOwnParameter(slot, site)) {
                    this.#callSlot(slot, [...chain, site], id);
                }
            },
            defers: literal => this.#part(literal, chain, id),
            buildsLater: (held, site) => this.#buildLater(held, site, chain, id),
        };
        this.#walkMade(made, flow);
    }

    #buildLater(held: Held, site: Node, chain: Link[], from: string): void {
        held.functions.forEach(later => this.#build(later, [...chain, site], from));
        held.slots.filter(slot => !isOwnParameter(slot, site))
            .forEach(slot => this.#callSlot(slot, [...chain, site], from));
    }

    /**
     * Walks what belongs to a build without being one: a function child, an effect. What it reads is followed, and
     * what it builds later is a build.
     */
    #part(made: Made | Class, chain: Link[], from: string): void {
        const id = `part ${keyOf(made)}`;
        if (!this.#isFirstWalk(id, from)) {
            return;
        }
        const flow: Flow = {
            stopped: false,
            reads: ignore,
            startsEffect: ignore,
            calls: target => this.#part(target, chain, id),
            inline: literal => this.#walkFunction(literal, flow),
            callsSlot: (slot, site) => {
                if (!isOwnParameter(slot, site)) {
                    this.#partSlot(slot, chain, id);
                }
            },
            defers: literal => this.#part(literal, chain, id),
            buildsLater: (held, site) => this.#buildLater(held, site, chain, id),
        };
        this.#walkMade(made, flow);
    }

    /** Everything that is put into a slot is built when the slot is called in a build. */
    #callSlot(slot: Slot, chain: Link[], from: string): void {
        const id = `slot ${slotKey(slot)}`;
        if (!this.#isFirstWalk(id, from)) {
            return;
        }
        for (const value of this.#valuesIn(slot)) {
            const held = this.#heldBy(value);
            held.functions.forEach(made => this.#build(made, [...chain, `as ${this.#where(made)}`], id));
            held.slots.forEach(more => this.#callSlot(more, chain, id));
        }
    }

    #partSlot(slot: Slot, chain: Link[], from: string): void {
        const id = `slot of a part ${slotKey(slot)}`;
        if (!this.#isFirstWalk(id, from)) {
            return;
        }
        for (const value of this.#valuesIn(slot)) {
            const held = this.#heldBy(value);
            held.functions.forEach(made => this.#part(made, chain, id));
            held.slots.forEach(more => this.#partSlot(more, chain, id));
        }
    }

    #report(kind: Finding["kind"], site: Node, chain: Link[], foundIn: string): void {
        if (inJuis(site)) {
            return;
        }
        const at = this.#where(site);
        const what = site.getText().replace(/\s+/g, " ");
        const known = this.#findings.get(at + what);
        if (known) {
            known.foundIn.add(foundIn);
        } else {
            const links = chain.map(link => typeof link === "string" ? link : this.#where(link));
            this.#findings.set(at + what, {finding: {kind, at, what, chain: links, builds: []}, foundIn: new Set([foundIn])});
        }
    }
}

/** What breaks the read rule in the program of a `tsconfig.json`, each with the way from a build to it. */
export function unfollowedReads(configFile: string): Finding[] {
    const config = path.resolve(configFile);
    const root = path.dirname(config);
    // The program of the application, but with JuiS as its source where the package is installed as built files:
    // what JuiS does with a function that it is given is read from there
    const folder = mkdtempSync(path.join(tmpdir(), "juis-reads-"));
    const withSource = path.join(folder, "tsconfig.json");
    const api = new API({cwd: root});
    try {
        // Its files by name: a config that does not say which they are means those beside it, and this one is elsewhere
        const {fileNames} = api.parseConfigFile(config);
        writeFileSync(withSource, JSON.stringify({
            extends: config, files: fileNames, include: [], compilerOptions: {customConditions: [SOURCE_CONDITION]},
        }));
        const [project] = api.createSnapshot({openProjects: [withSource]}).getProjects();
        if (!project) {
            throw new Error(`${config} is no project`);
        }
        if (!project.program.getSourceFile(SIGNALS)) {
            throw new Error(`The program of ${config} has no source of JuiS at ${JUIS}, so nothing can be said about `
                + "it. It is there when the program imports JuiS from the package that this check belongs to.");
        }
        return new ReadCheck(project, root).run();
    } finally {
        api.close();
        rmSync(folder, {recursive: true});
    }
}

// Also when it is run as the command of the package, which is a link to this file
if (process.argv[1] && import.meta.filename === realpathSync(process.argv[1])) {
    const findings = unfollowedReads(process.argv[2] ?? "tsconfig.json");
    for (const {at, what, chain, builds} of findings) {
        const others = builds.filter(build => build !== chain[0]);
        console.log(`${at}  ${what.slice(0, 80)}\n    built from ${chain.join("\n            > ")}`
            + (others.length > 0 ? `\n    and from ${others.join(", ")}` : ""));
    }
    const reads = findings.filter(({kind}) => kind === "read").length;
    if (reads > 0) {
        console.log(`\n${reads} values are read while a view is built, or in what its onShow(...) starts, where nothing runs `
            + "again when they change. Read each where it is shown, in a function child, an effect or a computed value, or say "
            + "that the value as it is now is meant: once(() => entity.name).");
    }
    if (findings.length > reads) {
        console.log(`\n${findings.length - reads} effects are made with effect(...) while a view is built, or in what its `
            + "onShow(...) starts, and do not end with the view. Make each with component.effect(...): what it returns runs "
            + "when the view is left too.");
    }
    if (findings.length > 0) {
        process.exitCode = 1;
    }
}
