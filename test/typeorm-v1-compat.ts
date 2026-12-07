// Jest's CJS transform cannot execute import.meta. These optional TypeORM 0.3
// exports are undefined in the installed TypeORM 1.x, as at runtime.
export const Connection = undefined;
export const AbstractRepository = undefined;
