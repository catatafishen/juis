/** Models and their entities, filters, lists that follow their options, and the adapter that reaches the server. */
export {connect, NotFoundError} from "./data/adapter.ts";
export type {
    Adapter, Comparison, Condition, ConditionValue, FieldInfo, ListAnswer, ListChanges, ListRequest, ModelField, ModelInfo, Row,
} from "./data/adapter.ts";
// Not by name: an application adds to these interfaces, which the compiler allows for what a module exports so
export * from "./data/extras.ts";
export type {Json, JsonObject} from "./data/json.ts";
export {
    any, contains, every, eq, Filter, ge, gt, idIn, inMonth, isIn, isNull, le, lt, ne, notNull, onDay, some,
} from "./data/filter.ts";
export type {Operand} from "./data/filter.ts";
export {
    asc, countDistinct, desc, EntityObject, Field, loadAndRead, Model, onUnknownField, pickInPaths, readOnly, ReadOnlyModel, readsUnsaved,
    setOnCreate, sum,
} from "./data/model.ts";
export {onLoadFailure} from "./data/failures.ts";
export type {Followed} from "./data/followed.ts";
export type {
    Aggregate, AnyEntity, BasedOn, ChangedEntity, Entity, EntityAction, EntityId, FieldKind, FieldName, FieldSpec,
    IdOf, LimitedSpec, ListOptions, Order, Page, PathValue, ReadOnlyEntity, Ref, SaveOptions, Saving, ValueOfKind,
} from "./data/model.ts";
export {Query} from "./data/query.ts";
export type {KeepingUp} from "./data/query.ts";
