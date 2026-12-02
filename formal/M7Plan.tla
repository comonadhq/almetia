---- MODULE M7Plan ----
EXTENDS Naturals

Phases == {"m6_active", "m6_exited", "m7_reviewed", "m7_exported", "wave1_ready"}

VARIABLES
  phase,
  m6Exited,
  s6Passed,
  b23Started,
  laterWavesStarted

vars == <<phase, m6Exited, s6Passed, b23Started, laterWavesStarted>>

Init ==
  /\ phase = "m6_active"
  /\ m6Exited = FALSE
  /\ s6Passed = FALSE
  /\ b23Started = FALSE
  /\ laterWavesStarted = FALSE

ExitM6 ==
  /\ phase = "m6_active"
  /\ phase' = "m6_exited"
  /\ m6Exited' = TRUE
  /\ UNCHANGED <<s6Passed, b23Started, laterWavesStarted>>

PassS6Review ==
  /\ phase = "m6_exited"
  /\ m6Exited = TRUE
  /\ phase' = "m7_reviewed"
  /\ s6Passed' = TRUE
  /\ UNCHANGED <<m6Exited, b23Started, laterWavesStarted>>

ExportM7Tickets ==
  /\ phase \in {"m6_exited", "m7_reviewed"}
  /\ s6Passed = TRUE
  /\ phase' = "m7_exported"
  /\ UNCHANGED <<m6Exited, s6Passed, b23Started, laterWavesStarted>>

ActivateB23 ==
  /\ phase = "m7_exported"
  /\ phase' = "wave1_ready"
  /\ b23Started' = TRUE
  /\ UNCHANGED <<m6Exited, s6Passed, laterWavesStarted>>

Done ==
  /\ phase = "wave1_ready"
  /\ UNCHANGED vars

Next ==
  \/ ExitM6
  \/ PassS6Review
  \/ ExportM7Tickets
  \/ ActivateB23
  \/ Done

ProgressAction ==
  \/ ExitM6
  \/ PassS6Review
  \/ ExportM7Tickets
  \/ ActivateB23

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ phase \in Phases
  /\ m6Exited \in BOOLEAN
  /\ s6Passed \in BOOLEAN
  /\ b23Started \in BOOLEAN
  /\ laterWavesStarted \in BOOLEAN

Wave1RequiresM6ExitAndS6 ==
  b23Started => (m6Exited /\ s6Passed)

LaterWavesWaitForB23 ==
  ~laterWavesStarted

EventuallyWave1Ready ==
  <>[] (phase = "wave1_ready")

====
