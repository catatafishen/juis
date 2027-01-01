import assert from "node:assert/strict";
import {cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import path from "node:path";
import {test} from "node:test";
import {unfollowedReads} from "../tools/checkReads.ts";

const fixture = path.join(import.meta.dirname, "reads");

test("the reads that nothing follows are found where they stand, and the followed ones are left alone", () => {
    const marked = readdirSync(fixture).filter(name => name.endsWith(".ts")).flatMap(name =>
        readFileSync(path.join(fixture, name), "utf8").split("\n")
            .flatMap((line, index) => line.endsWith("// unfollowed") ? `${name}:${index + 1}` : []));
    const findings = unfollowedReads(path.join(fixture, "tsconfig.json"));
    const found = findings.map(finding => path.basename(finding.at));
    assert.deepEqual([...new Set(found)].sort(), marked.sort());

    assert.deepEqual([...new Set(findings.filter(({what}) => what.startsWith("effect(")).map(({kind}) => kind))], ["effect"]);
    assert.ok(findings.filter(({what}) => !what.startsWith("effect(")).every(({kind}) => kind === "read"));

    // Every finding says a way to it from a build, and names that build among those that reach it
    assert.deepEqual(findings.filter(({chain, builds}) => !builds.includes(chain[0]!)), []);
    const views = readFileSync(path.join(fixture, "views.ts"), "utf8").split("\n");
    const greeting = `views.ts:${views.findIndex(line => line.startsWith("const greeting")) + 1}`;
    const twice = views.flatMap((line, index) => line.includes("titled(greeting())") ? `views.ts:${index + 1}` : []).sort();
    assert.deepEqual(findings.filter(({at}) => at === greeting).map(({builds}) => builds), [twice]);
});

test("a project that does not say which its files are has those beside its tsconfig.json", () => {
    const bare = mkdtempSync(path.join(import.meta.dirname, "reads-bare-"));
    try {
        for (const name of readdirSync(fixture).filter(file => file.endsWith(".ts"))) {
            cpSync(path.join(fixture, name), path.join(bare, name));
        }
        const {compilerOptions, extends: base} = JSON.parse(readFileSync(path.join(fixture, "tsconfig.json"), "utf8")) as Record<string, unknown>;
        const options = base ? (JSON.parse(readFileSync(path.join(fixture, base as string), "utf8")) as Record<string, object>).compilerOptions : {};
        writeFileSync(path.join(bare, "tsconfig.json"), JSON.stringify({compilerOptions: {...options, ...compilerOptions as object}}));
        assert.equal(unfollowedReads(path.join(bare, "tsconfig.json")).length, unfollowedReads(path.join(fixture, "tsconfig.json")).length);
    } finally {
        rmSync(bare, {recursive: true});
    }
});
