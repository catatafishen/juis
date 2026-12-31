import type {Comparison, Condition, ConditionValue, FieldInfo} from "./adapter.ts";
import {type EntityId, Field, type Ref} from "./model.ts";

/** Which rows of a list are asked for. It is made with the functions below, as `eq(Bill.fields.paid, false)`. */
export class Filter {
    static readonly all = new Filter(undefined);
    static readonly none = new Filter(undefined, true);
    /** What the rows have to fit, as an adapter is given it. Undefined for all of them, and for none. */
    readonly condition: Condition | undefined;
    /** Whether no row can fit. The server is then not asked. */
    readonly isNone: boolean;

    constructor(condition: Condition | undefined, isNone = false) {
        this.condition = condition;
        this.isNone = isNone;
    }
}

function combined(kind: "every" | "some", filters: readonly Filter[]): Filter {
    const conditions = filters.flatMap(({condition}) => condition?.kind === kind ? condition.of : condition ?? []);
    return new Filter(conditions.length > 1 ? {kind, of: conditions} : conditions[0]);
}

/** Of a reference, the id is what is compared. */
const compared = (field: Field): FieldInfo =>
    field.isRelation ? {...infoOf(field), name: `${field.name}.id`, kind: field.target.id.kind} : infoOf(field);
export function infoOf(field: Field): FieldInfo {
    const many = manyIn(field);
    return {name: field.name, kind: field.kind, ...many.length > 0 && {manyAt: many}};
}

/** The parts of the path of a field that end at what there are many of. */
function manyIn(field: Field): string[] {
    const many: string[] = [];
    const names = field.name.split(".");
    let model = field.model;
    for (const [index, name] of names.entries()) {
        const step = model.fieldList.find(one => one.name === name);
        if (!step?.isRelation) {
            break;
        }
        if (step.many) {
            many.push(names.slice(0, index + 1).join("."));
        }
        if (index < names.length - 1) {
            model = step.target;
        }
    }
    return many;
}

function valueOf(value: unknown, field: Field): ConditionValue {
    if (value instanceof Date) {
        return (field.kind === "date" ? field.toJson(value) : value.toISOString()) as string;
    }
    if (typeof value === "object" && value !== null && "id" in value) {
        return value.id as EntityId;
    }
    return (value ?? null) as ConditionValue;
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
const comparison = (operator: Comparison) =>
    <Owner, Value>(field: Field<Owner, Value>, value: NonNullable<Operand<Value>> | Field<Owner, Value>): Filter =>
        new Filter(value instanceof Field
            ? {kind: "compareFields", field: compared(field), operator, other: compared(value)}
            : {kind: "compare", field: compared(field), operator, value: valueOf(value, field)});

export const eq = comparison("=");
/** The rows that have another value. One that has none is not among them: that is `some(ne(…), isNull(…))`. */
export const ne = comparison("!=");
export const gt = comparison(">");
export const ge = comparison(">=");
export const lt = comparison("<");
export const le = comparison("<=");
/** The rows that have the text in the field, in capitals or not. */
export const like = <Owner, Value>(field: Field<Owner, Value>, value: string | number): Filter =>
    new Filter({kind: "contains", field: infoOf(field), value});
export const isNull = <Owner, Value>(field: Field<Owner, Value>): Filter =>
    new Filter({kind: "compare", field: infoOf(field), operator: "=", value: null});
export const notNull = <Owner, Value>(field: Field<Owner, Value>): Filter =>
    new Filter({kind: "compare", field: infoOf(field), operator: "!=", value: null});
/** The rows whose date is in a month of any year, where January is 1. */
export const inMonth = <Owner>(field: Field<Owner, Date | null | undefined>, month: number): Filter =>
    new Filter({kind: "month", field: infoOf(field), value: month});
/** The rows whose date is on a day of any month, where the first day is 1. */
export const onDay = <Owner>(field: Field<Owner, Date | null | undefined>, day: number): Filter =>
    new Filter({kind: "day", field: infoOf(field), value: day});
/** The rows whose value is one of these. Without any values that is no row. */
export const isIn = <Owner, Value>(field: Field<Owner, Value>, values: readonly (Operand<Value> | EntityId)[]): Filter =>
    values.length > 0 ? new Filter({kind: "in", field: compared(field), values: values.map(value => valueOf(value, field))}) : Filter.none;
/** The rows with one of the ids. */
export const idIn = (ids: readonly EntityId[]): Filter =>
    ids.length > 0 ? new Filter({kind: "in", field: {name: "id", kind: typeof ids[0] as "number" | "string"}, values: ids}) : Filter.none;
/** As {@link isIn}, but no values at all leave every row. */
export const isInOrAny = <Owner, Value>(field: Field<Owner, Value>, values: readonly (Operand<Value> | EntityId)[]): Filter =>
    values.length > 0 ? isIn(field, values) : Filter.all;
/** The rows that every one of the filters leaves. */
export const every = (...filters: Filter[]): Filter =>
    filters.some(filter => filter.isNone) ? Filter.none : combined("every", filters);
/** The rows that at least one of the filters leaves. */
export const some = (...filters: Filter[]): Filter => {
    const possible = filters.filter(filter => !filter.isNone);
    return possible.length === 0 ? Filter.none : possible.some(filter => !filter.condition) ? Filter.all : combined("some", possible);
};
