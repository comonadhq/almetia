---- MODULE CiBudgets ----
EXTENDS Naturals

VARIABLES overrunPresent, evaluated, verdict

vars == <<overrunPresent, evaluated, verdict>>

TypeOK ==
  /\ overrunPresent \in BOOLEAN
  /\ evaluated \in BOOLEAN
  /\ verdict \in {"pending", "pass", "fail"}

Init ==
  /\ overrunPresent \in BOOLEAN
  /\ evaluated = FALSE
  /\ verdict = "pending"

PassWithinBudget ==
  /\ evaluated = FALSE
  /\ overrunPresent = FALSE
  /\ evaluated' = TRUE
  /\ verdict' = "pass"
  /\ UNCHANGED overrunPresent

FailOnOverrun ==
  /\ evaluated = FALSE
  /\ overrunPresent = TRUE
  /\ evaluated' = TRUE
  /\ verdict' = "fail"
  /\ UNCHANGED overrunPresent

Done ==
  /\ evaluated = TRUE
  /\ UNCHANGED vars

ProgressAction ==
  \/ PassWithinBudget
  \/ FailOnOverrun

Next ==
  \/ ProgressAction
  \/ Done

Spec == Init /\ [][Next]_vars /\ WF_vars(ProgressAction)

OverrunNeverPasses ==
  (verdict = "pass") => (overrunPresent = FALSE)

EventuallyEvaluated == <>(evaluated = TRUE)

====
