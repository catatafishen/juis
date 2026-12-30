import {test} from "node:test";
import assert from "node:assert/strict";
import {Action} from "../src/core/action.ts";

test("an action is busy while it runs and is not started again meanwhile", async () => {
    let finish!: () => void;
    let starts = 0;
    const send = new Action((order: string) => {
        starts++;
        return new Promise<void>(resolve => finish = resolve).then(() => order);
    });
    const first = send.run("a");
    assert.equal(send.busy.value, true);
    await send.run("b");
    assert.equal(starts, 1);
    finish();
    await first;
    assert.equal(send.busy.value, false);
});

test("an action says what went wrong, and forgets it when it is started again", async () => {
    const told: unknown[] = [];
    let fails = true;
    const send = new Action(() => fails ? Promise.reject(new Error("No network")) : undefined, error => told.push(error));
    await send.run();
    assert.equal(send.problem.value, "No network");
    assert.equal(send.busy.value, false);
    assert.equal(told.length, 1);
    fails = false;
    await send.run();
    assert.equal(send.problem.value, "");
});
