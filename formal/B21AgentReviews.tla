---- MODULE B21AgentReviews ----
EXTENDS Naturals

PendingStates == {"none", "pending", "accepted", "adjusted", "dismissed", "expired"}

VARIABLES
  pendingState,
  fsrsReps,
  reviewEventCount,
  clearApplied,
  exposureRecorded,
  missingEvidenceAllowed,
  legacySubmitAllowed,
  nonFsrsUpdateAllowed,
  duplicateResolveAllowed

vars == <<
  pendingState,
  fsrsReps,
  reviewEventCount,
  clearApplied,
  exposureRecorded,
  missingEvidenceAllowed,
  legacySubmitAllowed,
  nonFsrsUpdateAllowed,
  duplicateResolveAllowed
>>

Init ==
  /\ pendingState = "none"
  /\ fsrsReps = 0
  /\ reviewEventCount = 0
  /\ clearApplied = FALSE
  /\ exposureRecorded = FALSE
  /\ missingEvidenceAllowed = FALSE
  /\ legacySubmitAllowed = FALSE
  /\ nonFsrsUpdateAllowed = FALSE
  /\ duplicateResolveAllowed = FALSE

RejectInvalidAgentAttempts ==
  /\ missingEvidenceAllowed' = FALSE
  /\ legacySubmitAllowed' = FALSE
  /\ nonFsrsUpdateAllowed' = FALSE
  /\ UNCHANGED <<
       pendingState,
       fsrsReps,
       reviewEventCount,
       clearApplied,
       exposureRecorded,
       duplicateResolveAllowed
     >>

SubmitClearRecall ==
  /\ clearApplied = FALSE
  /\ clearApplied' = TRUE
  /\ fsrsReps' = fsrsReps + 1
  /\ reviewEventCount' = reviewEventCount + 1
  /\ UNCHANGED <<
       pendingState,
       exposureRecorded,
       missingEvidenceAllowed,
       legacySubmitAllowed,
       nonFsrsUpdateAllowed,
       duplicateResolveAllowed
     >>

RecordAgentExposure ==
  /\ exposureRecorded = FALSE
  /\ exposureRecorded' = TRUE
  /\ reviewEventCount' = reviewEventCount + 1
  /\ UNCHANGED <<
       pendingState,
       fsrsReps,
       clearApplied,
       missingEvidenceAllowed,
       legacySubmitAllowed,
       nonFsrsUpdateAllowed,
       duplicateResolveAllowed
     >>

QueueUnclearPending ==
  /\ pendingState = "none"
  /\ pendingState' = "pending"
  /\ fsrsReps' = fsrsReps
  /\ reviewEventCount' = reviewEventCount
  /\ UNCHANGED <<
       clearApplied,
       exposureRecorded,
       missingEvidenceAllowed,
       legacySubmitAllowed,
       nonFsrsUpdateAllowed,
       duplicateResolveAllowed
     >>

OwnerAcceptPending ==
  /\ pendingState = "pending"
  /\ pendingState' = "accepted"
  /\ fsrsReps' = fsrsReps + 1
  /\ reviewEventCount' = reviewEventCount + 1
  /\ UNCHANGED <<
       clearApplied,
       exposureRecorded,
       missingEvidenceAllowed,
       legacySubmitAllowed,
       nonFsrsUpdateAllowed,
       duplicateResolveAllowed
     >>

OwnerAdjustPending ==
  /\ pendingState = "pending"
  /\ pendingState' = "adjusted"
  /\ fsrsReps' = fsrsReps + 1
  /\ reviewEventCount' = reviewEventCount + 1
  /\ UNCHANGED <<
       clearApplied,
       exposureRecorded,
       missingEvidenceAllowed,
       legacySubmitAllowed,
       nonFsrsUpdateAllowed,
       duplicateResolveAllowed
     >>

OwnerDismissPending ==
  /\ pendingState = "pending"
  /\ pendingState' = "dismissed"
  /\ UNCHANGED <<
       fsrsReps,
       reviewEventCount,
       clearApplied,
       exposureRecorded,
       missingEvidenceAllowed,
       legacySubmitAllowed,
       nonFsrsUpdateAllowed,
       duplicateResolveAllowed
     >>

ExpirePending ==
  /\ pendingState = "pending"
  /\ pendingState' = "expired"
  /\ UNCHANGED <<
       fsrsReps,
       reviewEventCount,
       clearApplied,
       exposureRecorded,
       missingEvidenceAllowed,
       legacySubmitAllowed,
       nonFsrsUpdateAllowed,
       duplicateResolveAllowed
     >>

RejectSecondResolution ==
  /\ pendingState \in {"accepted", "adjusted", "dismissed", "expired"}
  /\ duplicateResolveAllowed' = FALSE
  /\ UNCHANGED <<
       pendingState,
       fsrsReps,
       reviewEventCount,
       clearApplied,
       exposureRecorded,
       missingEvidenceAllowed,
       legacySubmitAllowed,
       nonFsrsUpdateAllowed
     >>

Next ==
  \/ RejectInvalidAgentAttempts
  \/ SubmitClearRecall
  \/ RecordAgentExposure
  \/ QueueUnclearPending
  \/ OwnerAcceptPending
  \/ OwnerAdjustPending
  \/ OwnerDismissPending
  \/ ExpirePending
  \/ RejectSecondResolution

ProgressAction ==
  \/ SubmitClearRecall
  \/ RecordAgentExposure
  \/ QueueUnclearPending
  \/ OwnerAcceptPending
  \/ OwnerAdjustPending
  \/ OwnerDismissPending
  \/ ExpirePending

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ pendingState \in PendingStates
  /\ fsrsReps \in 0..2
  /\ reviewEventCount \in 0..3
  /\ clearApplied \in BOOLEAN
  /\ exposureRecorded \in BOOLEAN
  /\ missingEvidenceAllowed \in BOOLEAN
  /\ legacySubmitAllowed \in BOOLEAN
  /\ nonFsrsUpdateAllowed \in BOOLEAN
  /\ duplicateResolveAllowed \in BOOLEAN

EvidenceAndRoleBoundariesHold ==
  /\ ~missingEvidenceAllowed
  /\ ~legacySubmitAllowed
  /\ ~nonFsrsUpdateAllowed
  /\ ~duplicateResolveAllowed

UnclearPendingHoldsFsrs ==
  pendingState \in {"none", "pending", "dismissed", "expired"} =>
    fsrsReps = (IF clearApplied THEN 1 ELSE 0)

ResolutionMovesFsrsOnce ==
  pendingState \in {"accepted", "adjusted"} =>
    fsrsReps = (IF clearApplied THEN 2 ELSE 1)

ReviewEventCountMatches ==
  reviewEventCount =
    (IF clearApplied THEN 1 ELSE 0)
    + (IF exposureRecorded THEN 1 ELSE 0)
    + (IF pendingState \in {"accepted", "adjusted"} THEN 1 ELSE 0)

EventuallySettled ==
  <>[] (
    clearApplied
    /\ exposureRecorded
    /\ pendingState \in {"accepted", "adjusted", "dismissed", "expired"}
  )

====
