declare module 'pg' {
  export interface PoolClient {
    query<Row = Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ): Promise<{ rows: Row[]; rowCount: number | null }>;
    release(): void;
  }
  export const Pool: new (options: unknown) => {
    query: PoolClient['query'];
    connect(): Promise<PoolClient>;
    end(): Promise<void>;
  };
  export const Client: new (options: unknown) => {
    connect(): Promise<void>;
    end(): Promise<void>;
    query(...arguments_: unknown[]): Promise<unknown>;
  };
}
