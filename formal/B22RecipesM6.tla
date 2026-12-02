---- MODULE B22RecipesM6 ----
EXTENDS Naturals

GrantStates == {"active", "revoked"}

VARIABLES
  grantState,
  hasGameScopes,
  hasPodcastScopes,
  gameExposed,
  podcastExposed,
  gameClearApplied,
  pendingConfirmed,
  podcastExposureCount,
  fsrsReps,
  projectBLeaked,
  invalidArgsAllowed

vars == <<
  grantState,
  hasGameScopes,
  hasPodcastScopes,
  gameExposed,
  podcastExposed,
  gameClearApplied,
  pendingConfirmed,
  podcastExposureCount,
  fsrsReps,
  projectBLeaked,
  invalidArgsAllowed
>>

Init ==
  /\ grantState = "active"
  /\ hasGameScopes \in BOOLEAN
  /\ hasPodcastScopes \in BOOLEAN
  /\ gameExposed = FALSE
  /\ podcastExposed = FALSE
  /\ gameClearApplied = FALSE
  /\ pendingConfirmed = FALSE
  /\ podcastExposureCount = 0
  /\ fsrsReps = 0
  /\ projectBLeaked = FALSE
  /\ invalidArgsAllowed = FALSE

ExposeScopedPrompts ==
  /\ grantState = "active"
  /\ gameExposed' = hasGameScopes
  /\ podcastExposed' = hasPodcastScopes
  /\ UNCHANGED <<
       grantState,
       hasGameScopes,
       hasPodcastScopes,
       gameClearApplied,
       pendingConfirmed,
       podcastExposureCount,
       fsrsReps,
       projectBLeaked,
       invalidArgsAllowed
     >>

RunGameClearRound ==
  /\ grantState = "active"
  /\ gameExposed = TRUE
  /\ gameClearApplied = FALSE
  /\ gameClearApplied' = TRUE
  /\ fsrsReps' = fsrsReps + 1
  /\ UNCHANGED <<
       grantState,
       hasGameScopes,
       hasPodcastScopes,
       gameExposed,
       podcastExposed,
       pendingConfirmed,
       podcastExposureCount,
       projectBLeaked,
       invalidArgsAllowed
     >>

ConfirmPendingRound ==
  /\ grantState = "active"
  /\ gameExposed = TRUE
  /\ pendingConfirmed = FALSE
  /\ pendingConfirmed' = TRUE
  /\ fsrsReps' = fsrsReps + 1
  /\ UNCHANGED <<
       grantState,
       hasGameScopes,
       hasPodcastScopes,
       gameExposed,
       podcastExposed,
       gameClearApplied,
       podcastExposureCount,
       projectBLeaked,
       invalidArgsAllowed
     >>

RunPodcastExposure ==
  /\ grantState = "active"
  /\ podcastExposed = TRUE
  /\ podcastExposureCount = 0
  /\ podcastExposureCount' = 1
  /\ fsrsReps' = fsrsReps
  /\ UNCHANGED <<
       grantState,
       hasGameScopes,
       hasPodcastScopes,
       gameExposed,
       podcastExposed,
       gameClearApplied,
       pendingConfirmed,
       projectBLeaked,
       invalidArgsAllowed
     >>

RejectInvalidArgsAndProjectB ==
  /\ grantState = "active"
  /\ projectBLeaked' = FALSE
  /\ invalidArgsAllowed' = FALSE
  /\ UNCHANGED <<
       grantState,
       hasGameScopes,
       hasPodcastScopes,
       gameExposed,
       podcastExposed,
       gameClearApplied,
       pendingConfirmed,
       podcastExposureCount,
       fsrsReps
     >>

RevokeGrant ==
  /\ grantState = "active"
  /\ grantState' = "revoked"
  /\ gameExposed' = FALSE
  /\ podcastExposed' = FALSE
  /\ UNCHANGED <<
       hasGameScopes,
       hasPodcastScopes,
       gameClearApplied,
       pendingConfirmed,
       podcastExposureCount,
       fsrsReps,
       projectBLeaked,
       invalidArgsAllowed
     >>

StayRevoked ==
  /\ grantState = "revoked"
  /\ UNCHANGED vars

Next ==
  \/ ExposeScopedPrompts
  \/ RunGameClearRound
  \/ ConfirmPendingRound
  \/ RunPodcastExposure
  \/ RejectInvalidArgsAndProjectB
  \/ RevokeGrant
  \/ StayRevoked

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(RevokeGrant)

TypeOK ==
  /\ grantState \in GrantStates
  /\ hasGameScopes \in BOOLEAN
  /\ hasPodcastScopes \in BOOLEAN
  /\ gameExposed \in BOOLEAN
  /\ podcastExposed \in BOOLEAN
  /\ gameClearApplied \in BOOLEAN
  /\ pendingConfirmed \in BOOLEAN
  /\ podcastExposureCount \in 0..1
  /\ fsrsReps \in 0..3
  /\ projectBLeaked \in BOOLEAN
  /\ invalidArgsAllowed \in BOOLEAN

PromptScopeGateHolds ==
  /\ (gameExposed => (grantState = "active" /\ hasGameScopes))
  /\ (podcastExposed => (grantState = "active" /\ hasPodcastScopes))

PodcastNeverMovesFsrs ==
  fsrsReps = (IF gameClearApplied THEN 1 ELSE 0) + (IF pendingConfirmed THEN 1 ELSE 0)

IsolationAndValidationHold ==
  /\ projectBLeaked = FALSE
  /\ invalidArgsAllowed = FALSE

RevocationClosesExposure ==
  grantState = "revoked" => (gameExposed = FALSE /\ podcastExposed = FALSE)

EventuallyRevoked ==
  <>(grantState = "revoked")

====
