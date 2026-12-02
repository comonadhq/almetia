---- MODULE B19AgentGrants ----
EXTENDS Naturals

GrantStates == {"none", "active", "revoked"}

VARIABLES
  grantState,
  sourceReadGranted,
  spaceEntitled,
  projectBVisible,
  snapshotVisible,
  deniedCallAudited,
  agentWriteAudited,
  revokedCallAllowed

vars == <<
  grantState,
  sourceReadGranted,
  spaceEntitled,
  projectBVisible,
  snapshotVisible,
  deniedCallAudited,
  agentWriteAudited,
  revokedCallAllowed
>>

Init ==
  /\ grantState = "none"
  /\ sourceReadGranted = FALSE
  /\ spaceEntitled = TRUE
  /\ projectBVisible = FALSE
  /\ snapshotVisible = FALSE
  /\ deniedCallAudited = FALSE
  /\ agentWriteAudited = FALSE
  /\ revokedCallAllowed = FALSE

CreateGrant ==
  /\ grantState = "none"
  /\ spaceEntitled = TRUE
  /\ grantState' = "active"
  /\ sourceReadGranted' = FALSE
  /\ projectBVisible' = FALSE
  /\ snapshotVisible' = FALSE
  /\ UNCHANGED <<spaceEntitled, deniedCallAudited, agentWriteAudited, revokedCallAllowed>>

EnableSourceRead ==
  /\ grantState = "active"
  /\ sourceReadGranted = FALSE
  /\ sourceReadGranted' = TRUE
  /\ snapshotVisible' = TRUE
  /\ UNCHANGED <<grantState, spaceEntitled, projectBVisible, deniedCallAudited, agentWriteAudited, revokedCallAllowed>>

DeniedAgentCall ==
  /\ grantState = "active"
  /\ deniedCallAudited = FALSE
  /\ deniedCallAudited' = TRUE
  /\ UNCHANGED <<grantState, sourceReadGranted, spaceEntitled, projectBVisible, snapshotVisible, agentWriteAudited, revokedCallAllowed>>

AllowedAgentWrite ==
  /\ grantState = "active"
  /\ spaceEntitled = TRUE
  /\ agentWriteAudited = FALSE
  /\ agentWriteAudited' = TRUE
  /\ UNCHANGED <<grantState, sourceReadGranted, spaceEntitled, projectBVisible, snapshotVisible, deniedCallAudited, revokedCallAllowed>>

SpaceLapses ==
  /\ grantState = "active"
  /\ spaceEntitled = TRUE
  /\ deniedCallAudited = TRUE
  /\ agentWriteAudited = TRUE
  /\ spaceEntitled' = FALSE
  /\ UNCHANGED <<grantState, sourceReadGranted, projectBVisible, snapshotVisible, deniedCallAudited, agentWriteAudited, revokedCallAllowed>>

RevokeGrant ==
  /\ grantState = "active"
  /\ spaceEntitled = FALSE
  /\ grantState' = "revoked"
  /\ snapshotVisible' = FALSE
  /\ UNCHANGED <<sourceReadGranted, spaceEntitled, projectBVisible, deniedCallAudited, agentWriteAudited, revokedCallAllowed>>

CallAfterRevoke ==
  /\ grantState = "revoked"
  /\ revokedCallAllowed' = FALSE
  /\ UNCHANGED <<grantState, sourceReadGranted, spaceEntitled, projectBVisible, snapshotVisible, deniedCallAudited, agentWriteAudited>>

Next ==
  \/ CreateGrant
  \/ EnableSourceRead
  \/ DeniedAgentCall
  \/ AllowedAgentWrite
  \/ SpaceLapses
  \/ RevokeGrant
  \/ CallAfterRevoke

ProgressAction ==
  \/ CreateGrant
  \/ EnableSourceRead
  \/ DeniedAgentCall
  \/ AllowedAgentWrite
  \/ SpaceLapses
  \/ RevokeGrant

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ grantState \in GrantStates
  /\ sourceReadGranted \in BOOLEAN
  /\ spaceEntitled \in BOOLEAN
  /\ projectBVisible \in BOOLEAN
  /\ snapshotVisible \in BOOLEAN
  /\ deniedCallAudited \in BOOLEAN
  /\ agentWriteAudited \in BOOLEAN
  /\ revokedCallAllowed \in BOOLEAN

NoCrossProjectLeakage ==
  ~projectBVisible

SnapshotRequiresSourceRead ==
  snapshotVisible => (grantState = "active" /\ sourceReadGranted)

RevokedGrantDeniesAccess ==
  grantState = "revoked" => (~revokedCallAllowed /\ ~snapshotVisible)

EventuallyRevokedWithAudit ==
  <>[] (grantState = "revoked" /\ deniedCallAudited /\ agentWriteAudited)

====
