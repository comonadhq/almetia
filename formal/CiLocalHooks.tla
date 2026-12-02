---- MODULE CiLocalHooks ----
EXTENDS Naturals

VARIABLES hooksInstalled, preCommitPassed, prePushPassed, ciVerified

vars == <<hooksInstalled, preCommitPassed, prePushPassed, ciVerified>>

TypeOK ==
  /\ hooksInstalled \in BOOLEAN
  /\ preCommitPassed \in BOOLEAN
  /\ prePushPassed \in BOOLEAN
  /\ ciVerified \in BOOLEAN

Init ==
  /\ hooksInstalled = FALSE
  /\ preCommitPassed = FALSE
  /\ prePushPassed = FALSE
  /\ ciVerified = FALSE

InstallHooks ==
  /\ hooksInstalled = FALSE
  /\ hooksInstalled' = TRUE
  /\ UNCHANGED <<preCommitPassed, prePushPassed, ciVerified>>

RunPreCommit ==
  /\ hooksInstalled = TRUE
  /\ preCommitPassed = FALSE
  /\ preCommitPassed' = TRUE
  /\ UNCHANGED <<hooksInstalled, prePushPassed, ciVerified>>

RunPrePush ==
  /\ preCommitPassed = TRUE
  /\ prePushPassed = FALSE
  /\ prePushPassed' = TRUE
  /\ UNCHANGED <<hooksInstalled, preCommitPassed, ciVerified>>

VerifyCiParity ==
  /\ prePushPassed = TRUE
  /\ ciVerified = FALSE
  /\ ciVerified' = TRUE
  /\ UNCHANGED <<hooksInstalled, preCommitPassed, prePushPassed>>

Done ==
  /\ ciVerified = TRUE
  /\ UNCHANGED vars

ProgressAction ==
  \/ InstallHooks
  \/ RunPreCommit
  \/ RunPrePush
  \/ VerifyCiParity

Next ==
  \/ ProgressAction
  \/ Done

Spec == Init /\ [][Next]_vars /\ WF_vars(ProgressAction)

CiParityRequiresInstalledLocalHooks ==
  ciVerified => (hooksInstalled /\ preCommitPassed /\ prePushPassed)

EventuallyVerified == <>(ciVerified = TRUE)

====
