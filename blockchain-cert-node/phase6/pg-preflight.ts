import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface PgInstancePreflightInfo {
  validator_index: number;
  host: string;
  port: string;
  database: string;
  user: string;
  server_version: string;
  major_version: number | null;
}

export interface PgPreflightResult {
  urls: string[];
  instances: PgInstancePreflightInfo[];
  all_postgres_16: boolean;
}

export function parseStrictPgUrls(rawEnv: string | undefined): string[] {
  const urls = (rawEnv ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (urls.length !== 4) {
    throw new Error(
      `PostgreSQL mode requires exactly 4 comma-separated connection strings in PHASE6_PG_URLS (received ${urls.length}). Refusing to fall back to node:sqlite.`,
    );
  }

  const uniqueTargets = new Set<string>();
  for (let i = 0; i < urls.length; i += 1) {
    let parsed: URL;
    try {
      parsed = new URL(urls[i]);
    } catch {
      throw new Error(`PHASE6_PG_URLS entry #${i + 1} is not a valid URL.`);
    }
    if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
      throw new Error(
        `PHASE6_PG_URLS entry #${i + 1} must use postgres:// or postgresql:// protocol.`,
      );
    }
    const targetKey = `${parsed.hostname}:${parsed.port || "5432"}${parsed.pathname}`;
    if (uniqueTargets.has(targetKey)) {
      throw new Error(
        `PHASE6_PG_URLS entries must point to 4 isolated databases; duplicate target "${targetKey}".`,
      );
    }
    uniqueTargets.add(targetKey);
  }

  return urls;
}

export async function runPostgresPreflight(rawEnv: string | undefined): Promise<PgPreflightResult> {
  const urls = parseStrictPgUrls(rawEnv);

  let pgPoolCtor: new (config: { connectionString: string; connectionTimeoutMillis?: number }) => {
    query<Row = Record<string, unknown>>(sql: string): Promise<{ rows: Row[] }>;
    end(): Promise<void>;
  };

  try {
    const pgModuleName = "pg";
    const pgModule = (await import(pgModuleName)) as {
      Pool: typeof pgPoolCtor;
    };
    pgPoolCtor = pgModule.Pool;
  } catch {
    throw new Error(
      'PostgreSQL driver "pg" is not installed in blockchain-cert-node. Run "npm install pg" before running live PostgreSQL 16 validation.',
    );
  }

  const instances: PgInstancePreflightInfo[] = [];

  for (let i = 0; i < urls.length; i += 1) {
    const parsed = new URL(urls[i]);
    const pool = new pgPoolCtor({
      connectionString: urls[i],
      connectionTimeoutMillis: 5000,
    });
    try {
      const res = await pool.query<{
        version: string;
        db: string;
        usr: string;
      }>("SELECT version() AS version, current_database() AS db, current_user AS usr");
      const row = res.rows[0];
      const versionStr = row?.version ?? "unknown";
      const match = versionStr.match(/PostgreSQL\s+(\d+)/i);
      const majorVersion = match ? Number.parseInt(match[1], 10) : null;

      instances.push({
        validator_index: i,
        host: parsed.hostname,
        port: parsed.port || "5432",
        database: row?.db ?? parsed.pathname.replace(/^\//, ""),
        user: row?.usr ?? parsed.username,
        server_version: versionStr,
        major_version: majorVersion,
      });
    } catch (error) {
      throw new Error(
        `PostgreSQL preflight failed for validator-${i} (${parsed.hostname}:${parsed.port || "5432"}${parsed.pathname}): ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      await pool.end();
    }
  }

  const allPostgres16 = instances.every((info) => info.major_version === 16);
  return {
    urls,
    instances,
    all_postgres_16: allPostgres16,
  };
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFile)) {
  runPostgresPreflight(process.env.PHASE6_PG_URLS)
    .then((result) => {
      console.log(JSON.stringify({ ok: true, ...result }, null, 2));
    })
    .catch((error) => {
      console.error("Phase 6 PostgreSQL preflight failed:", error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
