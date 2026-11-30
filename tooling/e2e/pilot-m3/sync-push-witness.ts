import type { AlmetiaDb, SpaceDb } from "@almetia/db";
import type { JobTransport } from "@almetia/jobs";
import {
  canonicalSyncPushOpMaterial,
  requiredScopesForSyncPushOp,
  type SyncBatchState,
  type SyncCaptureEvent,
  type SyncPushInput,
  type SyncPushOp,
  type SyncPushOpResult,
  type SyncPushResult,
  type SyncPushWriteScope,
} from "@almetia/schemas";
import {
  type OutboxItem,
  translateOutboxItemToSyncPushOp,
} from "@almetia/sqlite-sync";
import type { SpacePrincipal } from "../../../apps/api/src/auth/jwks";
import {
  type PullSpaceDeltaParams,
  pullSpaceDelta,
  pushSpaceOps,
  type ValidatePushOpScopeResult,
  validatePushOpScope,
} from "../../../apps/api/src/services/sync";

export type B11OutboxItem = OutboxItem;
export type B11SyncBatchState = SyncBatchState;
export type B11SyncPushInput = SyncPushInput;
export type B11SyncPushOp = SyncPushOp;
export type B11SyncPushOpResult = SyncPushOpResult;
export type B11SyncPushResult = SyncPushResult;
export type B11SyncCaptureEvent = SyncCaptureEvent;
export type B11PullSpaceDeltaParams = PullSpaceDeltaParams;

export const translateOutboxItemWitness: typeof translateOutboxItemToSyncPushOp =
  translateOutboxItemToSyncPushOp;

export const requiredScopesWitness: (
  op: SyncPushOp,
) => readonly SyncPushWriteScope[] = requiredScopesForSyncPushOp;

export const canonicalOpMaterialWitness: (op: SyncPushOp) => string =
  canonicalSyncPushOpMaterial;

export const validatePushOpScopeWitness: (
  principal: Pick<SpacePrincipal, "scopes">,
  op: SyncPushOp,
) => ValidatePushOpScopeResult = validatePushOpScope;

export const pushSpaceOpsWitness: (
  spaceDb: SpaceDb,
  principal: SpacePrincipal,
  jobTransport: JobTransport,
  input: SyncPushInput,
) => Promise<SyncPushResult> = pushSpaceOps;

export const pullSpaceDeltaWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  params: PullSpaceDeltaParams,
) => ReturnType<typeof pullSpaceDelta> = pullSpaceDelta;
