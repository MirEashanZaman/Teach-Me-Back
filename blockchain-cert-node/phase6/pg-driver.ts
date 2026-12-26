import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SqlPool, SqlPoolClient, SqlQueryResult } from "../src/postgres-repository.ts";

export interface Phase6DbPoolHandle {
  pool: SqlPool;
  mode: "postgres" | "sqlite-pg-compat";
  setFailNextWrite(shouldFail: boolean): void;
  setInjectedAppLayerWriteFailure(shouldFail: boolean): void;
  close(): Promise<void>;
}

function translatePgSqlToSqlite(sql: string): string {
  const trimmed = sql.trim();
  if (trimmed === "BEGIN READ ONLY") {
    return "BEGIN";
  }
  return trimmed.replace(/\$(\d+)/g, "?$1");
}

function bindParamsForSqlite(params?: readonly unknown[]): Array<string | number | null | Uint8Array> {
  if (!params) {
    return [];
  }
  return params.map((value) => {
    if (value === undefined || value === null) {
      return null;
    }
    if (typeof value === "string" || typeof value === "number") {
      return value;
    }
    if (typeof value === "boolean") {
      return value ? 1 : 0;
    }
    if (value instanceof Uint8Array) {
      return value;
    }
    return String(value);
  });
}

export async function createPhase6SqlPool(options: {
  postgresUrl?: string;
  sqliteFilePath: string;
}): Promise<Phase6DbPoolHandle> {
  let failNextWrite = false;

  if (options.postgresUrl) {
    const pgModuleName = "pg";
    const pgModule = (await import(pgModuleName)) as {
      Pool: new (config: { connectionString: string }) => SqlPool & {
        on(event: string, listener: (err: Error) => void): void;
        end(): Promise<void>;
      };
    };
    const rawPool = new pgModule.Pool({ connectionString: options.postgresUrl });
    rawPool.on("error", () => {});

    const wrappedPool: SqlPool = {
      async query<Row = Record<string, unknown>>(
        sql: string,
        params?: readonly unknown[],
      ): Promise<SqlQueryResult<Row>> {
        if (failNextWrite && /^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) {
          failNextWrite = false;
          throw new Error("Injected application-layer write failure (simulated connection loss before SQL driver dispatch).");
        }
        return rawPool.query<Row>(sql, params);
      },
      async connect(): Promise<SqlPoolClient> {
        const rawClient = await rawPool.connect();
        return {
          async query<Row = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ): Promise<SqlQueryResult<Row>> {
            if (failNextWrite && /^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) {
              failNextWrite = false;
              throw new Error("Injected application-layer write failure (simulated connection loss before SQL driver dispatch).");
            }
            return rawClient.query<Row>(sql, params);
          },
          release() {
            rawClient.release();
          },
        };
      },
    };

    return {
      pool: wrappedPool,
      mode: "postgres",
      setFailNextWrite(shouldFail: boolean) {
        failNextWrite = shouldFail;
      },
      setInjectedAppLayerWriteFailure(shouldFail: boolean) {
        failNextWrite = shouldFail;
      },
      async close() {
        await rawPool.end();
      },
    };
  }

  const dir = dirname(options.sqliteFilePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(options.sqliteFilePath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");

  const runStatement = <Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): SqlQueryResult<Row> => {
    if (failNextWrite && /^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) {
      failNextWrite = false;
      throw new Error("Injected application-layer write failure (simulated connection loss before SQL driver dispatch).");
    }
    const translated = translatePgSqlToSqlite(sql);
    if (translated.includes("CREATE TABLE")) {
      db.exec(translated);
      return { rows: [] };
    }
    if (
      translated === "BEGIN" ||
      translated === "COMMIT" ||
      translated === "ROLLBACK"
    ) {
      db.exec(translated);
      return { rows: [] };
    }
    const stmt = db.prepare(translated);
    const bound = bindParamsForSqlite(params);
    if (/^\s*SELECT/i.test(translated)) {
      const rows = stmt.all(...bound) as Row[];
      return { rows };
    }
    stmt.run(...bound);
    return { rows: [] };
  };

  let txQueue: Promise<void> = Promise.resolve();

  const pool: SqlPool = {
    async query<Row = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<SqlQueryResult<Row>> {
      return runStatement<Row>(sql, params);
    },
    async connect(): Promise<SqlPoolClient> {
      let releaseLock: () => void = () => {};
      const nextLock = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const prev = txQueue;
      txQueue = txQueue.then(() => nextLock);
      await prev;
      let released = false;

      return {
        async query<Row = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ): Promise<SqlQueryResult<Row>> {
          return runStatement<Row>(sql, params);
        },
        release() {
          if (!released) {
            released = true;
            releaseLock();
          }
        },
      };
    },
  };

  return {
    pool,
    mode: "sqlite-pg-compat",
    setFailNextWrite(shouldFail: boolean) {
      failNextWrite = shouldFail;
    },
    setInjectedAppLayerWriteFailure(shouldFail: boolean) {
      failNextWrite = shouldFail;
    },
    async close() {
      db.close();
    },
  };
}
