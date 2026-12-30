import assert from "node:assert/strict";
import {readdirSync, readFileSync} from "node:fs";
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

    // Every finding says a way to it from a build, and names that build among those that reach it
    assert.deepEqual(findings.filter(({chain, builds}) => !builds.includes(chain[0]!)), []);
    const views = readFileSync(path.join(fixture, "views.ts"), "utf8").split("\n");
    const greeting = `views.ts:${views.findIndex(line => line.startsWith("const greeting")) + 1}`;
    const twice = views.flatMap((line, index) => line.includes("titled(greeting())") ? `views.ts:${index + 1}` : []);
    assert.deepEqual(findings.filter(({at}) => at === greeting).map(({builds}) => builds), [twice]);
});
