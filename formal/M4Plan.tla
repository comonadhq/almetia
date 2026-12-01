---- MODULE M4Plan ----
EXTENDS Naturals

Phases == {"m3_active", "m3_exited", "m4_reviewed", "m4_exported", "wave1_ready"}

VARIABLES
  phase,
  m3Exited,
  s6Passed,
  wave1Started,
  wave2Started

vars == <<phase, m3Exited, s6Passed, wave1Started, wave2Started>>

Init ==
  /\ phase = "m3_active"
  /\ m3Exited = FALSE
  /\ s6Passed = FALSE
  /\ wave1Started = FALSE
  /\ wave2Started = FALSE

ExitM3 ==
  /\ phase = "m3_active"
  /\ phase' = "m3_exited"
  /\ m3Exited' = TRUE
  /\ UNCHANGED <<s6Passed, wave1Started, wave2Started>>

PassS6Review ==
  /\ phase = "m3_exited"
  /\ m3Exited = TRUE
  /\ phase' = "m4_reviewed"
  /\ s6Passed' = TRUE
  /\ UNCHANGED <<m3Exited, wave1Started, wave2Started>>

ExportM4Tickets ==
  /\ phase \in {"m3_exited", "m4_reviewed"}
  /\ s6Passed = TRUE
  /\ phase' = "m4_exported"
  /\ UNCHANGED <<m3Exited, s6Passed, wave1Started, wave2Started>>

ActivateWave1 ==
  /\ phase = "m4_exported"
  /\ phase' = "wave1_ready"
  /\ wave1Started' = TRUE
  /\ UNCHANGED <<m3Exited, s6Passed, wave2Started>>

Done ==
  /\ phase = "wave1_ready"
  /\ UNCHANGED vars

Next ==
  \/ ExitM3
  \/ PassS6Review
  \/ ExportM4Tickets
  \/ ActivateWave1
  \/ Done

ProgressAction ==
  \/ ExitM3
  \/ PassS6Review
  \/ ExportM4Tickets
  \/ ActivateWave1

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ phase \in Phases
  /\ m3Exited \in BOOLEAN
  /\ s6Passed \in BOOLEAN
  /\ wave1Started \in BOOLEAN
  /\ wave2Started \in BOOLEAN

Wave1RequiresM3ExitAndS6 ==
  wave1Started => (m3Exited /\ s6Passed)

Wave2WaitsForWave1 ==
  ~wave2Started

EventuallyWave1Ready ==
  <>[] (phase = "wave1_ready")

====
