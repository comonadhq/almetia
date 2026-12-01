---- MODULE CiBunCheck ----
EXTENDS Naturals

Phases == {"tsc_only", "parity_checked", "switched", "verified"}

VARIABLES
  phase,
  missedChecks,
  allPackagesConfigured

vars == <<phase, missedChecks, allPackagesConfigured>>

Init ==
  /\ phase = "tsc_only"
  /\ missedChecks = 0
  /\ allPackagesConfigured = FALSE

RunSideBySideParity ==
  /\ phase = "tsc_only"
  /\ missedChecks = 0
  /\ phase' = "parity_checked"
  /\ UNCHANGED <<missedChecks, allPackagesConfigured>>

SwitchWorkspaceScripts ==
  /\ phase = "parity_checked"
  /\ missedChecks = 0
  /\ phase' = "switched"
  /\ allPackagesConfigured' = TRUE
  /\ UNCHANGED missedChecks

VerifySwitch ==
  /\ phase \in {"parity_checked", "switched"}
  /\ missedChecks = 0
  /\ allPackagesConfigured = TRUE
  /\ phase' = "verified"
  /\ UNCHANGED <<missedChecks, allPackagesConfigured>>

Done ==
  /\ phase = "verified"
  /\ UNCHANGED vars

Next ==
  \/ RunSideBySideParity
  \/ SwitchWorkspaceScripts
  \/ VerifySwitch
  \/ Done

ProgressAction ==
  \/ RunSideBySideParity
  \/ SwitchWorkspaceScripts
  \/ VerifySwitch

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ phase \in Phases
  /\ missedChecks \in 0..1
  /\ allPackagesConfigured \in BOOLEAN

VerifiedSwitchPreservesAllChecks ==
  (phase = "verified") => (missedChecks = 0 /\ allPackagesConfigured)

EventuallyVerified ==
  <>[] (phase = "verified")

====
