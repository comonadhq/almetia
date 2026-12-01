---- MODULE B17ExportDelete ----
EXTENDS Naturals

VARIABLES
  spaceARows,
  spaceBRows,
  exported,
  projectCrossLinksDropped,
  foreignConflictRejected,
  spaceBRestoredIdsMatch,
  sameSpaceReplayNoDupes,
  stripeCancelled,
  authDeleted,
  authStranded,
  patRejected,
  verified

vars == <<
  spaceARows,
  spaceBRows,
  exported,
  projectCrossLinksDropped,
  foreignConflictRejected,
  spaceBRestoredIdsMatch,
  sameSpaceReplayNoDupes,
  stripeCancelled,
  authDeleted,
  authStranded,
  patRejected,
  verified
>>

TypeOK ==
  /\ spaceARows \in 0..2
  /\ spaceBRows \in 0..2
  /\ exported \in BOOLEAN
  /\ projectCrossLinksDropped \in BOOLEAN
  /\ foreignConflictRejected \in BOOLEAN
  /\ spaceBRestoredIdsMatch \in BOOLEAN
  /\ sameSpaceReplayNoDupes \in BOOLEAN
  /\ stripeCancelled \in BOOLEAN
  /\ authDeleted \in BOOLEAN
  /\ authStranded \in BOOLEAN
  /\ patRejected \in BOOLEAN
  /\ verified \in BOOLEAN

Init ==
  /\ spaceARows = 1
  /\ spaceBRows = 1
  /\ exported = FALSE
  /\ projectCrossLinksDropped = FALSE
  /\ foreignConflictRejected = FALSE
  /\ spaceBRestoredIdsMatch = FALSE
  /\ sameSpaceReplayNoDupes = FALSE
  /\ stripeCancelled = FALSE
  /\ authDeleted = FALSE
  /\ authStranded = FALSE
  /\ patRejected = FALSE
  /\ verified = FALSE

ExportSpaceAndProject ==
  /\ spaceARows = 1
  /\ ~exported
  /\ exported' = TRUE
  /\ projectCrossLinksDropped' = TRUE
  /\ UNCHANGED <<
       spaceARows, spaceBRows, foreignConflictRejected, spaceBRestoredIdsMatch,
       sameSpaceReplayNoDupes, stripeCancelled, authDeleted, authStranded,
       patRejected, verified
     >>

RejectForeignRestoreConflict ==
  /\ exported
  /\ spaceARows = 1
  /\ ~foreignConflictRejected
  /\ foreignConflictRejected' = TRUE
  /\ spaceBRows' = spaceBRows
  /\ UNCHANGED <<
       spaceARows, exported, projectCrossLinksDropped, spaceBRestoredIdsMatch,
       sameSpaceReplayNoDupes, stripeCancelled, authDeleted, authStranded,
       patRejected, verified
     >>

RejectPatOrOauthDelete ==
  /\ ~patRejected
  /\ patRejected' = TRUE
  /\ UNCHANGED <<
       spaceARows, spaceBRows, exported, projectCrossLinksDropped,
       foreignConflictRejected, spaceBRestoredIdsMatch, sameSpaceReplayNoDupes,
       stripeCancelled, authDeleted, authStranded, verified
     >>

CancelStripeForSpaceA ==
  /\ exported
  /\ foreignConflictRejected
  /\ patRejected
  /\ ~stripeCancelled
  /\ stripeCancelled' = TRUE
  /\ UNCHANGED <<
       spaceARows, spaceBRows, exported, projectCrossLinksDropped,
       foreignConflictRejected, spaceBRestoredIdsMatch, sameSpaceReplayNoDupes,
       authDeleted, authStranded, patRejected, verified
     >>

DeleteSpaceAAuthFirst ==
  /\ stripeCancelled
  /\ spaceARows = 1
  /\ ~authDeleted
  /\ authDeleted' = TRUE
  /\ spaceARows' = 0
  /\ authStranded' = IF authDeleted' THEN FALSE ELSE TRUE
  /\ UNCHANGED <<
       spaceBRows, exported, projectCrossLinksDropped, foreignConflictRejected,
       spaceBRestoredIdsMatch, sameSpaceReplayNoDupes, stripeCancelled,
       patRejected, verified
     >>

RestoreIntoEmptySpaceB ==
  /\ exported
  /\ spaceARows = 0
  /\ ~spaceBRestoredIdsMatch
  /\ spaceBRestoredIdsMatch' = TRUE
  /\ UNCHANGED <<
       spaceARows, spaceBRows, exported, projectCrossLinksDropped,
       foreignConflictRejected, sameSpaceReplayNoDupes, stripeCancelled,
       authDeleted, authStranded, patRejected, verified
     >>

ReplaySameSpaceIdempotently ==
  /\ spaceBRestoredIdsMatch
  /\ ~sameSpaceReplayNoDupes
  /\ sameSpaceReplayNoDupes' = TRUE
  /\ spaceBRows' = 1
  /\ UNCHANGED <<
       spaceARows, exported, projectCrossLinksDropped, foreignConflictRejected,
       spaceBRestoredIdsMatch, stripeCancelled, authDeleted, authStranded,
       patRejected, verified
     >>

VerifyB17 ==
  /\ ~verified
  /\ spaceARows = 0
  /\ spaceBRows = 1
  /\ exported
  /\ projectCrossLinksDropped
  /\ foreignConflictRejected
  /\ spaceBRestoredIdsMatch
  /\ sameSpaceReplayNoDupes
  /\ stripeCancelled
  /\ authDeleted
  /\ ~authStranded
  /\ patRejected
  /\ verified' = TRUE
  /\ UNCHANGED <<
       spaceARows, spaceBRows, exported, projectCrossLinksDropped,
       foreignConflictRejected, spaceBRestoredIdsMatch, sameSpaceReplayNoDupes,
       stripeCancelled, authDeleted, authStranded, patRejected
     >>

Stutter ==
  /\ verified
  /\ UNCHANGED vars

Next ==
  \/ ExportSpaceAndProject
  \/ RejectForeignRestoreConflict
  \/ RejectPatOrOauthDelete
  \/ CancelStripeForSpaceA
  \/ DeleteSpaceAAuthFirst
  \/ RestoreIntoEmptySpaceB
  \/ ReplaySameSpaceIdempotently
  \/ VerifyB17
  \/ Stutter

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

SpaceBPreservedOnDelete ==
  spaceBRows = 1

DeleteRequiresStripeCancelFirst ==
  spaceARows = 0 => (stripeCancelled /\ authDeleted)

NoStrandedAuthUser ==
  ~authStranded

RestorePreservesIdsWithoutDuplicates ==
  sameSpaceReplayNoDupes => (spaceBRestoredIdsMatch /\ spaceBRows = 1)

ProjectExportDropsForeignEdges ==
  exported => projectCrossLinksDropped

VerifiedRequiresCleanGates ==
  verified => (
    spaceARows = 0
    /\ spaceBRows = 1
    /\ exported
    /\ projectCrossLinksDropped
    /\ foreignConflictRejected
    /\ spaceBRestoredIdsMatch
    /\ sameSpaceReplayNoDupes
    /\ stripeCancelled
    /\ authDeleted
    /\ ~authStranded
    /\ patRejected
  )

EventuallyVerified == <>(verified)
====
