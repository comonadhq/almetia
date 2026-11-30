---- MODULE Issue42PortalTrpc ----
EXTENDS Naturals

Doors == {"trpc", "v1"}
Outcomes == {"idle", "ok", "error"}

VARIABLES
  door,
  sentEventId,
  retryEventId,
  outcome,
  httpStatus

vars == <<door, sentEventId, retryEventId, outcome, httpStatus>>

Init ==
  /\ door = "trpc"
  /\ sentEventId = 1
  /\ retryEventId = 1
  /\ outcome = "idle"
  /\ httpStatus = 0

SendTrpcOk ==
  /\ outcome = "idle"
  /\ door = "trpc"
  /\ outcome' = "ok"
  /\ httpStatus' = 200
  /\ UNCHANGED <<door, sentEventId, retryEventId>>

SendTrpcError ==
  /\ outcome = "idle"
  /\ door = "trpc"
  /\ outcome' = "error"
  /\ httpStatus' \in {401, 409, 500}
  /\ UNCHANGED <<door, sentEventId, retryEventId>>

RetryReview ==
  /\ outcome = "error"
  /\ door = "trpc"
  /\ retryEventId' = sentEventId
  /\ outcome' = "ok"
  /\ httpStatus' = 200
  /\ UNCHANGED <<door, sentEventId>>

Done ==
  /\ outcome = "ok"
  /\ UNCHANGED vars

Next ==
  \/ SendTrpcOk
  \/ SendTrpcError
  \/ RetryReview
  \/ Done

ProgressAction ==
  \/ SendTrpcOk
  \/ SendTrpcError
  \/ RetryReview

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ door \in Doors
  /\ sentEventId \in {1}
  /\ retryEventId \in {1}
  /\ outcome \in Outcomes
  /\ httpStatus \in {0, 200, 401, 409, 500}

PortalUsesTrpcOnly ==
  door = "trpc"

RetryPreservesEventId ==
  retryEventId = sentEventId

ErrorCarriesStatus ==
  (outcome = "error") => (httpStatus \in {401, 409, 500})

EventuallySettled ==
  <>[] (outcome = "ok")

====
