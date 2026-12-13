---- MODULE ReaderDualProgress ----
EXTENDS Naturals, Integers

Positions == {0, 1, 2, 3}
MaybePos == {-1, 0, 1, 2, 3}
Events == {"init", "user_down", "user_up", "prog_jump", "explicit", "started", "succeeded", "failed"}

VARIABLES
  currentPos,
  savedPos,
  persistedPos,
  inFlight,
  pending,
  endpointRetry,
  lastEvent,
  prevSaved

vars == <<currentPos, savedPos, persistedPos, inFlight, pending, endpointRetry, lastEvent, prevSaved>>

TypeOK ==
  /\ currentPos \in Positions
  /\ savedPos \in Positions
  /\ persistedPos \in Positions
  /\ inFlight \in MaybePos
  /\ pending \in MaybePos
  /\ endpointRetry \in BOOLEAN
  /\ lastEvent \in Events
  /\ prevSaved \in Positions

Init ==
  /\ currentPos = 0
  /\ savedPos = 0
  /\ persistedPos = 0
  /\ inFlight = -1
  /\ pending = -1
  /\ endpointRetry = FALSE
  /\ lastEvent = "init"
  /\ prevSaved = 0

UserScrollForward(p) ==
  /\ p \in Positions
  /\ p > savedPos
  /\ (p > currentPos \/ (p = 3 /\ endpointRetry))
  /\ currentPos' = p
  /\ savedPos' = p
  /\ pending' = IF (inFlight /= -1 \/ p /= persistedPos) THEN p ELSE -1
  /\ endpointRetry' = FALSE
  /\ prevSaved' = savedPos
  /\ lastEvent' = "user_down"
  /\ UNCHANGED <<persistedPos, inFlight>>

UserScrollBackward(p) ==
  /\ p \in Positions
  /\ (p <= savedPos \/ p <= currentPos)
  /\ currentPos' = p
  /\ savedPos' = savedPos
  /\ endpointRetry' = IF p = 3 THEN endpointRetry ELSE FALSE
  /\ prevSaved' = savedPos
  /\ lastEvent' = "user_up"
  /\ UNCHANGED <<persistedPos, inFlight, pending>>

ProgrammaticJump(p) ==
  /\ p \in Positions
  /\ currentPos' = p
  /\ savedPos' = savedPos
  /\ endpointRetry' = IF p = 3 THEN endpointRetry ELSE FALSE
  /\ prevSaved' = savedPos
  /\ lastEvent' = "prog_jump"
  /\ UNCHANGED <<persistedPos, inFlight, pending>>

ExplicitSetHere ==
  /\ savedPos' = currentPos
  /\ pending' = IF (inFlight /= -1 \/ currentPos /= persistedPos) THEN currentPos ELSE -1
  /\ endpointRetry' = FALSE
  /\ prevSaved' = savedPos
  /\ lastEvent' = "explicit"
  /\ UNCHANGED <<currentPos, persistedPos, inFlight>>

StartWrite ==
  /\ inFlight = -1
  /\ pending /= -1
  /\ inFlight' = pending
  /\ pending' = -1
  /\ endpointRetry' = FALSE
  /\ prevSaved' = savedPos
  /\ lastEvent' = "started"
  /\ UNCHANGED <<currentPos, savedPos, persistedPos>>

WriteSucceed ==
  /\ inFlight /= -1
  /\ persistedPos' = inFlight
  /\ inFlight' = -1
  /\ pending' = IF (pending /= -1 /\ pending /= inFlight) THEN pending ELSE -1
  /\ endpointRetry' = FALSE
  /\ prevSaved' = savedPos
  /\ lastEvent' = "succeeded"
  /\ UNCHANGED <<currentPos, savedPos>>

WriteFail ==
  /\ inFlight /= -1
  /\ inFlight' = -1
  /\ savedPos' = IF (pending /= -1 /\ pending /= persistedPos) THEN savedPos ELSE persistedPos
  /\ pending' = IF (pending /= -1 /\ pending /= persistedPos) THEN pending ELSE -1
  /\ endpointRetry' = (pending = -1 /\ inFlight = 3 /\ currentPos = 3 /\ persistedPos < 3)
  /\ prevSaved' = savedPos
  /\ lastEvent' = "failed"
  /\ UNCHANGED <<currentPos, persistedPos>>

Next ==
  \/ \E p \in Positions : UserScrollForward(p)
  \/ \E p \in Positions : UserScrollBackward(p)
  \/ \E p \in Positions : ProgrammaticJump(p)
  \/ ExplicitSetHere
  \/ StartWrite
  \/ WriteSucceed
  \/ WriteFail

Spec == Init /\ [][Next]_vars

PassiveUpwardNeverLowersSaved ==
  (lastEvent = "user_up") => (savedPos = prevSaved)

ProgrammaticJumpNeverChangesSaved ==
  (lastEvent = "prog_jump") => (savedPos = prevSaved)

IdleFailureRollsBack ==
  (lastEvent = "failed" /\ pending = -1) => (savedPos = persistedPos)

ReconcileSkipsNoOp ==
  (inFlight = -1 /\ pending /= -1) => (pending /= persistedPos)

EndpointRetryRequiresEnd ==
  endpointRetry => (currentPos = 3 /\ persistedPos < 3 /\ inFlight = -1 /\ pending = -1)

====
