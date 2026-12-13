---- MODULE CiFlakeGuards ----
EXTENDS Naturals

VARIABLES
  jobStatus,
  jobConclusion,
  validTimestamps,
  overBudget,
  budgetOutcome,
  readerMounted,
  docFetched,
  projectsStarted,
  domCommitted,
  hotkeysBound,
  keyPressed,
  keyHandled

vars == <<
  jobStatus,
  jobConclusion,
  validTimestamps,
  overBudget,
  budgetOutcome,
  readerMounted,
  docFetched,
  projectsStarted,
  domCommitted,
  hotkeysBound,
  keyPressed,
  keyHandled
>>

JobStatuses == {"completed", "in_progress", "queued"}
JobConclusions == {"none", "success", "skipped"}
BudgetOutcomes == {"pending", "pass", "violation", "missing"}

Init ==
  /\ jobStatus \in JobStatuses
  /\ jobConclusion \in JobConclusions
  /\ validTimestamps \in BOOLEAN
  /\ overBudget \in BOOLEAN
  /\ budgetOutcome = "pending"
  /\ readerMounted = FALSE
  /\ docFetched = FALSE
  /\ projectsStarted = FALSE
  /\ domCommitted = FALSE
  /\ hotkeysBound = FALSE
  /\ keyPressed = FALSE
  /\ keyHandled = FALSE

TypeOK ==
  /\ jobStatus \in JobStatuses
  /\ jobConclusion \in JobConclusions
  /\ validTimestamps \in BOOLEAN
  /\ overBudget \in BOOLEAN
  /\ budgetOutcome \in BudgetOutcomes
  /\ readerMounted \in BOOLEAN
  /\ docFetched \in BOOLEAN
  /\ projectsStarted \in BOOLEAN
  /\ domCommitted \in BOOLEAN
  /\ hotkeysBound \in BOOLEAN
  /\ keyPressed \in BOOLEAN
  /\ keyHandled \in BOOLEAN

EvaluateJobBudget ==
  /\ budgetOutcome = "pending"
  /\ LET jobCompleted ==
           jobStatus = "completed"
             \/ (jobStatus = "in_progress" /\ jobConclusion /= "none" /\ validTimestamps)
     IN budgetOutcome' =
          IF ~jobCompleted THEN "missing"
          ELSE IF jobConclusion = "skipped" THEN "pass"
          ELSE IF overBudget THEN "violation"
          ELSE "pass"
  /\ UNCHANGED <<
       jobStatus, jobConclusion, validTimestamps, overBudget,
       readerMounted, docFetched, projectsStarted,
       domCommitted, hotkeysBound, keyPressed, keyHandled
     >>

MountReader ==
  /\ ~readerMounted
  /\ readerMounted' = TRUE
  /\ projectsStarted' = TRUE
  /\ UNCHANGED <<
       jobStatus, jobConclusion, validTimestamps, overBudget, budgetOutcome,
       docFetched, domCommitted, hotkeysBound, keyPressed, keyHandled
     >>

ResolveReaderDocument ==
  /\ readerMounted
  /\ ~docFetched
  /\ docFetched' = TRUE
  /\ UNCHANGED <<
       jobStatus, jobConclusion, validTimestamps, overBudget, budgetOutcome,
       readerMounted, projectsStarted, domCommitted, hotkeysBound, keyPressed, keyHandled
     >>

CommitDomWithLayoutEffect ==
  /\ ~domCommitted
  /\ domCommitted' = TRUE
  /\ hotkeysBound' = TRUE
  /\ UNCHANGED <<
       jobStatus, jobConclusion, validTimestamps, overBudget, budgetOutcome,
       readerMounted, docFetched, projectsStarted, keyPressed, keyHandled
     >>

PressHotkeyAfterCommit ==
  /\ domCommitted
  /\ ~keyPressed
  /\ keyPressed' = TRUE
  /\ keyHandled' = hotkeysBound
  /\ UNCHANGED <<
       jobStatus, jobConclusion, validTimestamps, overBudget, budgetOutcome,
       readerMounted, docFetched, projectsStarted, domCommitted, hotkeysBound
     >>

Done ==
  /\ budgetOutcome /= "pending"
  /\ docFetched
  /\ keyPressed
  /\ UNCHANGED vars

Next ==
  \/ EvaluateJobBudget
  \/ MountReader
  \/ ResolveReaderDocument
  \/ CommitDomWithLayoutEffect
  \/ PressHotkeyAfterCommit
  \/ Done

Spec == Init /\ [][Next]_vars

BudgetVerdictExact ==
  budgetOutcome /= "pending" =>
    /\ ((jobStatus = "in_progress" /\ jobConclusion = "success" /\ validTimestamps /\ ~overBudget)
          => budgetOutcome = "pass")
    /\ ((jobStatus = "in_progress" /\ jobConclusion = "success" /\ validTimestamps /\ overBudget)
          => budgetOutcome = "violation")
    /\ ((jobStatus = "in_progress" /\ (jobConclusion = "none" \/ ~validTimestamps))
          => budgetOutcome = "missing")
    /\ (jobStatus = "queued" => budgetOutcome = "missing")

ProjectsNotBlockedOnDoc ==
  readerMounted => projectsStarted

CommittedDomHasHotkeysBound ==
  /\ (domCommitted => hotkeysBound)
  /\ (keyPressed => keyHandled)

====
