---- MODULE B25Telegram ----
EXTENDS Naturals

VARIABLES
  secretValid,
  chatPrivate,
  chatBoundForeign,
  spaceEntitled,
  tokenExpired,
  tokenClaims,
  linkBound,
  capturesPersisted,
  settled

vars == <<
  secretValid,
  chatPrivate,
  chatBoundForeign,
  spaceEntitled,
  tokenExpired,
  tokenClaims,
  linkBound,
  capturesPersisted,
  settled
>>

Init ==
  /\ secretValid \in BOOLEAN
  /\ chatPrivate \in BOOLEAN
  /\ chatBoundForeign \in BOOLEAN
  /\ spaceEntitled \in BOOLEAN
  /\ tokenExpired \in BOOLEAN
  /\ tokenClaims = 0
  /\ linkBound = FALSE
  /\ capturesPersisted = 0
  /\ settled = FALSE

RejectUnauthorized ==
  /\ settled = FALSE
  /\ (secretValid = FALSE \/ chatPrivate = FALSE)
  /\ settled' = TRUE
  /\ UNCHANGED <<
       secretValid,
       chatPrivate,
       chatBoundForeign,
       spaceEntitled,
       tokenExpired,
       tokenClaims,
       linkBound,
       capturesPersisted
     >>

ClaimLinkToken ==
  /\ settled = FALSE
  /\ secretValid = TRUE
  /\ chatPrivate = TRUE
  /\ spaceEntitled = TRUE
  /\ tokenExpired = FALSE
  /\ chatBoundForeign = FALSE
  /\ tokenClaims = 0
  /\ tokenClaims' = tokenClaims + 1
  /\ linkBound' = TRUE
  /\ UNCHANGED <<
       secretValid,
       chatPrivate,
       chatBoundForeign,
       spaceEntitled,
       tokenExpired,
       capturesPersisted,
       settled
     >>

IgnoreUnlinkedOrLapsed ==
  /\ settled = FALSE
  /\ secretValid = TRUE
  /\ chatPrivate = TRUE
  /\ (spaceEntitled = FALSE \/ tokenExpired = TRUE \/ chatBoundForeign = TRUE)
  /\ linkBound = FALSE
  /\ settled' = TRUE
  /\ UNCHANGED <<
       secretValid,
       chatPrivate,
       chatBoundForeign,
       spaceEntitled,
       tokenExpired,
       tokenClaims,
       linkBound,
       capturesPersisted
     >>

CaptureLinkedUpdate ==
  /\ settled = FALSE
  /\ secretValid = TRUE
  /\ chatPrivate = TRUE
  /\ spaceEntitled = TRUE
  /\ linkBound = TRUE
  /\ capturesPersisted = 0
  /\ capturesPersisted' = capturesPersisted + 1
  /\ settled' = TRUE
  /\ UNCHANGED <<
       secretValid,
       chatPrivate,
       chatBoundForeign,
       spaceEntitled,
       tokenExpired,
       tokenClaims,
       linkBound
     >>

DeduplicateUpdate ==
  /\ settled = TRUE
  /\ UNCHANGED vars

Next ==
  \/ RejectUnauthorized
  \/ ClaimLinkToken
  \/ IgnoreUnlinkedOrLapsed
  \/ CaptureLinkedUpdate
  \/ DeduplicateUpdate

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(
       RejectUnauthorized
         \/ ClaimLinkToken
         \/ IgnoreUnlinkedOrLapsed
         \/ CaptureLinkedUpdate
     )

TypeOK ==
  /\ secretValid \in BOOLEAN
  /\ chatPrivate \in BOOLEAN
  /\ chatBoundForeign \in BOOLEAN
  /\ spaceEntitled \in BOOLEAN
  /\ tokenExpired \in BOOLEAN
  /\ tokenClaims \in 0..2
  /\ linkBound \in BOOLEAN
  /\ capturesPersisted \in 0..2
  /\ settled \in BOOLEAN

UnauthorizedNeverWrites ==
  (secretValid = FALSE \/ chatPrivate = FALSE \/ spaceEntitled = FALSE \/ chatBoundForeign = TRUE) =>
    (linkBound = FALSE /\ capturesPersisted = 0)

TokenClaimedAtMostOnce ==
  /\ tokenClaims <= 1
  /\ (tokenExpired = TRUE => linkBound = FALSE)

UpdateDeduplicated ==
  capturesPersisted <= 1

EventuallySettled ==
  <>(settled = TRUE)

====
