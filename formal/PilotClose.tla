---- MODULE PilotClose ----
VARIABLES
  m8Merged,
  hostedMigrated,
  ownerApproved,
  planRemoved,
  adrPreserved

vars == <<
  m8Merged,
  hostedMigrated,
  ownerApproved,
  planRemoved,
  adrPreserved
>>

Init ==
  /\ m8Merged = TRUE
  /\ hostedMigrated = FALSE
  /\ ownerApproved = FALSE
  /\ planRemoved = FALSE
  /\ adrPreserved = TRUE

ApproveClose ==
  /\ m8Merged = TRUE
  /\ ownerApproved = FALSE
  /\ ownerApproved' = TRUE
  /\ UNCHANGED <<m8Merged, hostedMigrated, planRemoved, adrPreserved>>

PushHostedMigrations ==
  /\ ownerApproved = TRUE
  /\ hostedMigrated = FALSE
  /\ hostedMigrated' = TRUE
  /\ UNCHANGED <<m8Merged, ownerApproved, planRemoved, adrPreserved>>

RemovePlanDir ==
  /\ m8Merged = TRUE
  /\ ownerApproved = TRUE
  /\ planRemoved = FALSE
  /\ planRemoved' = TRUE
  /\ adrPreserved' = TRUE
  /\ UNCHANGED <<m8Merged, hostedMigrated, ownerApproved>>

Done ==
  /\ hostedMigrated = TRUE
  /\ planRemoved = TRUE
  /\ UNCHANGED vars

Next ==
  \/ ApproveClose
  \/ PushHostedMigrations
  \/ RemovePlanDir
  \/ Done

Spec ==
  /\ Init
  /\ [][Next]_vars

TypeOK ==
  /\ m8Merged \in BOOLEAN
  /\ hostedMigrated \in BOOLEAN
  /\ ownerApproved \in BOOLEAN
  /\ planRemoved \in BOOLEAN
  /\ adrPreserved \in BOOLEAN

PlanRemovalRequiresApproval ==
  planRemoved => (m8Merged /\ ownerApproved)

AdrAlwaysPreserved ==
  adrPreserved = TRUE

====
