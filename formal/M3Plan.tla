---- MODULE M3Plan ----
EXTENDS Naturals

Waves == {0, 1, 2, 3}
Phases == {"m2_active", "m2_exited", "m3_reviewed", "m3_exported", "wave1_ready"}

VARIABLES
  phase,
  m2Exited,
  s6Passed,
  wave1Started,
  wave2Started,
  wave3Started

vars == <<phase, m2Exited, s6Passed, wave1Started, wave2Started, wave3Started>>

Init ==
  /\ phase = "m2_active"
  /\ m2Exited = FALSE
  /\ s6Passed = FALSE
  /\ wave1Started = FALSE
  /\ wave2Started = FALSE
  /\ wave3Started = FALSE

ExitM2 ==
  /\ phase = "m2_active"
  /\ phase' = "m2_exited"
  /\ m2Exited' = TRUE
  /\ UNCHANGED <<s6Passed, wave1Started, wave2Started, wave3Started>>

PassS6Review ==
  /\ phase = "m2_exited"
  /\ m2Exited = TRUE
  /\ phase' = "m3_reviewed"
  /\ s6Passed' = TRUE
  /\ UNCHANGED <<m2Exited, wave1Started, wave2Started, wave3Started>>

ExportM3Tickets ==
  /\ phase \in {"m2_exited", "m3_reviewed"}
  /\ s6Passed = TRUE
  /\ phase' = "m3_exported"
  /\ UNCHANGED <<m2Exited, s6Passed, wave1Started, wave2Started, wave3Started>>

ActivateWave1 ==
  /\ phase = "m3_exported"
  /\ phase' = "wave1_ready"
  /\ wave1Started' = TRUE
  /\ UNCHANGED <<m2Exited, s6Passed, wave2Started, wave3Started>>

Done ==
  /\ phase = "wave1_ready"
  /\ UNCHANGED vars

Next ==
  \/ ExitM2
  \/ PassS6Review
  \/ ExportM3Tickets
  \/ ActivateWave1
  \/ Done

ProgressAction ==
  \/ ExitM2
  \/ PassS6Review
  \/ ExportM3Tickets
  \/ ActivateWave1

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ phase \in Phases
  /\ m2Exited \in BOOLEAN
  /\ s6Passed \in BOOLEAN
  /\ wave1Started \in BOOLEAN
  /\ wave2Started \in BOOLEAN
  /\ wave3Started \in BOOLEAN

Wave1RequiresM2ExitAndS6 ==
  wave1Started => (m2Exited /\ s6Passed)

DependentWavesWaitForWave1 ==
  ~(wave2Started \/ wave3Started)

EventuallyWave1Ready ==
  <>[] (phase = "wave1_ready")

====
