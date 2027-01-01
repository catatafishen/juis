import type {EntityId, Json, JsonObject, ListChanges, Row} from "../src/data.ts";

const idOf = (one: Json): EntityId => (typeof one === "object" ? (one as Row).id : one) as EntityId;

/**
 * What a server does with a list that JuiS has changed: of rows, and of ids where the list refers to them. `make` gives
 * the row of a new one. Nothing of it is taken from JuiS, so that the two can be found to differ.
 */
export function changedList(list: readonly Json[], changes: Json, make: (values: JsonObject) => Row): Json[] {
    const {added, changed, removed, order} = changes as ListChanges;
    const made = added.map(one => typeof one === "object" ? make(one) : one);
    const values = [...list, ...made.filter(one => !list.some(known => idOf(known) === idOf(one)))]
        .filter(one => !removed.includes(idOf(one)))
        .map(one => typeof one === "object" ? {...one, ...changed.find(({id}) => id === idOf(one))} : one);
    if (!order) {
        return values;
    }
    const ids = order.map(one => typeof one === "object" ? idOf(made[one.added]!) : one);
    const sorted = ids.flatMap(id => values.filter(one => idOf(one) === id));
    // Somebody else's goes after the one that it came after
    values.forEach((one, index) => {
        if (!ids.includes(idOf(one))) {
            sorted.splice(index === 0 ? 0 : sorted.indexOf(values[index - 1]!) + 1, 0, one);
        }
    });
    return sorted;
}
