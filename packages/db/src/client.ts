import { sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import * as schema from "./schema/index.generated";

export type AlmetiaDb = PostgresJsDatabase<typeof schema>;
export type SpaceRole = "authenticated" | "anon" | "almetia_agent";

export interface SpaceDb {
  readonly db: AlmetiaDb;
  readonly client: Sql;
  close: () => Promise<void>;
}

export interface DbConfig {
  readonly connectionString: string;
  readonly max?: number;
}

export interface SpaceClaims {
  readonly userId: string | null;
  readonly role: SpaceRole;
  readonly grantId?: string;
  readonly tokenId?: string;
}

export interface SpaceTransactionOptions {
  readonly isolationLevel?:
    "read uncommitted" | "read committed" | "repeatable read" | "serializable";
  readonly accessMode?: "read only" | "read write";
}

export function bootSpaceDb(config: DbConfig): SpaceDb {
  const client = postgres(config.connectionString, {
    max: config.max ?? 10,
    prepare: false,
  });
  const db = drizzle(client, { schema });
  return {
    db,
    client,
    close: async () => {
      await client.end({ timeout: 5 });
    },
  };
}

export async function withSpaceTransaction<T>(
  spaceDb: SpaceDb,
  claims: SpaceClaims,
  run: (tx: AlmetiaDb) => Promise<T>,
  options?: SpaceTransactionOptions,
): Promise<T> {
  const jwtPayload = JSON.stringify({
    role: claims.role,
    ...(claims.userId === null ? {} : { sub: claims.userId }),
    ...(claims.role === "almetia_agent"
      ? { grant_id: claims.grantId, token_id: claims.tokenId }
      : {}),
  });
  const subValue = claims.userId ?? "";

  return spaceDb.db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('request.jwt.claims', ${jwtPayload}, true), set_config('request.jwt.claim.sub', ${subValue}, true)`,
    );
    if (claims.role === "authenticated") {
      await tx.execute(sql`set local role authenticated`);
    } else if (claims.role === "almetia_agent") {
      await tx.execute(sql`set local role almetia_agent`);
    } else {
      await tx.execute(sql`set local role anon`);
    }
    return run(tx);
  }, options);
}
