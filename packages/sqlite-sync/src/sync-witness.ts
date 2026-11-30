import type {
  PulledSession,
  SyncCycleReport,
  SyncSession,
} from "./sync-client";
import { flushPulledSession, pullSyncSession } from "./sync-client";

export type PullSyncArrow = (session: SyncSession) => Promise<PulledSession>;
export type FlushPulledArrow = (
  pulled: PulledSession,
) => Promise<SyncCycleReport>;

export const pullArrowWitness: PullSyncArrow = pullSyncSession;
export const flushArrowWitness: FlushPulledArrow = flushPulledSession;

export async function composedSyncCycleWitness(
  session: SyncSession,
): Promise<SyncCycleReport> {
  const pulled = await pullArrowWitness(session);
  return flushArrowWitness(pulled);
}
