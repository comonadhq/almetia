---- MODULE CiEvidenceLog ----
EXTENDS Naturals

VARIABLES daysLogged, hasProtectedRule, candidateIsPureChangeDetector, deleted

vars == <<daysLogged, hasProtectedRule, candidateIsPureChangeDetector, deleted>>

TypeOK ==
  /\ daysLogged \in 0..14
  /\ hasProtectedRule \in BOOLEAN
  /\ candidateIsPureChangeDetector \in BOOLEAN
  /\ deleted \in BOOLEAN

Init ==
  /\ daysLogged = 0
  /\ hasProtectedRule = TRUE
  /\ candidateIsPureChangeDetector \in BOOLEAN
  /\ deleted = FALSE

LogDay ==
  /\ daysLogged < 14
  /\ daysLogged' = daysLogged + 1
  /\ UNCHANGED <<hasProtectedRule, candidateIsPureChangeDetector, deleted>>

DeleteAfterTwoWeeks ==
  /\ daysLogged = 14
  /\ hasProtectedRule = TRUE
  /\ candidateIsPureChangeDetector = TRUE
  /\ deleted = FALSE
  /\ deleted' = TRUE
  /\ UNCHANGED <<daysLogged, hasProtectedRule, candidateIsPureChangeDetector>>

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
  deleted => (daysLogged = 14 /\ hasProtectedRule /\ candidateIsPureChangeDetector)

EventuallyTwoWeeksLogged == <>(daysLogged = 14)

====
