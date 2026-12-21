import { setInterval } from "node:timers/promises";
import type { SpaceDb } from "@almetia/db";
import { z } from "zod";

const SyncSnapshotSchema = z.object({
  xmin: z.coerce.bigint(),
  xmax: z.coerce.bigint(),
});

async function readSyncSnapshot(spaceDb: SpaceDb) {
  const [row] = await spaceDb.client`
    select pg_snapshot_xmin(s)::text as xmin, pg_snapshot_xmax(s)::text as xmax
    from pg_current_snapshot() s
  `;
  return SyncSnapshotSchema.parse(row);
}

export async function waitForSyncVisibility(spaceDb: SpaceDb) {
  const { xmin, xmax: afterWrites } = await readSyncSnapshot(spaceDb);
  if (xmin >= afterWrites) return;
  for await (const start of setInterval(10, performance.now())) {
    const { xmin: oldest } = await readSyncSnapshot(spaceDb);
    if (oldest >= afterWrites) return;
    if (performance.now() - start >= 1_000) {
      throw new Error(
        `Sync snapshot xmin ${oldest} did not reach ${afterWrites}`,
      );
    }
  }
}
