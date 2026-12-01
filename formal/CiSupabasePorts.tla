---- MODULE CiSupabasePorts ----
EXTENDS Naturals

VARIABLES portOffset, portInEphemeralRange, localDevPreserved, booted

vars == <<portOffset, portInEphemeralRange, localDevPreserved, booted>>

TypeOK ==
  /\ portOffset \in {0, 30000}
  /\ portInEphemeralRange \in BOOLEAN
  /\ localDevPreserved \in BOOLEAN
  /\ booted \in BOOLEAN

Init ==
  /\ portOffset \in {0, 30000}
  /\ portInEphemeralRange = (portOffset = 0)
  /\ localDevPreserved = TRUE
  /\ booted = FALSE

BootCiSupabase ==
  /\ booted = FALSE
  /\ portInEphemeralRange = FALSE
  /\ localDevPreserved = TRUE
  /\ booted' = TRUE
  /\ UNCHANGED <<portOffset, portInEphemeralRange, localDevPreserved>>

Done ==
  /\ booted = TRUE \/ portInEphemeralRange = TRUE
  /\ UNCHANGED vars

ProgressAction == BootCiSupabase

Next ==
  \/ ProgressAction
  \/ Done

Spec == Init /\ [][Next]_vars /\ WF_vars(ProgressAction)

CiNeverBootsInEphemeralRange ==
  booted => (portInEphemeralRange = FALSE /\ localDevPreserved = TRUE)

EventuallyResolved == <>(booted = TRUE \/ portInEphemeralRange = TRUE)

====
