import type { AlmetiaDb, SpaceDb } from "@almetia/db";
import type { JobTransport } from "@almetia/jobs";
import type {
  CaptureCreateInput,
  CaptureEventDetail,
  CaptureEventId,
  CaptureEventState,
  CaptureEventSummary,
  CaptureListInput,
  CaptureProvider,
} from "@almetia/schemas";
import {
  type CaptureActor,
  type CaptureDiscardOutcome,
  type CaptureRecordOutcome,
  type CaptureRetryOutcome,
  type CaptureTransitionInput,
  type CaptureTransitionOutcome,
  discardCaptureEvent,
  getCaptureEvent,
  listCaptureEvents,
  recordCaptureEvent,
  retryCaptureEvent,
  transitionCaptureEvent,
} from "../../../apps/api/src/services/captures";

export type B08CaptureEventId = CaptureEventId;
export type B08CaptureEventState = CaptureEventState;
export type B08CaptureProvider = CaptureProvider;
export type B08CaptureCreateInput = CaptureCreateInput;
export type B08CaptureEventSummary = CaptureEventSummary;
export type B08CaptureEventDetail = CaptureEventDetail;

export const recordCaptureEventWitness: (
  spaceDb: SpaceDb,
  actor: CaptureActor,
  input: CaptureCreateInput,
) => Promise<CaptureRecordOutcome> = recordCaptureEvent;

export const transitionCaptureEventWitness: (
  spaceDb: SpaceDb,
  actor: CaptureActor,
  input: CaptureTransitionInput,
) => Promise<CaptureTransitionOutcome> = transitionCaptureEvent;

export const retryCaptureEventWitness: (
  spaceDb: SpaceDb,
  actor: CaptureActor,
  jobTransport: JobTransport,
  eventId: string,
) => Promise<CaptureRetryOutcome> = retryCaptureEvent;

export const listCaptureEventsWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  input: CaptureListInput,
) => Promise<readonly CaptureEventSummary[]> = listCaptureEvents;

export const getCaptureEventWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  eventId: string,
) => Promise<CaptureEventDetail | null> = getCaptureEvent;

export const discardCaptureEventWitness: (
  tx: AlmetiaDb,
  spaceId: string,
  eventId: string,
) => Promise<CaptureDiscardOutcome> = discardCaptureEvent;
