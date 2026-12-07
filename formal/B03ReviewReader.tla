---- MODULE B03ReviewReader ----
EXTENDS Naturals

VARIABLES
  revealed,
  modalOpen,
  submitting,
  cardCompleted,
  activeInFlight,
  completedGrades,
  activeSkipToken,
  toastToken,
  lastSkipped,
  rediscoverSkipped,
  rediscoverCompleted,
  skippedAtCompletion,
  recallRem,
  reflectRem,
  draftKind,
  sourceExists,
  otherRefExists,
  flushStage,
  savedWithSourceLink,
  savedWithOtherRef,
  savedTextIntact

vars == <<
  revealed,
  modalOpen,
  submitting,
  cardCompleted,
  activeInFlight,
  completedGrades,
  activeSkipToken,
  toastToken,
  lastSkipped,
  rediscoverSkipped,
  rediscoverCompleted,
  skippedAtCompletion,
  recallRem,
  reflectRem,
  draftKind,
  sourceExists,
  otherRefExists,
  flushStage,
  savedWithSourceLink,
  savedWithOtherRef,
  savedTextIntact
>>

RediscoverRemaining ==
  IF rediscoverSkipped \/ rediscoverCompleted THEN 0 ELSE 1

TotalRemaining ==
  RediscoverRemaining + recallRem + reflectRem

TypeOK ==
  /\ revealed \in BOOLEAN
  /\ modalOpen \in BOOLEAN
  /\ submitting \in BOOLEAN
  /\ cardCompleted \in BOOLEAN
  /\ activeInFlight \in 0..2
  /\ completedGrades \in 0..2
  /\ activeSkipToken \in 0..3
  /\ toastToken \in 0..3
  /\ lastSkipped \in BOOLEAN
  /\ rediscoverSkipped \in BOOLEAN
  /\ rediscoverCompleted \in BOOLEAN
  /\ skippedAtCompletion \in BOOLEAN
  /\ recallRem \in 0..1
  /\ reflectRem \in 0..1
  /\ draftKind \in {"none", "reflect", "existing_note"}
  /\ sourceExists \in BOOLEAN
  /\ otherRefExists \in BOOLEAN
  /\ flushStage \in {
      "idle",
      "initial",
      "stripped_source",
      "stripped_non_source",
      "stripped_all",
      "saved",
      "error"
    }
  /\ savedWithSourceLink \in BOOLEAN
  /\ savedWithOtherRef \in BOOLEAN
  /\ savedTextIntact \in BOOLEAN

Init ==
  /\ revealed = FALSE
  /\ modalOpen = FALSE
  /\ submitting = FALSE
  /\ cardCompleted = FALSE
  /\ activeInFlight = 0
  /\ completedGrades = 0
  /\ activeSkipToken = 0
  /\ toastToken = 0
  /\ lastSkipped = FALSE
  /\ rediscoverSkipped = FALSE
  /\ rediscoverCompleted = FALSE
  /\ skippedAtCompletion = FALSE
  /\ recallRem = 1
  /\ reflectRem = 1
  /\ draftKind = "none"
  /\ sourceExists = TRUE
  /\ otherRefExists = TRUE
  /\ flushStage = "idle"
  /\ savedWithSourceLink = FALSE
  /\ savedWithOtherRef = FALSE
  /\ savedTextIntact = FALSE

ToggleModal ==
  /\ modalOpen' = ~modalOpen
  /\ UNCHANGED <<
      revealed, submitting, cardCompleted, activeInFlight, completedGrades,
      activeSkipToken, toastToken, lastSkipped, rediscoverSkipped,
      rediscoverCompleted, skippedAtCompletion, recallRem, reflectRem,
      draftKind, sourceExists, otherRefExists, flushStage,
      savedWithSourceLink, savedWithOtherRef, savedTextIntact
    >>

RevealRecall ==
  /\ ~modalOpen
  /\ ~revealed
  /\ revealed' = TRUE
  /\ UNCHANGED <<
      modalOpen, submitting, cardCompleted, activeInFlight, completedGrades,
      activeSkipToken, toastToken, lastSkipped, rediscoverSkipped,
      rediscoverCompleted, skippedAtCompletion, recallRem, reflectRem,
      draftKind, sourceExists, otherRefExists, flushStage,
      savedWithSourceLink, savedWithOtherRef, savedTextIntact
    >>

PressRecallGradeKey ==
  /\ revealed
  /\ ~modalOpen
  /\ ~submitting
  /\ ~cardCompleted
  /\ activeInFlight < 2
  /\ submitting' = TRUE
  /\ activeInFlight' = activeInFlight + 1
  /\ UNCHANGED <<
      revealed, modalOpen, cardCompleted, completedGrades,
      activeSkipToken, toastToken, lastSkipped, rediscoverSkipped,
      rediscoverCompleted, skippedAtCompletion, recallRem, reflectRem,
      draftKind, sourceExists, otherRefExists, flushStage,
      savedWithSourceLink, savedWithOtherRef, savedTextIntact
    >>

FinishRecallGrade ==
  /\ submitting
  /\ activeInFlight > 0
  /\ completedGrades < 2
  /\ submitting' = FALSE
  /\ activeInFlight' = activeInFlight - 1
  /\ cardCompleted' = TRUE
  /\ completedGrades' = completedGrades + 1
  /\ recallRem' = 0
  /\ UNCHANGED <<
      revealed, modalOpen, activeSkipToken, toastToken, lastSkipped,
      rediscoverSkipped, rediscoverCompleted, skippedAtCompletion,
      reflectRem, draftKind, sourceExists, otherRefExists, flushStage,
      savedWithSourceLink, savedWithOtherRef, savedTextIntact
    >>

SkipCard ==
  /\ ~modalOpen
  /\ ~rediscoverSkipped
  /\ ~rediscoverCompleted
  /\ activeSkipToken < 3
  /\ activeSkipToken' = activeSkipToken + 1
  /\ toastToken' = activeSkipToken + 1
  /\ lastSkipped' = TRUE
  /\ rediscoverSkipped' = TRUE
  /\ UNCHANGED <<
      revealed, modalOpen, submitting, cardCompleted, activeInFlight,
      completedGrades, rediscoverCompleted, skippedAtCompletion,
      recallRem, reflectRem, draftKind, sourceExists, otherRefExists,
      flushStage, savedWithSourceLink, savedWithOtherRef, savedTextIntact
    >>

ResetOrCompleteSession ==
  /\ ~rediscoverCompleted
  /\ activeSkipToken < 3
  /\ activeSkipToken' = activeSkipToken + 1
  /\ lastSkipped' = FALSE
  /\ rediscoverCompleted' = TRUE
  /\ skippedAtCompletion' = rediscoverSkipped
  /\ UNCHANGED <<
      revealed, modalOpen, submitting, cardCompleted, activeInFlight,
      completedGrades, toastToken, rediscoverSkipped, recallRem, reflectRem,
      draftKind, sourceExists, otherRefExists, flushStage,
      savedWithSourceLink, savedWithOtherRef, savedTextIntact
    >>

ClickUndoSkip ==
  /\ toastToken > 0
  /\ IF lastSkipped /\ toastToken = activeSkipToken /\ ~rediscoverCompleted
     THEN /\ rediscoverSkipped' = FALSE
          /\ lastSkipped' = FALSE
     ELSE /\ rediscoverSkipped' = rediscoverSkipped
          /\ lastSkipped' = lastSkipped
  /\ UNCHANGED <<
      revealed, modalOpen, submitting, cardCompleted, activeInFlight,
      completedGrades, activeSkipToken, toastToken, rediscoverCompleted,
      skippedAtCompletion, recallRem, reflectRem, draftKind, sourceExists,
      otherRefExists, flushStage, savedWithSourceLink, savedWithOtherRef,
      savedTextIntact
    >>

EnqueueDraft(kind) ==
  /\ draftKind = "none"
  /\ flushStage = "idle"
  /\ draftKind' = kind
  /\ flushStage' = "initial"
  /\ UNCHANGED <<
      revealed, modalOpen, submitting, cardCompleted, activeInFlight,
      completedGrades, activeSkipToken, toastToken, lastSkipped,
      rediscoverSkipped, rediscoverCompleted, skippedAtCompletion,
      recallRem, reflectRem, sourceExists, otherRefExists,
      savedWithSourceLink, savedWithOtherRef, savedTextIntact
    >>

DeleteSourceTarget ==
  /\ sourceExists
  /\ flushStage \in {"idle", "initial"}
  /\ sourceExists' = FALSE
  /\ UNCHANGED <<
      revealed, modalOpen, submitting, cardCompleted, activeInFlight,
      completedGrades, activeSkipToken, toastToken, lastSkipped,
      rediscoverSkipped, rediscoverCompleted, skippedAtCompletion,
      recallRem, reflectRem, draftKind, otherRefExists, flushStage,
      savedWithSourceLink, savedWithOtherRef, savedTextIntact
    >>

DeleteOtherTarget ==
  /\ otherRefExists
  /\ flushStage \in {"idle", "initial"}
  /\ otherRefExists' = FALSE
  /\ UNCHANGED <<
      revealed, modalOpen, submitting, cardCompleted, activeInFlight,
      completedGrades, activeSkipToken, toastToken, lastSkipped,
      rediscoverSkipped, rediscoverCompleted, skippedAtCompletion,
      recallRem, reflectRem, draftKind, sourceExists, flushStage,
      savedWithSourceLink, savedWithOtherRef, savedTextIntact
    >>

FlushReflectDraft ==
  /\ flushStage \in {"initial", "stripped_source", "stripped_non_source", "stripped_all"}
  /\ CASE flushStage = "initial" ->
       IF sourceExists /\ otherRefExists
       THEN /\ flushStage' = "saved"
            /\ savedWithSourceLink' = TRUE
            /\ savedWithOtherRef' = TRUE
            /\ savedTextIntact' = TRUE
            /\ reflectRem' = IF draftKind = "reflect" THEN 0 ELSE reflectRem
       ELSE IF draftKind = "existing_note"
            THEN /\ flushStage' = "error"
                 /\ UNCHANGED <<savedWithSourceLink, savedWithOtherRef, savedTextIntact, reflectRem>>
            ELSE /\ flushStage' = "stripped_source"
                 /\ UNCHANGED <<savedWithSourceLink, savedWithOtherRef, savedTextIntact, reflectRem>>
     [] flushStage = "stripped_source" ->
       IF otherRefExists
       THEN /\ flushStage' = "saved"
            /\ savedWithSourceLink' = FALSE
            /\ savedWithOtherRef' = TRUE
            /\ savedTextIntact' = TRUE
            /\ reflectRem' = 0
       ELSE /\ flushStage' = "stripped_non_source"
            /\ UNCHANGED <<savedWithSourceLink, savedWithOtherRef, savedTextIntact, reflectRem>>
     [] flushStage = "stripped_non_source" ->
       IF sourceExists
       THEN /\ flushStage' = "saved"
            /\ savedWithSourceLink' = TRUE
            /\ savedWithOtherRef' = FALSE
            /\ savedTextIntact' = TRUE
            /\ reflectRem' = 0
       ELSE /\ flushStage' = "stripped_all"
            /\ UNCHANGED <<savedWithSourceLink, savedWithOtherRef, savedTextIntact, reflectRem>>
     [] flushStage = "stripped_all" ->
       /\ flushStage' = "saved"
       /\ savedWithSourceLink' = FALSE
       /\ savedWithOtherRef' = FALSE
       /\ savedTextIntact' = TRUE
       /\ reflectRem' = 0
  /\ UNCHANGED <<
      revealed, modalOpen, submitting, cardCompleted, activeInFlight,
      completedGrades, activeSkipToken, toastToken, lastSkipped,
      rediscoverSkipped, rediscoverCompleted, skippedAtCompletion,
      recallRem, draftKind, sourceExists, otherRefExists
    >>

Next ==
  \/ ToggleModal
  \/ RevealRecall
  \/ PressRecallGradeKey
  \/ FinishRecallGrade
  \/ SkipCard
  \/ ResetOrCompleteSession
  \/ ClickUndoSkip
  \/ EnqueueDraft("reflect")
  \/ EnqueueDraft("existing_note")
  \/ DeleteSourceTarget
  \/ DeleteOtherTarget
  \/ FlushReflectDraft

Spec == Init /\ [][Next]_vars

SingleGradeAndModalPause ==
  /\ activeInFlight <= 1
  /\ completedGrades <= 1
  /\ (activeInFlight + completedGrades <= 1)
  /\ ((activeInFlight > 0 \/ completedGrades > 0) => revealed)

SkipUndoInvalidatedAndCountsExact ==
  /\ (rediscoverCompleted => (rediscoverSkipped = skippedAtCompletion))
  /\ (TotalRemaining = RediscoverRemaining + recallRem + reflectRem)
  /\ (rediscoverSkipped => RediscoverRemaining = 0)
  /\ (~rediscoverSkipped /\ ~rediscoverCompleted => RediscoverRemaining = 1)

ReflectTextPreservedAcrossTargetDelete ==
  /\ (draftKind = "existing_note" /\ flushStage = "saved" => (savedWithSourceLink /\ savedWithOtherRef))
  /\ (draftKind = "existing_note" => flushStage \notin {"stripped_source", "stripped_non_source", "stripped_all"})
  /\ (draftKind = "reflect" => flushStage /= "error")
  /\ (flushStage = "saved" => savedTextIntact)
  /\ (draftKind = "reflect" /\ flushStage = "saved" /\ sourceExists /\ ~otherRefExists => savedWithSourceLink)
  /\ (draftKind = "reflect" /\ flushStage = "saved" /\ ~sourceExists /\ otherRefExists => savedWithOtherRef)
====
