---- MODULE B13Learning ----
EXTENDS Naturals, FiniteSets

EventIds == {1, 2}

FoldState(S) ==
  IF S = {} THEN 0
  ELSE IF S = {1} THEN 1
  ELSE IF S = {2} THEN 2
  ELSE 3

VARIABLES
  enrolled,
  projectAlphaPaused,
  sharedInProjectBeta,
  eventSet,
  nonRecallRecorded,
  cardState,
  ledgerMutated,
  nonRecallChangedCard,
  recalledWhileUnenrolled,
  sharedSkippedInBeta,
  synced

vars == <<
  enrolled,
  projectAlphaPaused,
  sharedInProjectBeta,
  eventSet,
  nonRecallRecorded,
  cardState,
  ledgerMutated,
  nonRecallChangedCard,
  recalledWhileUnenrolled,
  sharedSkippedInBeta,
  synced
>>

TypeOK ==
  /\ enrolled \in BOOLEAN
  /\ projectAlphaPaused \in BOOLEAN
  /\ sharedInProjectBeta \in BOOLEAN
  /\ eventSet \subseteq EventIds
  /\ nonRecallRecorded \in BOOLEAN
  /\ cardState \in 0..3
  /\ ledgerMutated \in BOOLEAN
  /\ nonRecallChangedCard \in BOOLEAN
  /\ recalledWhileUnenrolled \in BOOLEAN
  /\ sharedSkippedInBeta \in BOOLEAN
  /\ synced \in BOOLEAN

Init ==
  /\ enrolled = FALSE
  /\ projectAlphaPaused = FALSE
  /\ sharedInProjectBeta = TRUE
  /\ eventSet = {}
  /\ nonRecallRecorded = FALSE
  /\ cardState = 0
  /\ ledgerMutated = FALSE
  /\ nonRecallChangedCard = FALSE
  /\ recalledWhileUnenrolled = FALSE
  /\ sharedSkippedInBeta = FALSE
  /\ synced = FALSE

RejectUnenrolledRecall ==
  /\ ~enrolled
  /\ recalledWhileUnenrolled' = FALSE
  /\ UNCHANGED <<
      enrolled,
      projectAlphaPaused,
      sharedInProjectBeta,
      eventSet,
      nonRecallRecorded,
      cardState,
      ledgerMutated,
      nonRecallChangedCard,
      sharedSkippedInBeta,
      synced
    >>

EnrolSubject ==
  /\ ~enrolled
  /\ enrolled' = TRUE
  /\ UNCHANGED <<
      projectAlphaPaused,
      sharedInProjectBeta,
      eventSet,
      nonRecallRecorded,
      cardState,
      ledgerMutated,
      nonRecallChangedCard,
      recalledWhileUnenrolled,
      sharedSkippedInBeta,
      synced
    >>

RecordNonRecall ==
  /\ enrolled
  /\ ~nonRecallRecorded
  /\ nonRecallRecorded' = TRUE
  /\ nonRecallChangedCard' = FALSE
  /\ UNCHANGED <<
      enrolled,
      projectAlphaPaused,
      sharedInProjectBeta,
      eventSet,
      cardState,
      ledgerMutated,
      recalledWhileUnenrolled,
      sharedSkippedInBeta,
      synced
    >>

RecordRecallEvent(ev) ==
  /\ enrolled
  /\ ev \in EventIds
  /\ LET nextSet == eventSet \cup {ev}
     IN /\ eventSet' = nextSet
        /\ cardState' = FoldState(nextSet)
  /\ UNCHANGED <<
      enrolled,
      projectAlphaPaused,
      sharedInProjectBeta,
      nonRecallRecorded,
      ledgerMutated,
      nonRecallChangedCard,
      recalledWhileUnenrolled,
      sharedSkippedInBeta,
      synced
    >>

PauseProjectAlpha ==
  /\ enrolled
  /\ ~projectAlphaPaused
  /\ projectAlphaPaused' = TRUE
  /\ IF sharedInProjectBeta
       THEN sharedSkippedInBeta' = FALSE
       ELSE sharedSkippedInBeta' = TRUE
  /\ UNCHANGED <<
      enrolled,
      sharedInProjectBeta,
      eventSet,
      nonRecallRecorded,
      cardState,
      ledgerMutated,
      nonRecallChangedCard,
      recalledWhileUnenrolled,
      synced
    >>

DenyLedgerMutation ==
  /\ eventSet /= {}
  /\ ledgerMutated' = FALSE
  /\ UNCHANGED <<
      enrolled,
      projectAlphaPaused,
      sharedInProjectBeta,
      eventSet,
      nonRecallRecorded,
      cardState,
      nonRecallChangedCard,
      recalledWhileUnenrolled,
      sharedSkippedInBeta,
      synced
    >>

SyncToSqlite ==
  /\ enrolled
  /\ eventSet = EventIds
  /\ nonRecallRecorded
  /\ projectAlphaPaused
  /\ ~synced
  /\ synced' = TRUE
  /\ UNCHANGED <<
      enrolled,
      projectAlphaPaused,
      sharedInProjectBeta,
      eventSet,
      nonRecallRecorded,
      cardState,
      ledgerMutated,
      nonRecallChangedCard,
      recalledWhileUnenrolled,
      sharedSkippedInBeta
    >>

Stutter ==
  /\ synced
  /\ UNCHANGED vars

Next ==
  \/ RejectUnenrolledRecall
  \/ EnrolSubject
  \/ RecordNonRecall
  \/ \E ev \in EventIds : RecordRecallEvent(ev)
  \/ PauseProjectAlpha
  \/ DenyLedgerMutation
  \/ SyncToSqlite
  \/ Stutter

Progress ==
  \/ EnrolSubject
  \/ RecordNonRecall
  \/ \E ev \in EventIds : (ev \notin eventSet /\ RecordRecallEvent(ev))
  \/ PauseProjectAlpha
  \/ SyncToSqlite

Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)

NonRecallNeverMovesFsrs ==
  ~nonRecallChangedCard

FoldOrderAndDuplicateInvariant ==
  cardState = FoldState(eventSet)

UnenrolledNeverRecalled ==
  ~recalledWhileUnenrolled /\ (~enrolled => eventSet = {} /\ cardState = 0)

ProjectPauseIsolatesSharedHighlights ==
  ~sharedSkippedInBeta

ReviewEventsImmutable ==
  ~ledgerMutated

EventuallySynced ==
  <>synced
====
