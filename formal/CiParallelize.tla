---- MODULE CiParallelize ----
EXTENDS Naturals

Events == {"pull_request", "merge_group", "main"}
States == {"pending", "running", "cancelled", "passed"}

VARIABLES
  eventKind,
  staticState,
  typecheckState,
  unitState,
  dbState,
  uiState,
  buildState,
  proofState,
  rollupState

vars == <<eventKind, staticState, typecheckState, unitState, dbState, uiState, buildState, proofState, rollupState>>

Init ==
  /\ eventKind \in Events
  /\ staticState = "running"
  /\ typecheckState = "running"
  /\ unitState = "running"
  /\ dbState = "running"
  /\ uiState = "running"
  /\ buildState = "running"
  /\ proofState = "running"
  /\ rollupState = "pending"

CancelSupersededPr ==
  /\ eventKind = "pull_request"
  /\ rollupState = "pending"
  /\ staticState' = "cancelled"
  /\ typecheckState' = "cancelled"
  /\ unitState' = "cancelled"
  /\ dbState' = "cancelled"
  /\ uiState' = "cancelled"
  /\ buildState' = "cancelled"
  /\ proofState' = "cancelled"
  /\ rollupState' = "cancelled"
  /\ UNCHANGED eventKind

PassAllParallelJobs ==
  /\ rollupState = "pending"
  /\ staticState' = "passed"
  /\ typecheckState' = "passed"
  /\ unitState' = "passed"
  /\ dbState' = "passed"
  /\ uiState' = "passed"
  /\ buildState' = "passed"
  /\ proofState' = "passed"
  /\ UNCHANGED <<eventKind, rollupState>>

PassRollup ==
  /\ rollupState = "pending"
  /\ staticState = "passed"
  /\ typecheckState = "passed"
  /\ unitState = "passed"
  /\ dbState = "passed"
  /\ uiState = "passed"
  /\ buildState = "passed"
  /\ proofState = "passed"
  /\ rollupState' = "passed"
  /\ UNCHANGED <<eventKind, staticState, typecheckState, unitState, dbState, uiState, buildState, proofState>>

Done ==
  /\ rollupState \in {"cancelled", "passed"}
  /\ UNCHANGED vars

Next ==
  \/ CancelSupersededPr
  \/ PassAllParallelJobs
  \/ PassRollup
  \/ Done

ProgressAction ==
  \/ PassAllParallelJobs
  \/ PassRollup

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ eventKind \in Events
  /\ staticState \in States
  /\ typecheckState \in States
  /\ unitState \in States
  /\ dbState \in States
  /\ uiState \in States
  /\ buildState \in States
  /\ proofState \in States
  /\ rollupState \in States

ProtectedRunsNeverCancel ==
  (eventKind \in {"merge_group", "main"}) => (rollupState /= "cancelled")

RollupRequiresAllParallelJobs ==
  (rollupState = "passed") =>
    (staticState = "passed" /\ typecheckState = "passed" /\ unitState = "passed" /\
     dbState = "passed" /\ uiState = "passed" /\ buildState = "passed" /\ proofState = "passed")

EventuallySettled ==
  <>[] (rollupState \in {"cancelled", "passed"})

====
