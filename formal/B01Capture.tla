---- MODULE B01Capture ----
EXTENDS Naturals

Targets == {"public", "blocked", "rebind"}
Statuses == {"pending", "fetching", "ready", "failed"}
Errors == {"none", "blocked_target", "transient", "stalled"}
MaxAttempts == 2

VARIABLES
  target,
  status,
  attempts,
  fetchError,
  snapshotSafe,
  socketOpened,
  blockedSeen,
  idempotencyGen,
  lastRunGen

vars == <<
  target,
  status,
  attempts,
  fetchError,
  snapshotSafe,
  socketOpened,
  blockedSeen,
  idempotencyGen,
  lastRunGen
>>

Init ==
  /\ target \in Targets
  /\ status = "pending"
  /\ attempts = 0
  /\ fetchError = "none"
  /\ snapshotSafe = FALSE
  /\ socketOpened = FALSE
  /\ blockedSeen = FALSE
  /\ idempotencyGen = 1
  /\ lastRunGen = 0

ClaimFetch ==
  /\ status = "pending"
  /\ attempts < MaxAttempts
  /\ lastRunGen < idempotencyGen
  /\ status' = "fetching"
  /\ attempts' = attempts + 1
  /\ fetchError' = "none"
  /\ lastRunGen' = idempotencyGen
  /\ UNCHANGED <<target, snapshotSafe, socketOpened, blockedSeen, idempotencyGen>>

GuardAndFetchReady ==
  /\ status = "fetching"
  /\ target = "public"
  /\ status' = "ready"
  /\ fetchError' = "none"
  /\ snapshotSafe' = TRUE
  /\ socketOpened' = TRUE
  /\ UNCHANGED <<target, attempts, blockedSeen, idempotencyGen, lastRunGen>>

FailBlocked ==
  /\ status = "fetching"
  /\ target \in {"blocked", "rebind"}
  /\ status' = "failed"
  /\ fetchError' = "blocked_target"
  /\ blockedSeen' = TRUE
  /\ UNCHANGED <<target, attempts, snapshotSafe, socketOpened, idempotencyGen, lastRunGen>>

FailTransient ==
  /\ status = "fetching"
  /\ target = "public"
  /\ status' = "failed"
  /\ fetchError' = "transient"
  /\ UNCHANGED <<target, attempts, snapshotSafe, socketOpened, blockedSeen, idempotencyGen, lastRunGen>>

SweepStalled ==
  /\ status \in {"pending", "fetching"}
  /\ status' = "failed"
  /\ fetchError' = "stalled"
  /\ UNCHANGED <<target, attempts, snapshotSafe, socketOpened, blockedSeen, idempotencyGen, lastRunGen>>

RetryFailed ==
  /\ status = "failed"
  /\ fetchError # "blocked_target"
  /\ attempts < MaxAttempts
  /\ idempotencyGen < MaxAttempts
  /\ status' = "pending"
  /\ fetchError' = "none"
  /\ idempotencyGen' = idempotencyGen + 1
  /\ UNCHANGED <<target, attempts, snapshotSafe, socketOpened, blockedSeen, lastRunGen>>

Done ==
  /\ (status = "ready" \/ (status = "failed" /\ (fetchError = "blocked_target" \/ attempts = MaxAttempts \/ idempotencyGen = MaxAttempts)))
  /\ UNCHANGED vars

Next ==
  \/ ClaimFetch
  \/ GuardAndFetchReady
  \/ FailBlocked
  \/ FailTransient
  \/ SweepStalled
  \/ RetryFailed
  \/ Done

ProgressAction ==
  \/ ClaimFetch
  \/ GuardAndFetchReady
  \/ FailBlocked
  \/ FailTransient
  \/ SweepStalled

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ target \in Targets
  /\ status \in Statuses
  /\ attempts \in 0..MaxAttempts
  /\ fetchError \in Errors
  /\ snapshotSafe \in BOOLEAN
  /\ socketOpened \in BOOLEAN
  /\ blockedSeen \in BOOLEAN
  /\ idempotencyGen \in 1..MaxAttempts
  /\ lastRunGen \in 0..MaxAttempts

NoBlockedSocketOpened ==
  (target \in {"blocked", "rebind"}) => ~socketOpened

ReadyHasSafeSnapshot ==
  (status = "ready") => (snapshotSafe /\ target = "public" /\ fetchError = "none")

BlockedNeverRetried ==
  blockedSeen => (status = "failed" /\ fetchError = "blocked_target" /\ idempotencyGen = lastRunGen)

RetryUsesFreshKey ==
  (attempts > 1) => (idempotencyGen >= attempts)

EventuallySettled ==
  <>[] (status \in {"ready", "failed"})

====
