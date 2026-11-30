---- MODULE B04UiKit ----
EXTENDS Naturals

VARIABLES tokensSynced, hexViolations, rawControls, axeViolations, status

vars == <<tokensSynced, hexViolations, rawControls, axeViolations, status>>

TypeOK ==
  /\ tokensSynced \in BOOLEAN
  /\ hexViolations \in 0..1
  /\ rawControls \in 0..1
  /\ axeViolations \in 0..1
  /\ status \in {"draft", "verified", "released"}

Init ==
  /\ tokensSynced = FALSE
  /\ hexViolations = 1
  /\ rawControls = 1
  /\ axeViolations = 1
  /\ status = "draft"

WriteTokens ==
  /\ status = "draft"
  /\ ~tokensSynced
  /\ tokensSynced' = TRUE
  /\ hexViolations' = 0
  /\ UNCHANGED <<rawControls, axeViolations, status>>

ScanControls ==
  /\ status = "draft"
  /\ rawControls > 0
  /\ rawControls' = 0
  /\ UNCHANGED <<tokensSynced, hexViolations, axeViolations, status>>

SmokeRoutes ==
  /\ status = "draft"
  /\ tokensSynced
  /\ axeViolations > 0
  /\ axeViolations' = 0
  /\ UNCHANGED <<tokensSynced, hexViolations, rawControls, status>>

MarkVerified ==
  /\ status = "draft"
  /\ tokensSynced
  /\ hexViolations = 0
  /\ rawControls = 0
  /\ axeViolations = 0
  /\ status' = "verified"
  /\ UNCHANGED <<tokensSynced, hexViolations, rawControls, axeViolations>>

AdmitRelease ==
  /\ status /= "released"
  /\ tokensSynced /\ hexViolations = 0 /\ rawControls = 0 /\ axeViolations = 0 /\ status = "verified"
  /\ status' = "released"
  /\ UNCHANGED <<tokensSynced, hexViolations, rawControls, axeViolations>>

Stutter ==
  /\ status = "released"
  /\ UNCHANGED vars

Next ==
  \/ WriteTokens
  \/ ScanControls
  \/ SmokeRoutes
  \/ MarkVerified
  \/ AdmitRelease
  \/ Stutter

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

ReleaseRequiresVerifiedKit ==
  status = "released" =>
    (tokensSynced /\ hexViolations = 0 /\ rawControls = 0 /\ axeViolations = 0)

EventuallyReleased == <>(status = "released")
====
