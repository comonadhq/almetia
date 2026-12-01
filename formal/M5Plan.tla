---- MODULE M5Plan ----
EXTENDS Naturals

Phases == {"m4_active", "m4_exited", "m5_reviewed", "m5_exported", "wave1_ready"}

VARIABLES
  phase,
  m4Exited,
  s6Passed,
  b16Started,
  laterWavesStarted

vars == <<phase, m4Exited, s6Passed, b16Started, laterWavesStarted>>

Init ==
  /\ phase = "m4_active"
  /\ m4Exited = FALSE
  /\ s6Passed = FALSE
  /\ b16Started = FALSE
  /\ laterWavesStarted = FALSE

ExitM4 ==
  /\ phase = "m4_active"
  /\ phase' = "m4_exited"
  /\ m4Exited' = TRUE
  /\ UNCHANGED <<s6Passed, b16Started, laterWavesStarted>>

PassS6Review ==
  /\ phase = "m4_exited"
  /\ m4Exited = TRUE
  /\ phase' = "m5_reviewed"
  /\ s6Passed' = TRUE
  /\ UNCHANGED <<m4Exited, b16Started, laterWavesStarted>>

ExportM5Tickets ==
  /\ phase \in {"m4_exited", "m5_reviewed"}
  /\ s6Passed = TRUE
  /\ phase' = "m5_exported"
  /\ UNCHANGED <<m4Exited, s6Passed, b16Started, laterWavesStarted>>

ActivateB16 ==
  /\ phase = "m5_exported"
  /\ phase' = "wave1_ready"
  /\ b16Started' = TRUE
  /\ UNCHANGED <<m4Exited, s6Passed, laterWavesStarted>>

Done ==
  /\ phase = "wave1_ready"
  /\ UNCHANGED vars

Next ==
  \/ ExitM4
  \/ PassS6Review
  \/ ExportM5Tickets
  \/ ActivateB16
  \/ Done

ProgressAction ==
  \/ ExitM4
  \/ PassS6Review
  \/ ExportM5Tickets
  \/ ActivateB16

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ phase \in Phases
  /\ m4Exited \in BOOLEAN
  /\ s6Passed \in BOOLEAN
  /\ b16Started \in BOOLEAN
  /\ laterWavesStarted \in BOOLEAN

Wave1RequiresM4ExitAndS6 ==
  b16Started => (m4Exited /\ s6Passed)

LaterWavesWaitForB16 ==
  ~laterWavesStarted

EventuallyWave1Ready ==
  <>[] (phase = "wave1_ready")

====
