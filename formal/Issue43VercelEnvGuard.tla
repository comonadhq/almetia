---- MODULE Issue43VercelEnvGuard ----
EXTENDS Naturals

EnvStates == {"clean", "sensitive", "missing"}
Phases == {"pulled", "checked_ok", "blocked", "built"}

VARIABLES
  envState,
  phase,
  secretLeaked

vars == <<envState, phase, secretLeaked>>

Init ==
  /\ envState \in EnvStates
  /\ phase = "pulled"
  /\ secretLeaked = FALSE

GuardPass ==
  /\ phase = "pulled"
  /\ envState = "clean"
  /\ phase' = "checked_ok"
  /\ UNCHANGED <<envState, secretLeaked>>

GuardBlock ==
  /\ phase = "pulled"
  /\ envState \in {"sensitive", "missing"}
  /\ phase' = "blocked"
  /\ UNCHANGED <<envState, secretLeaked>>

RunBuild ==
  /\ phase = "checked_ok"
  /\ phase' = "built"
  /\ UNCHANGED <<envState, secretLeaked>>

Done ==
  /\ phase \in {"blocked", "built"}
  /\ UNCHANGED vars

Next ==
  \/ GuardPass
  \/ GuardBlock
  \/ RunBuild
  \/ Done

ProgressAction ==
  \/ GuardPass
  \/ GuardBlock
  \/ RunBuild

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ envState \in EnvStates
  /\ phase \in Phases
  /\ secretLeaked \in BOOLEAN

NoBuildWithPlaceholder ==
  (phase = "built") => (envState = "clean")

NoSecretLeaked ==
  ~secretLeaked

EventuallySettled ==
  <>[] (phase \in {"blocked", "built"})

====
