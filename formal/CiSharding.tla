---- MODULE CiSharding ----
EXTENDS Naturals

CONSTANTS Shards

VARIABLES phase, allFilesCovered, isolatedStacks, verified

vars == <<phase, allFilesCovered, isolatedStacks, verified>>

TypeOK ==
  /\ phase \in {"planned", "executed", "verified"}
  /\ allFilesCovered \in BOOLEAN
  /\ isolatedStacks \in BOOLEAN
  /\ verified \in BOOLEAN

Init ==
  /\ phase = "planned"
  /\ allFilesCovered = FALSE
  /\ isolatedStacks = TRUE
  /\ verified = FALSE

ExecuteShards ==
  /\ phase = "planned"
  /\ phase' = "executed"
  /\ allFilesCovered' \in BOOLEAN
  /\ UNCHANGED <<isolatedStacks, verified>>

RetryMissingCoverage ==
  /\ phase = "executed"
  /\ allFilesCovered = FALSE
  /\ allFilesCovered' = TRUE
  /\ UNCHANGED <<phase, isolatedStacks, verified>>

VerifyShards ==
  /\ phase = "executed"
  /\ allFilesCovered = TRUE
  /\ isolatedStacks = TRUE
  /\ phase' = "verified"
  /\ verified' = TRUE
  /\ UNCHANGED <<allFilesCovered, isolatedStacks>>

Done ==
  /\ phase = "verified"
  /\ UNCHANGED vars

ProgressAction ==
  \/ ExecuteShards
  \/ RetryMissingCoverage
  \/ VerifyShards

Next ==
  \/ ProgressAction
  \/ Done

Spec == Init /\ [][Next]_vars /\ WF_vars(ProgressAction)

VerifiedCoversAllFilesAndIsolatesStacks ==
  verified => (allFilesCovered /\ isolatedStacks /\ phase = "verified")

EventuallyVerified == <>(verified = TRUE)

====
