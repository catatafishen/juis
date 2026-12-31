import type {Json} from "./api.ts";
import {type EntityId, Field, type Ref} from "./model.ts";

type Condition = { f1: string; o: string; v: Json } | { f1: string; o: string; f2: string }
    | { l: FilterJson; o: "and" | "or"; r: FilterJson };
type FilterJson = boolean | Condition;

/** A condition on the rows of a list, in the form the server reads from the `Where` header. */
export class Filter {
    static readonly all = new Filter(true);
    static readonly none = new Filter(false);
    readonly json: FilterJson;

    constructor(json: FilterJson) {
        this.json = json;
    }

    toString(): string {
        return JSON.stringify(this.json);
    }
}

function both(one: Filter, other: Filter): Filter {
    if (one.json === false || other.json === true) {
        return one;
    }
    if (one.json === true || other.json === false) {
        return other;
    }
    return new Filter({l: one.json, o: "and", r: other.json});
}

function either(one: Filter, other: Filter): Filter {
    if (one.json === true || other.json === false) {
        return one;
    }
    if (one.json === false || other.json === true) {
        return other;
    }
    return new Filter({l: one.json, o: "or", r: other.json});
}

function toJson(value: unknown, field: Field): Json {
    if (Array.isArray(value)) {
        return value.map(each => toJson(each, field));
    }
    if (value instanceof Date) {
        // The server reads a text to compare as a point in time. A day has none, and is compared as its midnight in
        // UTC: the day of the user's clock, which the moment of its midnight is not east or west of Greenwich
        return field.kind === "date" ? `${field.toJson(value) as string}T00:00:00.000Z` : value.toISOString();
    }
    if (typeof value === "object" && value !== null && "id" in value) {
        return value.id as EntityId;
    }
    return (value ?? null) as Json;
}

/** Of a field that has many values, one of them. */
type One<Value> = NonNullable<Value> extends readonly (infer Each)[] ? Each : Value;
/**
 * What a field is compared with: a value of its type, and for a reference any reference to such an entity as well.
 * A field that has many values is compared with one: `eq(Product.fields.groups, group)` is the products that have
 * the group among theirs.
 */
export type Operand<Value> = One<Value> | (NonNullable<One<Value>> extends Ref<infer Target> ? Ref<Target> : never);

/**
 * A comparison of a field with a value, or with another field of the same row:
 * `lt(Product.fields.stockQuantity, Product.fields.minimumQuantity)` is the products with less in stock than their
 * minimum. Whether a field has a value at all is asked with {@link isNull} and {@link notNull}.
 */
const condition = (operator: string) =>
    <Owner, Value>(field: Field<Owner, Value>, value: NonNullable<Operand<Value>> | Field<Owner, Value>): Filter => {
        const f1 = field.isRelation ? `${field.name}.id` : field.name;
        return new Filter(value instanceof Field ? {f1, o: operator, f2: value.name} : {f1, o: operator, v: toJson(value, field)});
    };

export const eq = condition("=");
export const ne = condition("!=");
export const gt = condition(">");
export const ge = condition(">=");
export const lt = condition("<");
export const le = condition("<=");
export const like = condition("~");
export const isNull = <Owner, Value>(field: Field<Owner, Value>): Filter => new Filter({
    f1: field.name,
    o: "=",
    v: null
});
export const notNull = <Owner, Value>(field: Field<Owner, Value>): Filter => new Filter({
    f1: field.name,
    o: "!=",
    v: null
});
/** The rows whose date is in a month of any year, where January is 1. */
export const inMonth = <Owner>(field: Field<Owner, Date | null | undefined>, month: number): Filter =>
    new Filter({f1: field.name, o: "month", v: month});
/** The rows whose date is on a day of any month, where the first day is 1. */
export const onDay = <Owner>(field: Field<Owner, Date | null | undefined>, day: number): Filter =>
    new Filter({f1: field.name, o: "day", v: day});
export const isIn = <Owner, Value>(field: Field<Owner, Value>, values: readonly (Operand<Value> | EntityId)[]): Filter =>
    new Filter({f1: field.isRelation ? `${field.name}.id` : field.name, o: "in", v: toJson(values, field)});
/** The rows with one of the ids. */
export const idIn = (ids: readonly EntityId[]): Filter => new Filter({f1: "id", o: "in", v: [...ids]});
/** As {@link isIn}, but no values at all leave every row. */
export const isInOrAny = <Owner, Value>(field: Field<Owner, Value>, values: readonly (Operand<Value> | EntityId)[]): Filter =>
    values.length > 0 ? isIn(field, values) : Filter.all;
/** The rows that every one of the filters leaves. */
export const every = (...filters: Filter[]): Filter => filters.reduce((all, filter) => both(all, filter), Filter.all);
/** The rows that at least one of the filters leaves. */
export const some = (...filters: Filter[]): Filter => filters.reduce((any, filter) => either(any, filter), Filter.none);
