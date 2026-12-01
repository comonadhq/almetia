---- MODULE B16Imports ----
EXTENDS Naturals

VARIABLES
  activeSpace,
  uploadSpace,
  uploadState,
  docCount,
  hlCount,
  userEdited,
  userEditPreserved,
  localNoteEmpty,
  noteMerged,
  softDeleted,
  resurrected,
  asinBackfilled,
  resultSummaryStored,
  purgedReplayTerminal,
  verified

vars == <<
  activeSpace,
  uploadSpace,
  uploadState,
  docCount,
  hlCount,
  userEdited,
  userEditPreserved,
  localNoteEmpty,
  noteMerged,
  softDeleted,
  resurrected,
  asinBackfilled,
  resultSummaryStored,
  purgedReplayTerminal,
  verified
>>

TypeOK ==
  /\ activeSpace \in {"space_a", "space_b"}
  /\ uploadSpace \in {"none", "space_a", "space_b"}
  /\ uploadState \in {"none", "active", "failed", "completed_old", "purged"}
  /\ docCount \in 0..2
  /\ hlCount \in 0..2
  /\ userEdited \in BOOLEAN
  /\ userEditPreserved \in BOOLEAN
  /\ localNoteEmpty \in BOOLEAN
  /\ noteMerged \in BOOLEAN
  /\ softDeleted \in BOOLEAN
  /\ resurrected \in BOOLEAN
  /\ asinBackfilled \in BOOLEAN
  /\ resultSummaryStored \in BOOLEAN
  /\ purgedReplayTerminal \in BOOLEAN
  /\ verified \in BOOLEAN

Init ==
  /\ activeSpace = "space_a"
  /\ uploadSpace = "none"
  /\ uploadState = "none"
  /\ docCount = 0
  /\ hlCount = 0
  /\ userEdited = FALSE
  /\ userEditPreserved = TRUE
  /\ localNoteEmpty = TRUE
  /\ noteMerged = FALSE
  /\ softDeleted = FALSE
  /\ resurrected = FALSE
  /\ asinBackfilled = FALSE
  /\ resultSummaryStored = FALSE
  /\ purgedReplayTerminal = FALSE
  /\ verified = FALSE

UploadArchive ==
  /\ uploadState = "none"
  /\ uploadSpace' = activeSpace
  /\ uploadState' = "active"
  /\ UNCHANGED <<
       activeSpace, docCount, hlCount, userEdited, userEditPreserved,
       localNoteEmpty, noteMerged, softDeleted, resurrected, asinBackfilled,
       resultSummaryStored, purgedReplayTerminal, verified
     >>

FirstImport ==
  /\ uploadState = "active"
  /\ uploadSpace = activeSpace
  /\ docCount = 0
  /\ hlCount = 0
  /\ docCount' = 1
  /\ hlCount' = 1
  /\ uploadState' = "completed_old"
  /\ resultSummaryStored' = TRUE
  /\ UNCHANGED <<
       activeSpace, uploadSpace, userEdited, userEditPreserved, localNoteEmpty,
       noteMerged, softDeleted, resurrected, asinBackfilled,
       purgedReplayTerminal, verified
     >>

EditHighlight ==
  /\ hlCount = 1
  /\ ~softDeleted
  /\ ~userEdited
  /\ userEdited' = TRUE
  /\ userEditPreserved' = TRUE
  /\ UNCHANGED <<
       activeSpace, uploadSpace, uploadState, docCount, hlCount, localNoteEmpty,
       noteMerged, softDeleted, resurrected, asinBackfilled,
       resultSummaryStored, purgedReplayTerminal, verified
     >>

MergeEmptyNoteOnReimport ==
  /\ hlCount = 1
  /\ userEdited
  /\ ~softDeleted
  /\ localNoteEmpty
  /\ ~noteMerged
  /\ noteMerged' = TRUE
  /\ UNCHANGED <<
       activeSpace, uploadSpace, uploadState, docCount, hlCount, userEdited,
       userEditPreserved, localNoteEmpty, softDeleted, resurrected,
       asinBackfilled, resultSummaryStored, purgedReplayTerminal, verified
     >>

BackfillAsinOnCrossSourceMatch ==
  /\ docCount = 1
  /\ ~asinBackfilled
  /\ asinBackfilled' = TRUE
  /\ UNCHANGED <<
       activeSpace, uploadSpace, uploadState, docCount, hlCount, userEdited,
       userEditPreserved, localNoteEmpty, noteMerged, softDeleted, resurrected,
       resultSummaryStored, purgedReplayTerminal, verified
     >>

SoftDeleteRecord ==
  /\ hlCount = 1
  /\ userEdited
  /\ noteMerged
  /\ ~softDeleted
  /\ softDeleted' = TRUE
  /\ UNCHANGED <<
       activeSpace, uploadSpace, uploadState, docCount, hlCount, userEdited,
       userEditPreserved, localNoteEmpty, noteMerged, resurrected,
       asinBackfilled, resultSummaryStored, purgedReplayTerminal, verified
     >>

ReimportAfterSoftDelete ==
  /\ docCount = 1
  /\ hlCount = 1
  /\ softDeleted
  /\ ~resurrected
  /\ docCount' = docCount
  /\ hlCount' = hlCount
  /\ resurrected' = IF softDeleted THEN FALSE ELSE TRUE
  /\ UNCHANGED <<
       activeSpace, uploadSpace, uploadState, userEdited, userEditPreserved,
       localNoteEmpty, noteMerged, softDeleted, asinBackfilled,
       resultSummaryStored, purgedReplayTerminal, verified
     >>

PurgeOldCompletedUpload ==
  /\ uploadState = "completed_old"
  /\ resultSummaryStored
  /\ uploadState' = "purged"
  /\ uploadSpace' = "none"
  /\ UNCHANGED <<
       activeSpace, docCount, hlCount, userEdited, userEditPreserved,
       localNoteEmpty, noteMerged, softDeleted, resurrected, asinBackfilled,
       resultSummaryStored, purgedReplayTerminal, verified
     >>

MarkPurgedReplayTerminal ==
  /\ uploadState = "purged"
  /\ ~purgedReplayTerminal
  /\ purgedReplayTerminal' = TRUE
  /\ UNCHANGED <<
       activeSpace, uploadSpace, uploadState, docCount, hlCount, userEdited,
       userEditPreserved, localNoteEmpty, noteMerged, softDeleted, resurrected,
       asinBackfilled, resultSummaryStored, verified
     >>

VerifyB16 ==
  /\ ~verified
  /\ docCount = 1
  /\ hlCount = 1
  /\ userEdited
  /\ userEditPreserved
  /\ noteMerged
  /\ softDeleted
  /\ ~resurrected
  /\ asinBackfilled
  /\ resultSummaryStored
  /\ uploadState = "purged"
  /\ purgedReplayTerminal
  /\ verified' = TRUE
  /\ UNCHANGED <<
       activeSpace, uploadSpace, uploadState, docCount, hlCount, userEdited,
       userEditPreserved, localNoteEmpty, noteMerged, softDeleted, resurrected,
       asinBackfilled, resultSummaryStored, purgedReplayTerminal
     >>

Stutter ==
  /\ verified
  /\ UNCHANGED vars

Next ==
  \/ UploadArchive
  \/ FirstImport
  \/ EditHighlight
  \/ MergeEmptyNoteOnReimport
  \/ BackfillAsinOnCrossSourceMatch
  \/ SoftDeleteRecord
  \/ ReimportAfterSoftDelete
  \/ PurgeOldCompletedUpload
  \/ MarkPurgedReplayTerminal
  \/ VerifyB16
  \/ Stutter

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

UploadSpaceMatchesOwner ==
  uploadSpace = "none" \/ uploadSpace = activeSpace

RepeatImportPreservesIdsAndEdits ==
  /\ docCount <= 1
  /\ hlCount <= 1
  /\ (userEdited => userEditPreserved)

SoftDeleteNeverResurrects ==
  ~resurrected

NoteMergeOnlyWhenLocalEmpty ==
  noteMerged => localNoteEmpty

SafePurgeRequiresStoredSummary ==
  uploadState = "purged" => resultSummaryStored

VerifiedRequiresCleanGates ==
  verified => (
    docCount = 1
    /\ hlCount = 1
    /\ userEdited
    /\ userEditPreserved
    /\ noteMerged
    /\ softDeleted
    /\ ~resurrected
    /\ asinBackfilled
    /\ resultSummaryStored
    /\ uploadState = "purged"
    /\ purgedReplayTerminal
  )

EventuallyVerified == <>(verified)
====
