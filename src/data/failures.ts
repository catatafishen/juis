let reportLoadFailure = (error: unknown, what: string): void => console.error(`Could not load ${what}`, error);
const failuresReported = new WeakSet<object>();

/**
 * Sets what is done when a load that nobody waits for fails: of an entity that was read with `loaded`, or of the
 * list of a `Query`. `what` names it, as `"Contact 12"`. An application sets it once, to tell the user and to report
 * the failure. Unless it does, the failure is written to the console.
 */
export function onLoadFailure(report: (error: unknown, what: string) => void): void {
    reportLoadFailure = report;
}

/** Reports a load that failed with nobody waiting for it. A request that several asked for is reported once. */
export function loadFailed(error: unknown, what: string): void {
    if (typeof error === "object" && error !== null) {
        if (failuresReported.has(error)) {
            return;
        }
        failuresReported.add(error);
    }
    reportLoadFailure(error, what);
}
