---------------------------- MODULE B27DigestsM7 ----------------------------
EXTENDS Naturals

VARIABLES
  slotStatus,
  sendCount,
  failCount,
  exposureCount,
  fsrsMutated,
  rediscoverMutated,
  entitled,
  enabled,
  hasCandidates

vars == <<slotStatus, sendCount, failCount, exposureCount, fsrsMutated, rediscoverMutated, entitled, enabled, hasCandidates>>

Statuses == {"idle", "sending", "sent", "failed"}

Init ==
  /\ slotStatus = "idle"
  /\ sendCount = 0
  /\ failCount = 0
  /\ exposureCount = 0
  /\ fsrsMutated = FALSE
  /\ rediscoverMutated = FALSE
  /\ entitled \in {TRUE, FALSE}
  /\ enabled \in {TRUE, FALSE}
  /\ hasCandidates \in {TRUE, FALSE}

SkipIneligible ==
  /\ slotStatus = "idle"
  /\ (~entitled \/ ~enabled \/ ~hasCandidates)
  /\ UNCHANGED vars

ClaimSlot ==
  /\ entitled = TRUE
  /\ enabled = TRUE
  /\ hasCandidates = TRUE
  /\ slotStatus \in {"idle", "failed"}
  /\ slotStatus' = "sending"
  /\ UNCHANGED <<sendCount, failCount, exposureCount, fsrsMutated, rediscoverMutated, entitled, enabled, hasCandidates>>

FailDelivery ==
  /\ slotStatus = "sending"
  /\ failCount = 0
  /\ slotStatus' = "failed"
  /\ failCount' = 1
  /\ UNCHANGED <<sendCount, exposureCount, fsrsMutated, rediscoverMutated, entitled, enabled, hasCandidates>>

CompleteDelivery ==
  /\ slotStatus = "sending"
  /\ slotStatus' = "sent"
  /\ sendCount' = sendCount + 1
  /\ exposureCount' = 1
  /\ fsrsMutated' = FALSE
  /\ rediscoverMutated' = FALSE
  /\ UNCHANGED <<failCount, entitled, enabled, hasCandidates>>

SkipDuplicate ==
  /\ slotStatus \in {"sending", "sent"}
  /\ sendCount' = sendCount
  /\ UNCHANGED <<slotStatus, failCount, exposureCount, fsrsMutated, rediscoverMutated, entitled, enabled, hasCandidates>>

Next ==
  \/ SkipIneligible
  \/ ClaimSlot
  \/ FailDelivery
  \/ CompleteDelivery
  \/ SkipDuplicate

Spec ==
  Init
  /\ [][Next]_vars
  /\ WF_vars(ClaimSlot \/ CompleteDelivery)

TypeOK ==
  /\ slotStatus \in Statuses
  /\ sendCount \in 0..2
  /\ failCount \in 0..1
  /\ exposureCount \in 0..1
  /\ fsrsMutated \in BOOLEAN
  /\ rediscoverMutated \in BOOLEAN
  /\ entitled \in BOOLEAN
  /\ enabled \in BOOLEAN
  /\ hasCandidates \in BOOLEAN

AtMostOncePerSlot ==
  sendCount <= 1

IneligibleNeverSends ==
  (~entitled \/ ~enabled \/ ~hasCandidates) => (sendCount = 0 /\ slotStatus = "idle")

ZeroLearningDrift ==
  /\ fsrsMutated = FALSE
  /\ rediscoverMutated = FALSE

ExposureOnlyOnSent ==
  (exposureCount > 0) => (slotStatus = "sent")

EventuallySettled ==
  <>(slotStatus = "sent" \/ ~entitled \/ ~enabled \/ ~hasCandidates)

=============================================================================
