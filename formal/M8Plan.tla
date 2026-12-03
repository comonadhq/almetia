---- MODULE M8Plan ----
EXTENDS Naturals

Phases == {"m7_active", "m7_exited", "m8_reviewed", "m8_exported", "wave1_ready"}

VARIABLES
  phase,
  m7Exited,
  b28Closed,
  s6Passed,
  b29Started,
  laterWavesStarted

vars == <<phase, m7Exited, b28Closed, s6Passed, b29Started, laterWavesStarted>>

Init ==
  /\ phase = "m7_active"
  /\ m7Exited = FALSE
  /\ b28Closed = FALSE
  /\ s6Passed = FALSE
  /\ b29Started = FALSE
  /\ laterWavesStarted = FALSE

ExitM7 ==
  /\ phase = "m7_active"
  /\ phase' = "m7_exited"
  /\ m7Exited' = TRUE
  /\ b28Closed' = TRUE
  /\ UNCHANGED <<s6Passed, b29Started, laterWavesStarted>>

PassS6Review ==
  /\ phase = "m7_exited"
  /\ m7Exited = TRUE
  /\ b28Closed = TRUE
  /\ phase' = "m8_reviewed"
  /\ s6Passed' = TRUE
  /\ UNCHANGED <<m7Exited, b28Closed, b29Started, laterWavesStarted>>

ExportM8Tickets ==
  /\ phase \in {"m7_exited", "m8_reviewed"}
  /\ s6Passed = TRUE
  /\ phase' = "m8_exported"
  /\ UNCHANGED <<m7Exited, b28Closed, s6Passed, b29Started, laterWavesStarted>>

ActivateB29 ==
  /\ phase = "m8_exported"
  /\ phase' = "wave1_ready"
  /\ b29Started' = TRUE
  /\ UNCHANGED <<m7Exited, b28Closed, s6Passed, laterWavesStarted>>

Done ==
  /\ phase = "wave1_ready"
  /\ UNCHANGED vars

Next ==
  \/ ExitM7
  \/ PassS6Review
  \/ ExportM8Tickets
  \/ ActivateB29
  \/ Done

ProgressAction ==
  \/ ExitM7
  \/ PassS6Review
  \/ ExportM8Tickets
  \/ ActivateB29

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ phase \in Phases
  /\ m7Exited \in BOOLEAN
  /\ b28Closed \in BOOLEAN
  /\ s6Passed \in BOOLEAN
  /\ b29Started \in BOOLEAN
  /\ laterWavesStarted \in BOOLEAN

Wave1RequiresM7ExitAndS6 ==
  b29Started => (m7Exited /\ b28Closed /\ s6Passed)

LaterWavesWaitForB29 ==
  ~laterWavesStarted

EventuallyWave1Ready ==
  <>[] (phase = "wave1_ready")

====
