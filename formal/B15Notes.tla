---- MODULE B15Notes ----
EXTENDS Naturals

VARIABLES
  spikeDecided,
  noteState,
  userLinkState,
  aiLinkPreserved,
  crossSpaceRejected,
  draftSpace,
  activeSpace,
  offlineFlushes,
  v1Calls,
  rawControls,
  axeErrors,
  verified

vars == <<
  spikeDecided,
  noteState,
  userLinkState,
  aiLinkPreserved,
  crossSpaceRejected,
  draftSpace,
  activeSpace,
  offlineFlushes,
  v1Calls,
  rawControls,
  axeErrors,
  verified
>>

TypeOK ==
  /\ spikeDecided \in BOOLEAN
  /\ noteState \in {"absent", "active", "deleted"}
  /\ userLinkState \in {"none", "active", "soft_deleted"}
  /\ aiLinkPreserved \in BOOLEAN
  /\ crossSpaceRejected \in BOOLEAN
  /\ draftSpace \in {"none", "space_a", "space_b"}
  /\ activeSpace \in {"space_a", "space_b"}
  /\ offlineFlushes \in 0..2
  /\ v1Calls \in 0..1
  /\ rawControls \in 0..1
  /\ axeErrors \in 0..1
  /\ verified \in BOOLEAN

Init ==
  /\ spikeDecided = FALSE
  /\ noteState = "absent"
  /\ userLinkState = "none"
  /\ aiLinkPreserved = TRUE
  /\ crossSpaceRejected = FALSE
  /\ draftSpace = "none"
  /\ activeSpace = "space_a"
  /\ offlineFlushes = 0
  /\ v1Calls = 0
  /\ rawControls = 0
  /\ axeErrors = 0
  /\ verified = FALSE

RunEditorSpike ==
  /\ ~spikeDecided
  /\ spikeDecided' = TRUE
  /\ UNCHANGED <<
       noteState, userLinkState, aiLinkPreserved, crossSpaceRejected,
       draftSpace, activeSpace, offlineFlushes, v1Calls, rawControls, axeErrors, verified
     >>

CreateNoteWithLinks ==
  /\ spikeDecided
  /\ noteState = "absent"
  /\ noteState' = "active"
  /\ userLinkState' = "active"
  /\ aiLinkPreserved' = TRUE
  /\ UNCHANGED <<
       spikeDecided, crossSpaceRejected, draftSpace, activeSpace,
       offlineFlushes, v1Calls, rawControls, axeErrors, verified
     >>

AttemptCrossSpaceLink ==
  /\ noteState = "active"
  /\ ~crossSpaceRejected
  /\ crossSpaceRejected' = TRUE
  /\ UNCHANGED <<
       spikeDecided, noteState, userLinkState, aiLinkPreserved,
       draftSpace, activeSpace, offlineFlushes, v1Calls, rawControls, axeErrors, verified
     >>

RemoveMarkdownLink ==
  /\ noteState = "active"
  /\ userLinkState = "active"
  /\ userLinkState' = "soft_deleted"
  /\ aiLinkPreserved' = TRUE
  /\ UNCHANGED <<
       spikeDecided, noteState, crossSpaceRejected, draftSpace, activeSpace,
       offlineFlushes, v1Calls, rawControls, axeErrors, verified
     >>

DraftOfflineNote ==
  /\ noteState = "active"
  /\ draftSpace = "none"
  /\ offlineFlushes = 0
  /\ draftSpace' = activeSpace
  /\ UNCHANGED <<
       spikeDecided, noteState, userLinkState, aiLinkPreserved,
       crossSpaceRejected, activeSpace, offlineFlushes, v1Calls, rawControls, axeErrors, verified
     >>

SwitchSpaceOrSignOut ==
  /\ draftSpace = "space_a"
  /\ activeSpace' = "space_b"
  /\ draftSpace' = "none"
  /\ UNCHANGED <<
       spikeDecided, noteState, userLinkState, aiLinkPreserved,
       crossSpaceRejected, offlineFlushes, v1Calls, rawControls, axeErrors, verified
     >>

FlushOfflineDraft ==
  /\ draftSpace /= "none"
  /\ draftSpace = activeSpace
  /\ offlineFlushes = 0
  /\ draftSpace' = "none"
  /\ offlineFlushes' = offlineFlushes + 1
  /\ UNCHANGED <<
       spikeDecided, noteState, userLinkState, aiLinkPreserved,
       crossSpaceRejected, activeSpace, v1Calls, rawControls, axeErrors, verified
     >>

CascadeDeleteNote ==
  /\ noteState = "active"
  /\ crossSpaceRejected
  /\ userLinkState = "soft_deleted"
  /\ offlineFlushes = 1
  /\ draftSpace = "none"
  /\ noteState' = "deleted"
  /\ userLinkState' = "soft_deleted"
  /\ UNCHANGED <<
       spikeDecided, aiLinkPreserved, crossSpaceRejected, draftSpace,
       activeSpace, offlineFlushes, v1Calls, rawControls, axeErrors, verified
     >>

VerifyB15 ==
  /\ ~verified
  /\ spikeDecided
  /\ noteState = "deleted"
  /\ aiLinkPreserved
  /\ crossSpaceRejected
  /\ offlineFlushes = 1
  /\ draftSpace = "none"
  /\ v1Calls = 0
  /\ rawControls = 0
  /\ axeErrors = 0
  /\ verified' = TRUE
  /\ UNCHANGED <<
       spikeDecided, noteState, userLinkState, aiLinkPreserved,
       crossSpaceRejected, draftSpace, activeSpace, offlineFlushes,
       v1Calls, rawControls, axeErrors
     >>

Stutter ==
  /\ verified
  /\ UNCHANGED vars

Next ==
  \/ RunEditorSpike
  \/ CreateNoteWithLinks
  \/ AttemptCrossSpaceLink
  \/ RemoveMarkdownLink
  \/ DraftOfflineNote
  \/ SwitchSpaceOrSignOut
  \/ FlushOfflineDraft
  \/ CascadeDeleteNote
  \/ VerifyB15
  \/ Stutter

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

AiLinksAlwaysPreserved ==
  aiLinkPreserved = TRUE

OfflineDraftMatchesActiveSpace ==
  draftSpace = "none" \/ draftSpace = activeSpace

IdempotentFlushAtMostOnce ==
  offlineFlushes <= 1

DeletedNoteHasNoActiveUserLinks ==
  noteState = "deleted" => userLinkState /= "active"

VerifiedRequiresCleanGates ==
  verified => (
    spikeDecided /\ crossSpaceRejected /\ v1Calls = 0 /\ rawControls = 0 /\ axeErrors = 0
  )

EventuallyVerified == <>(verified)
====
