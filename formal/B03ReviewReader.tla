---- MODULE B03ReviewReader ----
EXTENDS Naturals

VARIABLES
  revealed,
  modalOpen,
  gradeCount,
  gradedUnderModal,
  activeSkipToken,
  toastToken,
  lastSkipped,
  itemSkipped,
  itemCompleted,
  staleUndoApplied,
  reflectPending,
  targetExists,
  hasSourceCitation,
  linkSaved,
  bodyEditPreservedLink,
  reflectionTextLost

vars == <<
  revealed,
  modalOpen,
  gradeCount,
  gradedUnderModal,
  activeSkipToken,
  toastToken,
  lastSkipped,
  itemSkipped,
  itemCompleted,
  staleUndoApplied,
  reflectPending,
  targetExists,
  hasSourceCitation,
  linkSaved,
  bodyEditPreservedLink,
  reflectionTextLost
>>

TypeOK ==
  /\ revealed \in BOOLEAN
  /\ modalOpen \in BOOLEAN
  /\ gradeCount \in 0..2
  /\ gradedUnderModal \in BOOLEAN
  /\ activeSkipToken \in 0..3
  /\ toastToken \in 0..3
  /\ lastSkipped \in BOOLEAN
  /\ itemSkipped \in BOOLEAN
  /\ itemCompleted \in BOOLEAN
  /\ staleUndoApplied \in BOOLEAN
  /\ reflectPending \in BOOLEAN
  /\ targetExists \in BOOLEAN
  /\ hasSourceCitation \in BOOLEAN
  /\ linkSaved \in BOOLEAN
  /\ bodyEditPreservedLink \in BOOLEAN
  /\ reflectionTextLost \in BOOLEAN

Init ==
  /\ revealed = FALSE
  /\ modalOpen = FALSE
  /\ gradeCount = 0
  /\ gradedUnderModal = FALSE
  /\ activeSkipToken = 0
  /\ toastToken = 0
  /\ lastSkipped = FALSE
  /\ itemSkipped = FALSE
  /\ itemCompleted = FALSE
  /\ staleUndoApplied = FALSE
  /\ reflectPending = FALSE
  /\ targetExists = TRUE
  /\ hasSourceCitation = FALSE
  /\ linkSaved = FALSE
  /\ bodyEditPreservedLink = FALSE
  /\ reflectionTextLost = FALSE

ToggleModal ==
  /\ modalOpen' = ~modalOpen
  /\ UNCHANGED <<revealed, gradeCount, gradedUnderModal, activeSkipToken, toastToken, lastSkipped, itemSkipped, itemCompleted, staleUndoApplied, reflectPending, targetExists, hasSourceCitation, linkSaved, bodyEditPreservedLink, reflectionTextLost>>

RevealRecall ==
  /\ ~modalOpen
  /\ ~revealed
  /\ revealed' = TRUE
  /\ UNCHANGED <<modalOpen, gradeCount, gradedUnderModal, activeSkipToken, toastToken, lastSkipped, itemSkipped, itemCompleted, staleUndoApplied, reflectPending, targetExists, hasSourceCitation, linkSaved, bodyEditPreservedLink, reflectionTextLost>>

PressRecallGradeKey ==
  /\ revealed
  /\ ~modalOpen
  /\ gradeCount = 0
  /\ gradeCount' = gradeCount + 1
  /\ gradedUnderModal' = (gradedUnderModal \/ modalOpen)
  /\ UNCHANGED <<revealed, modalOpen, activeSkipToken, toastToken, lastSkipped, itemSkipped, itemCompleted, staleUndoApplied, reflectPending, targetExists, hasSourceCitation, linkSaved, bodyEditPreservedLink, reflectionTextLost>>

SkipCard ==
  /\ ~modalOpen
  /\ ~itemSkipped
  /\ ~itemCompleted
  /\ activeSkipToken < 3
  /\ activeSkipToken' = activeSkipToken + 1
  /\ toastToken' = activeSkipToken + 1
  /\ lastSkipped' = TRUE
  /\ itemSkipped' = TRUE
  /\ UNCHANGED <<revealed, modalOpen, gradeCount, gradedUnderModal, itemCompleted, staleUndoApplied, reflectPending, targetExists, hasSourceCitation, linkSaved, bodyEditPreservedLink, reflectionTextLost>>

ResetOrCompleteSession ==
  /\ activeSkipToken < 3
  /\ activeSkipToken' = activeSkipToken + 1
  /\ lastSkipped' = FALSE
  /\ itemCompleted' = TRUE
  /\ UNCHANGED <<revealed, modalOpen, gradeCount, gradedUnderModal, toastToken, itemSkipped, staleUndoApplied, reflectPending, targetExists, hasSourceCitation, linkSaved, bodyEditPreservedLink, reflectionTextLost>>

ClickUndoSkip ==
  /\ toastToken > 0
  /\ IF lastSkipped /\ toastToken = activeSkipToken /\ ~itemCompleted
     THEN /\ itemSkipped' = FALSE
          /\ lastSkipped' = FALSE
          /\ staleUndoApplied' = (staleUndoApplied \/ ~lastSkipped \/ toastToken /= activeSkipToken \/ itemCompleted)
     ELSE /\ itemSkipped' = itemSkipped
          /\ lastSkipped' = lastSkipped
          /\ staleUndoApplied' = staleUndoApplied
  /\ UNCHANGED <<revealed, modalOpen, gradeCount, gradedUnderModal, activeSkipToken, toastToken, itemCompleted, reflectPending, targetExists, hasSourceCitation, linkSaved, bodyEditPreservedLink, reflectionTextLost>>

QueueReflectDraft ==
  /\ ~reflectPending
  /\ reflectPending' = TRUE
  /\ hasSourceCitation' = TRUE
  /\ UNCHANGED <<revealed, modalOpen, gradeCount, gradedUnderModal, activeSkipToken, toastToken, lastSkipped, itemSkipped, itemCompleted, staleUndoApplied, targetExists, linkSaved, bodyEditPreservedLink, reflectionTextLost>>

DeleteSourceHighlight ==
  /\ targetExists
  /\ targetExists' = FALSE
  /\ UNCHANGED <<revealed, modalOpen, gradeCount, gradedUnderModal, activeSkipToken, toastToken, lastSkipped, itemSkipped, itemCompleted, staleUndoApplied, reflectPending, hasSourceCitation, linkSaved, bodyEditPreservedLink, reflectionTextLost>>

FlushReflectDraft ==
  /\ reflectPending
  /\ reflectPending' = FALSE
  /\ IF targetExists
     THEN /\ linkSaved' = TRUE
          /\ bodyEditPreservedLink' = hasSourceCitation
          /\ reflectionTextLost' = FALSE
     ELSE /\ linkSaved' = FALSE
          /\ bodyEditPreservedLink' = bodyEditPreservedLink
          /\ reflectionTextLost' = FALSE
  /\ UNCHANGED <<revealed, modalOpen, gradeCount, gradedUnderModal, activeSkipToken, toastToken, lastSkipped, itemSkipped, itemCompleted, staleUndoApplied, targetExists, hasSourceCitation>>

Next ==
  \/ ToggleModal
  \/ RevealRecall
  \/ PressRecallGradeKey
  \/ SkipCard
  \/ ResetOrCompleteSession
  \/ ClickUndoSkip
  \/ QueueReflectDraft
  \/ DeleteSourceHighlight
  \/ FlushReflectDraft

Spec == Init /\ [][Next]_vars

SingleGradeAndModalPause ==
  /\ gradeCount <= 1
  /\ (gradeCount > 0 => revealed)
  /\ ~gradedUnderModal

SkipUndoInvalidatedAndCountsExact ==
  ~staleUndoApplied

ReflectTextPreservedAcrossTargetDelete ==
  /\ ~reflectionTextLost
  /\ (linkSaved => bodyEditPreservedLink)
====
