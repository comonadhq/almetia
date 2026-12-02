---- MODULE B20McpClient ----
EXTENDS Naturals

SessionStates == {"unauthenticated", "connected", "revoked"}
CaptureStates == {"idle", "queued", "replayed"}

VARIABLES
  sessionState,
  sourceReadGranted,
  citationLeakedProjectB,
  snapshotReturned,
  sourceTextRedacted,
  relatedSucceeded,
  captureState,
  captureHasGrantId,
  captureFallbackInbox,
  projectItemAttached,
  chunksIndexed,
  ungrantedCaptureAllowed,
  revokedCallAllowed

vars == <<
  sessionState,
  sourceReadGranted,
  citationLeakedProjectB,
  snapshotReturned,
  sourceTextRedacted,
  relatedSucceeded,
  captureState,
  captureHasGrantId,
  captureFallbackInbox,
  projectItemAttached,
  chunksIndexed,
  ungrantedCaptureAllowed,
  revokedCallAllowed
>>

Init ==
  /\ sessionState = "unauthenticated"
  /\ sourceReadGranted = FALSE
  /\ citationLeakedProjectB = FALSE
  /\ snapshotReturned = FALSE
  /\ sourceTextRedacted = FALSE
  /\ relatedSucceeded = FALSE
  /\ captureState = "idle"
  /\ captureHasGrantId = FALSE
  /\ captureFallbackInbox = FALSE
  /\ projectItemAttached = FALSE
  /\ chunksIndexed = FALSE
  /\ ungrantedCaptureAllowed = FALSE
  /\ revokedCallAllowed = FALSE

AuthorizeClient ==
  /\ sessionState = "unauthenticated"
  /\ sessionState' = "connected"
  /\ UNCHANGED <<
       sourceReadGranted,
       citationLeakedProjectB,
       snapshotReturned,
       sourceTextRedacted,
       relatedSucceeded,
       captureState,
       captureHasGrantId,
       captureFallbackInbox,
       projectItemAttached,
       chunksIndexed,
       ungrantedCaptureAllowed,
       revokedCallAllowed
     >>

CitedReadWithoutSourceRead ==
  /\ sessionState = "connected"
  /\ sourceReadGranted = FALSE
  /\ relatedSucceeded = FALSE
  /\ citationLeakedProjectB' = FALSE
  /\ snapshotReturned' = FALSE
  /\ sourceTextRedacted' = TRUE
  /\ relatedSucceeded' = TRUE
  /\ UNCHANGED <<
       sessionState,
       sourceReadGranted,
       captureState,
       captureHasGrantId,
       captureFallbackInbox,
       projectItemAttached,
       chunksIndexed,
       ungrantedCaptureAllowed,
       revokedCallAllowed
     >>

ElevateSourceRead ==
  /\ sessionState = "connected"
  /\ relatedSucceeded = TRUE
  /\ sourceReadGranted = FALSE
  /\ sourceReadGranted' = TRUE
  /\ snapshotReturned' = TRUE
  /\ sourceTextRedacted' = FALSE
  /\ UNCHANGED <<
       sessionState,
       citationLeakedProjectB,
       relatedSucceeded,
       captureState,
       captureHasGrantId,
       captureFallbackInbox,
       projectItemAttached,
       chunksIndexed,
       ungrantedCaptureAllowed,
       revokedCallAllowed
     >>

SubmitAgentCapture ==
  /\ sessionState = "connected"
  /\ sourceReadGranted = TRUE
  /\ captureState = "idle"
  /\ captureState' = "queued"
  /\ captureHasGrantId' = TRUE
  /\ captureFallbackInbox' = FALSE
  /\ ungrantedCaptureAllowed' = FALSE
  /\ UNCHANGED <<
       sessionState,
       sourceReadGranted,
       citationLeakedProjectB,
       snapshotReturned,
       sourceTextRedacted,
       relatedSucceeded,
       projectItemAttached,
       chunksIndexed,
       revokedCallAllowed
     >>

OwnerReplayCapture ==
  /\ sessionState = "connected"
  /\ captureState = "queued"
  /\ captureState' = "replayed"
  /\ projectItemAttached' = TRUE
  /\ chunksIndexed' = TRUE
  /\ UNCHANGED <<
       sessionState,
       sourceReadGranted,
       citationLeakedProjectB,
       snapshotReturned,
       sourceTextRedacted,
       relatedSucceeded,
       captureHasGrantId,
       captureFallbackInbox,
       ungrantedCaptureAllowed,
       revokedCallAllowed
     >>

RevokeSession ==
  /\ sessionState = "connected"
  /\ captureState = "replayed"
  /\ sessionState' = "revoked"
  /\ snapshotReturned' = FALSE
  /\ UNCHANGED <<
       sourceReadGranted,
       citationLeakedProjectB,
       sourceTextRedacted,
       relatedSucceeded,
       captureState,
       captureHasGrantId,
       captureFallbackInbox,
       projectItemAttached,
       chunksIndexed,
       ungrantedCaptureAllowed,
       revokedCallAllowed
     >>

CallAfterRevoke ==
  /\ sessionState = "revoked"
  /\ revokedCallAllowed' = FALSE
  /\ UNCHANGED <<
       sessionState,
       sourceReadGranted,
       citationLeakedProjectB,
       snapshotReturned,
       sourceTextRedacted,
       relatedSucceeded,
       captureState,
       captureHasGrantId,
       captureFallbackInbox,
       projectItemAttached,
       chunksIndexed,
       ungrantedCaptureAllowed
     >>

Next ==
  \/ AuthorizeClient
  \/ CitedReadWithoutSourceRead
  \/ ElevateSourceRead
  \/ SubmitAgentCapture
  \/ OwnerReplayCapture
  \/ RevokeSession
  \/ CallAfterRevoke

ProgressAction ==
  \/ AuthorizeClient
  \/ CitedReadWithoutSourceRead
  \/ ElevateSourceRead
  \/ SubmitAgentCapture
  \/ OwnerReplayCapture
  \/ RevokeSession

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ sessionState \in SessionStates
  /\ sourceReadGranted \in BOOLEAN
  /\ citationLeakedProjectB \in BOOLEAN
  /\ snapshotReturned \in BOOLEAN
  /\ sourceTextRedacted \in BOOLEAN
  /\ relatedSucceeded \in BOOLEAN
  /\ captureState \in CaptureStates
  /\ captureHasGrantId \in BOOLEAN
  /\ captureFallbackInbox \in BOOLEAN
  /\ projectItemAttached \in BOOLEAN
  /\ chunksIndexed \in BOOLEAN
  /\ ungrantedCaptureAllowed \in BOOLEAN
  /\ revokedCallAllowed \in BOOLEAN

CitationsNeverLeakProjectB ==
  ~citationLeakedProjectB

RedactionHoldsWithoutSourceRead ==
  ~sourceReadGranted => ~snapshotReturned

AgentCaptureRoutesThroughReplay ==
  /\ ~ungrantedCaptureAllowed
  /\ (captureState # "idle" => (captureHasGrantId /\ ~captureFallbackInbox))
  /\ (captureState = "replayed" => (projectItemAttached /\ chunksIndexed))

RevokedSessionDeniesCalls ==
  sessionState = "revoked" => (~revokedCallAllowed /\ ~snapshotReturned)

EventuallyReplayedAndRevoked ==
  <>[] (sessionState = "revoked" /\ captureState = "replayed" /\ projectItemAttached /\ chunksIndexed)

====
