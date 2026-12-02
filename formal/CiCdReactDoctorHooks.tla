---- MODULE CiCdReactDoctorHooks ----
EXTENDS Naturals

VARIABLES hookStage, formatOk, oxlintOk, reactDoctorOk, cdReactDoctorOk

vars == <<hookStage, formatOk, oxlintOk, reactDoctorOk, cdReactDoctorOk>>

Init ==
  /\ hookStage = "idle"
  /\ formatOk = FALSE
  /\ oxlintOk = FALSE
  /\ reactDoctorOk = FALSE
  /\ cdReactDoctorOk = FALSE

RunPreCommit ==
  /\ hookStage = "idle"
  /\ hookStage' = "pre_commit_ok"
  /\ formatOk' = TRUE
  /\ oxlintOk' = TRUE
  /\ reactDoctorOk' = TRUE
  /\ UNCHANGED cdReactDoctorOk

RunProductionGate ==
  /\ hookStage = "pre_commit_ok"
  /\ hookStage' = "cd_ready"
  /\ cdReactDoctorOk' = TRUE
  /\ UNCHANGED <<formatOk, oxlintOk, reactDoctorOk>>

Done ==
  /\ hookStage = "cd_ready"
  /\ UNCHANGED vars

Next == RunPreCommit \/ RunProductionGate \/ Done

TypeOK ==
  /\ hookStage \in {"idle", "pre_commit_ok", "cd_ready"}
  /\ formatOk \in BOOLEAN
  /\ oxlintOk \in BOOLEAN
  /\ reactDoctorOk \in BOOLEAN
  /\ cdReactDoctorOk \in BOOLEAN

PreCommitEnforcesAllChecks ==
  hookStage \in {"pre_commit_ok", "cd_ready"} => (formatOk /\ oxlintOk /\ reactDoctorOk)

ProductionRequiresReactDoctor ==
  hookStage = "cd_ready" => (cdReactDoctorOk /\ formatOk /\ oxlintOk /\ reactDoctorOk)

Spec == Init /\ [][Next]_vars /\ WF_vars(RunPreCommit) /\ WF_vars(RunProductionGate)
EventuallyCdReady == <>(hookStage = "cd_ready")
====
