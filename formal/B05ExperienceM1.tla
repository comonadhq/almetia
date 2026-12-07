--------------------------- MODULE B05ExperienceM1 ---------------------------
EXTENDS Integers

Views == {1, 2}
Pages == 0..2
Tokens == 0..4
EditTargets == {0, 1, 2}
EditSeqs == 0..3

VARIABLES
  activeView,
  latestToken,
  loadedView,
  loadedPage,
  nextCursorView,
  inFlightView,
  inFlightToken,
  inFlightIsAppend,
  captureOpen,
  captureConflict,
  editOpen,
  editTarget,
  editLookupSeq,
  inFlightEditSeq,
  inFlightEditTarget

vars == <<
  activeView,
  latestToken,
  loadedView,
  loadedPage,
  nextCursorView,
  inFlightView,
  inFlightToken,
  inFlightIsAppend,
  captureOpen,
  captureConflict,
  editOpen,
  editTarget,
  editLookupSeq,
  inFlightEditSeq,
  inFlightEditTarget
>>

Init ==
  /\ activeView = 1
  /\ latestToken = 1
  /\ loadedView = 1
  /\ loadedPage = 0
  /\ nextCursorView = 0
  /\ inFlightView = 1
  /\ inFlightToken = 1
  /\ inFlightIsAppend = FALSE
  /\ captureOpen = FALSE
  /\ captureConflict = FALSE
  /\ editOpen = FALSE
  /\ editTarget = 0
  /\ editLookupSeq = 0
  /\ inFlightEditSeq = 0
  /\ inFlightEditTarget = 0

BeginLoadPage1 ==
  /\ inFlightView = 0
  /\ latestToken < 4
  /\ latestToken' = latestToken + 1
  /\ inFlightView' = activeView
  /\ inFlightToken' = latestToken + 1
  /\ inFlightIsAppend' = FALSE
  /\ UNCHANGED <<
       activeView, loadedView, loadedPage, nextCursorView,
       captureOpen, captureConflict, editOpen, editTarget,
       editLookupSeq, inFlightEditSeq, inFlightEditTarget
     >>

BeginLoadMore ==
  /\ inFlightView = 0
  /\ loadedView = activeView
  /\ loadedPage = 1
  /\ nextCursorView = activeView
  /\ latestToken < 4
  /\ latestToken' = latestToken + 1
  /\ inFlightView' = activeView
  /\ inFlightToken' = latestToken + 1
  /\ inFlightIsAppend' = TRUE
  /\ UNCHANGED <<
       activeView, loadedView, loadedPage, nextCursorView,
       captureOpen, captureConflict, editOpen, editTarget,
       editLookupSeq, inFlightEditSeq, inFlightEditTarget
     >>

CompleteLoad ==
  /\ inFlightView # 0
  /\ IF inFlightToken = latestToken /\ inFlightView = activeView
       THEN /\ loadedView' = inFlightView
            /\ loadedPage' = IF inFlightIsAppend THEN 2 ELSE 1
            /\ nextCursorView' = IF inFlightIsAppend THEN 0 ELSE inFlightView
       ELSE /\ UNCHANGED << loadedView, loadedPage, nextCursorView >>
  /\ inFlightView' = 0
  /\ inFlightToken' = 0
  /\ inFlightIsAppend' = FALSE
  /\ UNCHANGED <<
       activeView, latestToken,
       captureOpen, captureConflict, editOpen, editTarget,
       editLookupSeq, inFlightEditSeq, inFlightEditTarget
     >>

SwitchFilter(nextView) ==
  /\ nextView \in Views
  /\ nextView # activeView
  /\ latestToken < 4
  /\ activeView' = nextView
  /\ latestToken' = latestToken + 1
  /\ loadedView' = nextView
  /\ loadedPage' = 0
  /\ nextCursorView' = 0
  /\ UNCHANGED <<
       inFlightView, inFlightToken, inFlightIsAppend,
       captureOpen, captureConflict, editOpen, editTarget,
       editLookupSeq, inFlightEditSeq, inFlightEditTarget
     >>

OpenCapture ==
  /\ ~captureOpen
  /\ ~editOpen
  /\ captureOpen' = TRUE
  /\ captureConflict' = FALSE
  /\ UNCHANGED <<
       activeView, latestToken, loadedView, loadedPage, nextCursorView,
       inFlightView, inFlightToken, inFlightIsAppend,
       editOpen, editTarget, editLookupSeq, inFlightEditSeq, inFlightEditTarget
     >>

CaptureConflict ==
  /\ captureOpen
  /\ ~captureConflict
  /\ captureConflict' = TRUE
  /\ UNCHANGED <<
       activeView, latestToken, loadedView, loadedPage, nextCursorView,
       inFlightView, inFlightToken, inFlightIsAppend,
       captureOpen, editOpen, editTarget, editLookupSeq,
       inFlightEditSeq, inFlightEditTarget
     >>

RecoverConflictToEdit ==
  /\ captureOpen
  /\ captureConflict
  /\ editLookupSeq < 3
  /\ captureOpen' = FALSE
  /\ captureConflict' = FALSE
  /\ editLookupSeq' = editLookupSeq + 1
  /\ inFlightEditSeq' = editLookupSeq + 1
  /\ inFlightEditTarget' = 2
  /\ UNCHANGED <<
       activeView, latestToken, loadedView, loadedPage, nextCursorView,
       inFlightView, inFlightToken, inFlightIsAppend,
       editOpen, editTarget
     >>

OpenOnPageEdit ==
  /\ ~captureOpen
  /\ ~editOpen
  /\ loadedPage > 0
  /\ editLookupSeq < 3
  /\ editLookupSeq' = editLookupSeq + 1
  /\ editOpen' = TRUE
  /\ editTarget' = 1
  /\ UNCHANGED <<
       activeView, latestToken, loadedView, loadedPage, nextCursorView,
       inFlightView, inFlightToken, inFlightIsAppend,
       captureOpen, captureConflict, inFlightEditSeq, inFlightEditTarget
     >>

CompleteEditLookup ==
  /\ inFlightEditTarget # 0
  /\ IF inFlightEditSeq = editLookupSeq /\ ~captureOpen
       THEN /\ editOpen' = TRUE
            /\ editTarget' = inFlightEditTarget
       ELSE /\ UNCHANGED << editOpen, editTarget >>
  /\ inFlightEditSeq' = 0
  /\ inFlightEditTarget' = 0
  /\ UNCHANGED <<
       activeView, latestToken, loadedView, loadedPage, nextCursorView,
       inFlightView, inFlightToken, inFlightIsAppend,
       captureOpen, captureConflict, editLookupSeq
     >>

CloseEdit ==
  /\ editOpen
  /\ editOpen' = FALSE
  /\ editTarget' = 0
  /\ UNCHANGED <<
       activeView, latestToken, loadedView, loadedPage, nextCursorView,
       inFlightView, inFlightToken, inFlightIsAppend,
       captureOpen, captureConflict, editLookupSeq,
       inFlightEditSeq, inFlightEditTarget
     >>

CloseCapture ==
  /\ captureOpen
  /\ captureOpen' = FALSE
  /\ captureConflict' = FALSE
  /\ UNCHANGED <<
       activeView, latestToken, loadedView, loadedPage, nextCursorView,
       inFlightView, inFlightToken, inFlightIsAppend,
       editOpen, editTarget, editLookupSeq,
       inFlightEditSeq, inFlightEditTarget
     >>

Next ==
  \/ BeginLoadPage1
  \/ BeginLoadMore
  \/ CompleteLoad
  \/ \E v \in Views : SwitchFilter(v)
  \/ OpenCapture
  \/ CaptureConflict
  \/ RecoverConflictToEdit
  \/ OpenOnPageEdit
  \/ CompleteEditLookup
  \/ CloseEdit
  \/ CloseCapture

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ activeView \in Views
  /\ latestToken \in Tokens
  /\ loadedView \in Views
  /\ loadedPage \in Pages
  /\ nextCursorView \in {0, 1, 2}
  /\ inFlightView \in {0, 1, 2}
  /\ inFlightToken \in Tokens
  /\ inFlightIsAppend \in BOOLEAN
  /\ captureOpen \in BOOLEAN
  /\ captureConflict \in BOOLEAN
  /\ editOpen \in BOOLEAN
  /\ editTarget \in EditTargets
  /\ editLookupSeq \in EditSeqs
  /\ inFlightEditSeq \in EditSeqs
  /\ inFlightEditTarget \in EditTargets

NoCrossFilterCursorOrItems ==
  /\ (loadedPage > 0 => loadedView = activeView)
  /\ (nextCursorView # 0 => (nextCursorView = activeView /\ loadedView = activeView /\ loadedPage = 1))

CaptureDialogAndEditExclusion ==
  /\ (captureConflict => captureOpen)
  /\ (editOpen => (editTarget # 0 /\ ~captureOpen))

OffPageEditIsolated ==
  (editOpen /\ editTarget = 1) => ~(inFlightEditSeq = editLookupSeq /\ inFlightEditTarget = 2)

=============================================================================
