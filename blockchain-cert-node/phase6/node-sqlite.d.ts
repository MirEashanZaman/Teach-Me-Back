declare module "node:sqlite" {
  export interface StatementSync {
    all(...params: ReadonlyArray<string | number | null | Uint8Array>): unknown[];
    run(...params: ReadonlyArray<string | number | null | Uint8Array>): { changes: number | bigint };
  }

  export class DatabaseSync {
    constructor(location: string);
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }
}
