---- MODULE CiEvidenceLog ----
EXTENDS Naturals

VARIABLES daysLogged, candidateIsProtected, candidateIsPureChangeDetector, deleted

vars == <<daysLogged, candidateIsProtected, candidateIsPureChangeDetector, deleted>>

TypeOK ==
  /\ daysLogged \in 0..14
  /\ candidateIsProtected \in BOOLEAN
  /\ candidateIsPureChangeDetector \in BOOLEAN
  /\ deleted \in BOOLEAN

Init ==
  /\ daysLogged = 0
  /\ candidateIsProtected \in BOOLEAN
  /\ candidateIsPureChangeDetector \in BOOLEAN
  /\ deleted = FALSE

LogDay ==
  /\ daysLogged < 14
  /\ daysLogged' = daysLogged + 1
  /\ UNCHANGED <<candidateIsProtected, candidateIsPureChangeDetector, deleted>>

DeleteAfterTwoWeeks ==
  /\ daysLogged = 14
  /\ candidateIsProtected = FALSE
  /\ candidateIsPureChangeDetector = TRUE
  /\ deleted = FALSE
  /\ deleted' = TRUE
  /\ UNCHANGED <<daysLogged, candidateIsProtected, candidateIsPureChangeDetector>>

Done ==
  /\ daysLogged = 14
  /\ UNCHANGED vars

ProgressAction ==
  \/ LogDay
  \/ DeleteAfterTwoWeeks

Next ==
  \/ ProgressAction
  \/ Done

Spec == Init /\ [][Next]_vars /\ WF_vars(ProgressAction)

NeverDeletesEarlyOrProtected ==
  deleted => (daysLogged = 14 /\ candidateIsProtected = FALSE /\ candidateIsPureChangeDetector)

EventuallyTwoWeeksLogged == <>(daysLogged = 14)

====
