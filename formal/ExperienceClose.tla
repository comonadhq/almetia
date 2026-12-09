---- MODULE ExperienceClose ----
VARIABLES
  m4Merged,
  hostedMigrated,
  ownerApproved,
  m4ScriptWired,
  planRemoved,
  adrPreserved

vars == <<
  m4Merged,
  hostedMigrated,
  ownerApproved,
  m4ScriptWired,
  planRemoved,
  adrPreserved
>>

Init ==
  /\ m4Merged = TRUE
  /\ hostedMigrated = TRUE
  /\ ownerApproved = FALSE
  /\ m4ScriptWired = FALSE
  /\ planRemoved = FALSE
  /\ adrPreserved = TRUE

ApproveClose ==
  /\ m4Merged = TRUE
  /\ hostedMigrated = TRUE
  /\ ownerApproved = FALSE
  /\ ownerApproved' = TRUE
  /\ UNCHANGED <<m4Merged, hostedMigrated, m4ScriptWired, planRemoved, adrPreserved>>

WireM4ExperienceProof ==
  /\ m4Merged = TRUE
  /\ m4ScriptWired = FALSE
  /\ m4ScriptWired' = TRUE
  /\ UNCHANGED <<m4Merged, hostedMigrated, ownerApproved, planRemoved, adrPreserved>>

RemovePlanDir ==
  /\ m4Merged = TRUE
  /\ hostedMigrated = TRUE
  /\ ownerApproved = TRUE
  /\ m4ScriptWired = TRUE
  /\ planRemoved = FALSE
  /\ planRemoved' = TRUE
  /\ adrPreserved' = TRUE
  /\ UNCHANGED <<m4Merged, hostedMigrated, ownerApproved, m4ScriptWired>>

Done ==
  /\ m4ScriptWired = TRUE
  /\ planRemoved = TRUE
  /\ UNCHANGED vars

Next ==
  \/ ApproveClose
  \/ WireM4ExperienceProof
  \/ RemovePlanDir
  \/ Done

Spec ==
  /\ Init
  /\ [][Next]_vars

TypeOK ==
  /\ m4Merged \in BOOLEAN
  /\ hostedMigrated \in BOOLEAN
  /\ ownerApproved \in BOOLEAN
  /\ m4ScriptWired \in BOOLEAN
  /\ planRemoved \in BOOLEAN
  /\ adrPreserved \in BOOLEAN

PlanRemovalRequiresApprovalAndProof ==
  planRemoved => (m4Merged /\ hostedMigrated /\ ownerApproved /\ m4ScriptWired)

AdrAlwaysPreserved ==
  adrPreserved = TRUE

====
