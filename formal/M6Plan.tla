---- MODULE M6Plan ----
EXTENDS Naturals

Phases == {"m5_active", "m5_exited", "m6_reviewed", "m6_exported", "wave1_ready"}

VARIABLES
  phase,
  m5Exited,
  s6Passed,
  b19Started,
  laterWavesStarted

vars == <<phase, m5Exited, s6Passed, b19Started, laterWavesStarted>>

Init ==
  /\ phase = "m5_active"
  /\ m5Exited = FALSE
  /\ s6Passed = FALSE
  /\ b19Started = FALSE
  /\ laterWavesStarted = FALSE

ExitM5 ==
  /\ phase = "m5_active"
  /\ phase' = "m5_exited"
  /\ m5Exited' = TRUE
  /\ UNCHANGED <<s6Passed, b19Started, laterWavesStarted>>

PassS6Review ==
  /\ phase = "m5_exited"
  /\ m5Exited = TRUE
  /\ phase' = "m6_reviewed"
  /\ s6Passed' = TRUE
  /\ UNCHANGED <<m5Exited, b19Started, laterWavesStarted>>

ExportM6Tickets ==
  /\ phase \in {"m5_exited", "m6_reviewed"}
  /\ s6Passed = TRUE
  /\ phase' = "m6_exported"
  /\ UNCHANGED <<m5Exited, s6Passed, b19Started, laterWavesStarted>>

ActivateB19 ==
  /\ phase = "m6_exported"
  /\ phase' = "wave1_ready"
  /\ b19Started' = TRUE
  /\ UNCHANGED <<m5Exited, s6Passed, laterWavesStarted>>

Done ==
  /\ phase = "wave1_ready"
  /\ UNCHANGED vars

Next ==
  \/ ExitM5
  \/ PassS6Review
  \/ ExportM6Tickets
  \/ ActivateB19
  \/ Done

ProgressAction ==
  \/ ExitM5
  \/ PassS6Review
  \/ ExportM6Tickets
  \/ ActivateB19

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ phase \in Phases
  /\ m5Exited \in BOOLEAN
  /\ s6Passed \in BOOLEAN
  /\ b19Started \in BOOLEAN
  /\ laterWavesStarted \in BOOLEAN

Wave1RequiresM5ExitAndS6 ==
  b19Started => (m5Exited /\ s6Passed)

LaterWavesWaitForB19 ==
  ~laterWavesStarted

EventuallyWave1Ready ==
  <>[] (phase = "wave1_ready")

====
