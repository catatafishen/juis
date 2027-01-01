/** What was done to a list to make it `now`, whatever is done to the items themselves. */
export interface Done<T> {
    readonly added: readonly T[];
    readonly removed: readonly T[];
    /** Whether an item was moved, or added in another place than last. */
    readonly isArranged: boolean;
}

export function doneTo<T>(before: readonly T[], now: readonly T[]): Done<T> {
    const [was, is] = [new Set(before), new Set(now)];
    const added = now.filter(item => !was.has(item));
    const plain = [...before.filter(item => is.has(item)), ...added];
    return {
        added,
        removed: before.filter(item => !is.has(item)),
        isArranged: plain.length !== now.length || plain.some((item, index) => item !== now[index]),
    };
}

/**
 * Does to `saved`, which the server has by now, what was done to `before` to make it `now`. What others added stays, and
 * so does the order that they gave it unless it was arranged here.
 */
export function doneAgain<T>(before: readonly T[], now: readonly T[], saved: readonly T[]): T[] {
    const {added, removed, isArranged} = doneTo(before, now);
    const gone = new Set(removed);
    const all = [...new Set([...saved.filter(item => !gone.has(item)), ...added])];
    return isArranged ? arranged(all, now) : all;
}

/** The items as `order` has them. One that is not in it stays after the one in it that it came after. */
function arranged<T>(items: readonly T[], order: readonly T[]): T[] {
    const isThere = new Set(items);
    const places = new Map<T, T[]>(order.filter(item => isThere.has(item)).map(item => [item, [item]]));
    const first: T[] = [];
    let place = first;
    items.forEach(item => {
        const own = places.get(item);
        if (own) {
            place = own;
        } else {
            place.push(item);
        }
    });
    return [first, ...places.values()].flat();
}
