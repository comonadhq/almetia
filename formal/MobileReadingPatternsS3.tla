---- MODULE MobileReadingPatternsS3 ----
EXTENDS Naturals, FiniteSets

CreateStates == {"queued", "acked_with_rev", "acked_revisionless", "rejected"}
DepStates == {"waiting", "dispatched", "blocked", "failed"}
Breakpoints == {"phone", "tablet_compact", "tablet_wide"}
BackLayers == {0, 1, 2, 3, 4, 5, 6}

VARIABLES
  createState,
  createDeduplicated,
  depUpdateState,
  depDeleteState,
  highlightDeleted,
  visibleInSurfaces,
  enrolled,
  fsrsMovedByEnrolment,
  shareInFlight,
  tempFileCount,
  shareRepeatCount,
  breakpoint,
  hasSelection,
  selectionLostOnResize,
  activeBackMask,
  backDismissedOutOfOrder

vars == <<
  createState,
  createDeduplicated,
  depUpdateState,
  depDeleteState,
  highlightDeleted,
  visibleInSurfaces,
  enrolled,
  fsrsMovedByEnrolment,
  shareInFlight,
  tempFileCount,
  shareRepeatCount,
  breakpoint,
  hasSelection,
  selectionLostOnResize,
  activeBackMask,
  backDismissedOutOfOrder
>>

TypeOK ==
  /\ createState \in CreateStates
  /\ createDeduplicated \in BOOLEAN
  /\ depUpdateState \in DepStates
  /\ depDeleteState \in DepStates
  /\ highlightDeleted \in BOOLEAN
  /\ visibleInSurfaces \in BOOLEAN
  /\ enrolled \in BOOLEAN
  /\ fsrsMovedByEnrolment \in BOOLEAN
  /\ shareInFlight \in BOOLEAN
  /\ tempFileCount \in {0, 1}
  /\ shareRepeatCount \in {0, 1}
  /\ breakpoint \in Breakpoints
  /\ hasSelection \in BOOLEAN
  /\ selectionLostOnResize \in BOOLEAN
  /\ activeBackMask \in SUBSET BackLayers
  /\ backDismissedOutOfOrder \in BOOLEAN

Init ==
  /\ createState = "queued"
  /\ createDeduplicated = FALSE
  /\ depUpdateState = "waiting"
  /\ depDeleteState = "waiting"
  /\ highlightDeleted = FALSE
  /\ visibleInSurfaces = TRUE
  /\ enrolled = FALSE
  /\ fsrsMovedByEnrolment = FALSE
  /\ shareInFlight = FALSE
  /\ tempFileCount = 0
  /\ shareRepeatCount = 0
  /\ breakpoint = "phone"
  /\ hasSelection = TRUE
  /\ selectionLostOnResize = FALSE
  /\ activeBackMask = {0, 1, 2, 3, 4, 5}
  /\ backDismissedOutOfOrder = FALSE

AckCreateWithRevision(dedup) ==
  /\ createState = "queued"
  /\ dedup \in BOOLEAN
  /\ createState' = "acked_with_rev"
  /\ createDeduplicated' = dedup
  /\ UNCHANGED <<
       depUpdateState, depDeleteState, highlightDeleted, visibleInSurfaces,
       enrolled, fsrsMovedByEnrolment, shareInFlight, tempFileCount,
       shareRepeatCount, breakpoint, hasSelection, selectionLostOnResize,
       activeBackMask, backDismissedOutOfOrder
     >>

BlockDeduplicatedDelete ==
  /\ createState = "acked_with_rev"
  /\ createDeduplicated
  /\ depDeleteState = "waiting"
  /\ depDeleteState' = "blocked"
  /\ UNCHANGED <<
       createState, createDeduplicated, depUpdateState, highlightDeleted,
       visibleInSurfaces, enrolled, fsrsMovedByEnrolment, shareInFlight,
       tempFileCount, shareRepeatCount, breakpoint, hasSelection,
       selectionLostOnResize, activeBackMask, backDismissedOutOfOrder
     >>

AckCreateRevisionless ==
  /\ createState = "queued"
  /\ createState' = "acked_revisionless"
  /\ UNCHANGED <<
       createDeduplicated, depUpdateState, depDeleteState, highlightDeleted,
       visibleInSurfaces, enrolled, fsrsMovedByEnrolment, shareInFlight,
       tempFileCount, shareRepeatCount, breakpoint, hasSelection,
       selectionLostOnResize, activeBackMask, backDismissedOutOfOrder
     >>

PullAuthoritativeRevision ==
  /\ createState = "acked_revisionless"
  /\ createState' = "acked_with_rev"
  /\ UNCHANGED <<
       createDeduplicated, depUpdateState, depDeleteState, highlightDeleted,
       visibleInSurfaces, enrolled, fsrsMovedByEnrolment, shareInFlight,
       tempFileCount, shareRepeatCount, breakpoint, hasSelection,
       selectionLostOnResize, activeBackMask, backDismissedOutOfOrder
     >>

RejectCreate ==
  /\ createState = "queued"
  /\ createState' = "rejected"
  /\ depUpdateState' = "blocked"
  /\ depDeleteState' = "blocked"
  /\ UNCHANGED <<
       createDeduplicated, highlightDeleted, visibleInSurfaces, enrolled,
       fsrsMovedByEnrolment, shareInFlight, tempFileCount, shareRepeatCount,
       breakpoint, hasSelection, selectionLostOnResize, activeBackMask,
       backDismissedOutOfOrder
     >>

DispatchDependentUpdate ==
  /\ createState = "acked_with_rev"
  /\ depUpdateState = "waiting"
  /\ depUpdateState' = "dispatched"
  /\ UNCHANGED <<
       createState, createDeduplicated, depDeleteState, highlightDeleted,
       visibleInSurfaces, enrolled, fsrsMovedByEnrolment, shareInFlight,
       tempFileCount, shareRepeatCount, breakpoint, hasSelection,
       selectionLostOnResize, activeBackMask, backDismissedOutOfOrder
     >>

DispatchDependentDelete ==
  /\ createState = "acked_with_rev"
  /\ depDeleteState = "waiting"
  /\ ~createDeduplicated
  /\ depDeleteState' = "dispatched"
  /\ highlightDeleted' = TRUE
  /\ visibleInSurfaces' = FALSE
  /\ UNCHANGED <<
       createState, createDeduplicated, depUpdateState, enrolled,
       fsrsMovedByEnrolment, shareInFlight, tempFileCount, shareRepeatCount,
       breakpoint, hasSelection, selectionLostOnResize, activeBackMask,
       backDismissedOutOfOrder
     >>

FailAndRetryUpdate ==
  /\ createState = "acked_with_rev"
  /\ depUpdateState \in {"waiting", "failed"}
  /\ depUpdateState' = IF depUpdateState = "waiting" THEN "failed" ELSE "waiting"
  /\ UNCHANGED <<
       createState, createDeduplicated, depDeleteState, highlightDeleted,
       visibleInSurfaces, enrolled, fsrsMovedByEnrolment, shareInFlight,
       tempFileCount, shareRepeatCount, breakpoint, hasSelection,
       selectionLostOnResize, activeBackMask, backDismissedOutOfOrder
     >>

ToggleEnrolment ==
  /\ ~highlightDeleted
  /\ enrolled' = ~enrolled
  /\ fsrsMovedByEnrolment' = FALSE
  /\ UNCHANGED <<
       createState, createDeduplicated, depUpdateState, depDeleteState,
       highlightDeleted, visibleInSurfaces, shareInFlight, tempFileCount,
       shareRepeatCount, breakpoint, hasSelection, selectionLostOnResize,
       activeBackMask, backDismissedOutOfOrder
     >>

TombstoneHighlight ==
  /\ ~highlightDeleted
  /\ highlightDeleted' = TRUE
  /\ visibleInSurfaces' = FALSE
  /\ UNCHANGED <<
       createState, createDeduplicated, depUpdateState, depDeleteState,
       enrolled, fsrsMovedByEnrolment, shareInFlight, tempFileCount,
       shareRepeatCount, breakpoint, hasSelection, selectionLostOnResize,
       activeBackMask, backDismissedOutOfOrder
     >>

StartCardShare ==
  /\ ~shareInFlight
  /\ shareInFlight' = TRUE
  /\ tempFileCount' = 1
  /\ UNCHANGED <<
       createState, createDeduplicated, depUpdateState, depDeleteState,
       highlightDeleted, visibleInSurfaces, enrolled, fsrsMovedByEnrolment,
       shareRepeatCount, breakpoint, hasSelection, selectionLostOnResize,
       activeBackMask, backDismissedOutOfOrder
     >>

FinishCardShare ==
  /\ shareInFlight
  /\ shareInFlight' = FALSE
  /\ tempFileCount' = 0
  /\ shareRepeatCount' = 0
  /\ UNCHANGED <<
       createState, createDeduplicated, depUpdateState, depDeleteState,
       highlightDeleted, visibleInSurfaces, enrolled, fsrsMovedByEnrolment,
       breakpoint, hasSelection, selectionLostOnResize, activeBackMask,
       backDismissedOutOfOrder
     >>

ResizeBreakpoint(nextBp) ==
  /\ nextBp \in Breakpoints
  /\ nextBp /= breakpoint
  /\ breakpoint' = nextBp
  /\ hasSelection' = hasSelection
  /\ selectionLostOnResize' = FALSE
  /\ UNCHANGED <<
       createState, createDeduplicated, depUpdateState, depDeleteState,
       highlightDeleted, visibleInSurfaces, enrolled, fsrsMovedByEnrolment,
       shareInFlight, tempFileCount, shareRepeatCount, activeBackMask,
       backDismissedOutOfOrder
     >>

PressAndroidBack ==
  /\ activeBackMask /= {}
  /\ LET topLayer == CHOOSE x \in activeBackMask : \A y \in activeBackMask : x <= y
     IN
       /\ activeBackMask' = activeBackMask \ {topLayer}
       /\ backDismissedOutOfOrder' = FALSE
  /\ UNCHANGED <<
       createState, createDeduplicated, depUpdateState, depDeleteState,
       highlightDeleted, visibleInSurfaces, enrolled, fsrsMovedByEnrolment,
       shareInFlight, tempFileCount, shareRepeatCount, breakpoint,
       hasSelection, selectionLostOnResize
     >>

Next ==
  \/ \E d \in BOOLEAN : AckCreateWithRevision(d)
  \/ BlockDeduplicatedDelete
  \/ AckCreateRevisionless
  \/ PullAuthoritativeRevision
  \/ RejectCreate
  \/ DispatchDependentUpdate
  \/ DispatchDependentDelete
  \/ FailAndRetryUpdate
  \/ ToggleEnrolment
  \/ TombstoneHighlight
  \/ StartCardShare
  \/ FinishCardShare
  \/ \E bp \in Breakpoints : ResizeBreakpoint(bp)
  \/ PressAndroidBack

Spec == Init /\ [][Next]_vars

OutboxDependencySafety ==
  /\ (depUpdateState = "dispatched") => (createState = "acked_with_rev")
  /\ (depDeleteState = "dispatched") => (createState = "acked_with_rev")

DeduplicatedDeleteGuard ==
  createDeduplicated => (depDeleteState /= "dispatched")

CardShareTempSafety ==
  /\ (~shareInFlight) => (tempFileCount = 0)
  /\ shareRepeatCount = 0

EnrolmentFsrsAndTombstoneSafety ==
  /\ ~fsrsMovedByEnrolment
  /\ highlightDeleted => (~visibleInSurfaces)

TabletSelectionAndBackOrderSafety ==
  /\ ~selectionLostOnResize
  /\ ~backDismissedOutOfOrder

====
