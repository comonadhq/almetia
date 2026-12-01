---- MODULE B14Review ----
EXTENDS Naturals

VARIABLES
  activeSpace,
  queueSpace,
  cardRevealed,
  recallQueued,
  fsrsMoves,
  nonRecallMutatedFsrs,
  widgetExposureLogged,
  reflectSaved,
  reflectLinks,
  projectPausedIsolated,
  v1Calls,
  rawControls,
  axeErrors,
  verified

vars == <<
  activeSpace,
  queueSpace,
  cardRevealed,
  recallQueued,
  fsrsMoves,
  nonRecallMutatedFsrs,
  widgetExposureLogged,
  reflectSaved,
  reflectLinks,
  projectPausedIsolated,
  v1Calls,
  rawControls,
  axeErrors,
  verified
>>

TypeOK ==
  /\ activeSpace \in {"space_a", "space_b"}
  /\ queueSpace \in {"none", "space_a", "space_b"}
  /\ cardRevealed \in BOOLEAN
  /\ recallQueued \in BOOLEAN
  /\ fsrsMoves \in 0..2
  /\ nonRecallMutatedFsrs \in BOOLEAN
  /\ widgetExposureLogged \in BOOLEAN
  /\ reflectSaved \in BOOLEAN
  /\ reflectLinks \in 0..2
  /\ projectPausedIsolated \in BOOLEAN
  /\ v1Calls \in 0..1
  /\ rawControls \in 0..1
  /\ axeErrors \in 0..1
  /\ verified \in BOOLEAN

Init ==
  /\ activeSpace = "space_a"
  /\ queueSpace = "none"
  /\ cardRevealed = FALSE
  /\ recallQueued = FALSE
  /\ fsrsMoves = 0
  /\ nonRecallMutatedFsrs = FALSE
  /\ widgetExposureLogged = FALSE
  /\ reflectSaved = FALSE
  /\ reflectLinks = 0
  /\ projectPausedIsolated = FALSE
  /\ v1Calls = 0
  /\ rawControls = 0
  /\ axeErrors = 0
  /\ verified = FALSE

RevealRecallCard ==
  /\ ~cardRevealed
  /\ cardRevealed' = TRUE
  /\ UNCHANGED <<
       activeSpace, queueSpace, recallQueued, fsrsMoves, nonRecallMutatedFsrs,
       widgetExposureLogged, reflectSaved, reflectLinks, projectPausedIsolated,
       v1Calls, rawControls, axeErrors, verified
     >>

QueueOfflineRecall ==
  /\ cardRevealed
  /\ ~recallQueued
  /\ fsrsMoves = 0
  /\ queueSpace = "none"
  /\ recallQueued' = TRUE
  /\ queueSpace' = activeSpace
  /\ UNCHANGED <<
       activeSpace, cardRevealed, fsrsMoves, nonRecallMutatedFsrs,
       widgetExposureLogged, reflectSaved, reflectLinks, projectPausedIsolated,
       v1Calls, rawControls, axeErrors, verified
     >>

SwitchSpaceOrSignOut ==
  /\ queueSpace = "space_a"
  /\ activeSpace' = "space_b"
  /\ queueSpace' = "none"
  /\ recallQueued' = FALSE
  /\ UNCHANGED <<
       cardRevealed, fsrsMoves, nonRecallMutatedFsrs, widgetExposureLogged,
       reflectSaved, reflectLinks, projectPausedIsolated, v1Calls, rawControls,
       axeErrors, verified
     >>

FlushOfflineRecall ==
  /\ recallQueued
  /\ queueSpace = activeSpace
  /\ fsrsMoves = 0
  /\ queueSpace' = "none"
  /\ recallQueued' = FALSE
  /\ fsrsMoves' = fsrsMoves + 1
  /\ UNCHANGED <<
       activeSpace, cardRevealed, nonRecallMutatedFsrs, widgetExposureLogged,
       reflectSaved, reflectLinks, projectPausedIsolated, v1Calls, rawControls,
       axeErrors, verified
     >>

ReplaySameRecallBatch ==
  /\ fsrsMoves = 1
  /\ queueSpace = "none"
  /\ fsrsMoves' = fsrsMoves
  /\ UNCHANGED <<
       activeSpace, queueSpace, cardRevealed, recallQueued, nonRecallMutatedFsrs,
       widgetExposureLogged, reflectSaved, reflectLinks, projectPausedIsolated,
       v1Calls, rawControls, axeErrors, verified
     >>

RecordNonRecallAndWidgetExposure ==
  /\ ~widgetExposureLogged
  /\ widgetExposureLogged' = TRUE
  /\ nonRecallMutatedFsrs' = FALSE
  /\ UNCHANGED <<
       activeSpace, queueSpace, cardRevealed, recallQueued, fsrsMoves,
       reflectSaved, reflectLinks, projectPausedIsolated, v1Calls, rawControls,
       axeErrors, verified
     >>

SaveReflectWithTwoHighlights ==
  /\ ~reflectSaved
  /\ reflectSaved' = TRUE
  /\ reflectLinks' = 2
  /\ nonRecallMutatedFsrs' = FALSE
  /\ UNCHANGED <<
       activeSpace, queueSpace, cardRevealed, recallQueued, fsrsMoves,
       widgetExposureLogged, projectPausedIsolated, v1Calls, rawControls,
       axeErrors, verified
     >>

ToggleProjectPauseControls ==
  /\ ~projectPausedIsolated
  /\ projectPausedIsolated' = TRUE
  /\ UNCHANGED <<
       activeSpace, queueSpace, cardRevealed, recallQueued, fsrsMoves,
       nonRecallMutatedFsrs, widgetExposureLogged, reflectSaved, reflectLinks,
       v1Calls, rawControls, axeErrors, verified
     >>

VerifyB14 ==
  /\ ~verified
  /\ cardRevealed
  /\ fsrsMoves = 1
  /\ ~nonRecallMutatedFsrs
  /\ widgetExposureLogged
  /\ reflectSaved
  /\ reflectLinks = 2
  /\ projectPausedIsolated
  /\ queueSpace = "none"
  /\ v1Calls = 0
  /\ rawControls = 0
  /\ axeErrors = 0
  /\ verified' = TRUE
  /\ UNCHANGED <<
       activeSpace, queueSpace, cardRevealed, recallQueued, fsrsMoves,
       nonRecallMutatedFsrs, widgetExposureLogged, reflectSaved, reflectLinks,
       projectPausedIsolated, v1Calls, rawControls, axeErrors
     >>

Stutter ==
  /\ verified
  /\ UNCHANGED vars

Next ==
  \/ RevealRecallCard
  \/ QueueOfflineRecall
  \/ SwitchSpaceOrSignOut
  \/ FlushOfflineRecall
  \/ ReplaySameRecallBatch
  \/ RecordNonRecallAndWidgetExposure
  \/ SaveReflectWithTwoHighlights
  \/ ToggleProjectPauseControls
  \/ VerifyB14
  \/ Stutter

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

RecallRequiresReveal ==
  (recallQueued \/ fsrsMoves > 0) => cardRevealed

OfflineQueueMatchesActiveSpace ==
  queueSpace = "none" \/ queueSpace = activeSpace

IdempotentRecallMovesOnce ==
  fsrsMoves <= 1

NonRecallNeverMovesFsrs ==
  nonRecallMutatedFsrs = FALSE

ReflectCitesTwoHighlights ==
  reflectSaved => reflectLinks = 2

VerifiedRequiresCleanGates ==
  verified => (
    fsrsMoves = 1
    /\ reflectSaved
    /\ reflectLinks = 2
    /\ widgetExposureLogged
    /\ projectPausedIsolated
    /\ queueSpace = "none"
    /\ v1Calls = 0
    /\ rawControls = 0
    /\ axeErrors = 0
  )

EventuallyVerified == <>(verified)
====
