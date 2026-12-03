---- MODULE B24EmailCapture ----
EXTENDS Naturals

MaxAttachments == 2

VARIABLES
  allowlistActive,
  senderAllowed,
  aliasMatchesProject,
  blockedDiscarded,
  blockedPersistedDocs,
  attachmentsExtracted,
  routedToProject,
  resolvedToInbox,
  captureDone

vars == <<
  allowlistActive,
  senderAllowed,
  aliasMatchesProject,
  blockedDiscarded,
  blockedPersistedDocs,
  attachmentsExtracted,
  routedToProject,
  resolvedToInbox,
  captureDone
>>

Init ==
  /\ allowlistActive \in BOOLEAN
  /\ senderAllowed \in BOOLEAN
  /\ aliasMatchesProject \in BOOLEAN
  /\ blockedDiscarded = 0
  /\ blockedPersistedDocs = 0
  /\ attachmentsExtracted = 0
  /\ routedToProject = FALSE
  /\ resolvedToInbox = FALSE
  /\ captureDone = FALSE

DiscardBlockedSender ==
  /\ captureDone = FALSE
  /\ allowlistActive = TRUE
  /\ senderAllowed = FALSE
  /\ blockedDiscarded' = blockedDiscarded + 1
  /\ captureDone' = TRUE
  /\ UNCHANGED <<
       allowlistActive,
       senderAllowed,
       aliasMatchesProject,
       blockedPersistedDocs,
       attachmentsExtracted,
       routedToProject,
       resolvedToInbox
     >>

ExtractAttachment ==
  /\ captureDone = FALSE
  /\ (allowlistActive = FALSE \/ senderAllowed = TRUE)
  /\ attachmentsExtracted < MaxAttachments
  /\ attachmentsExtracted' = attachmentsExtracted + 1
  /\ UNCHANGED <<
       allowlistActive,
       senderAllowed,
       aliasMatchesProject,
       blockedDiscarded,
       blockedPersistedDocs,
       routedToProject,
       resolvedToInbox,
       captureDone
     >>

RouteToAliasProject ==
  /\ captureDone = FALSE
  /\ (allowlistActive = FALSE \/ senderAllowed = TRUE)
  /\ aliasMatchesProject = TRUE
  /\ routedToProject' = TRUE
  /\ resolvedToInbox' = FALSE
  /\ captureDone' = TRUE
  /\ UNCHANGED <<
       allowlistActive,
       senderAllowed,
       aliasMatchesProject,
       blockedDiscarded,
       blockedPersistedDocs,
       attachmentsExtracted
     >>

FallbackToInbox ==
  /\ captureDone = FALSE
  /\ (allowlistActive = FALSE \/ senderAllowed = TRUE)
  /\ aliasMatchesProject = FALSE
  /\ routedToProject' = FALSE
  /\ resolvedToInbox' = TRUE
  /\ captureDone' = TRUE
  /\ UNCHANGED <<
       allowlistActive,
       senderAllowed,
       aliasMatchesProject,
       blockedDiscarded,
       blockedPersistedDocs,
       attachmentsExtracted
     >>

StayDone ==
  /\ captureDone = TRUE
  /\ UNCHANGED vars

Next ==
  \/ DiscardBlockedSender
  \/ ExtractAttachment
  \/ RouteToAliasProject
  \/ FallbackToInbox
  \/ StayDone

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(DiscardBlockedSender \/ RouteToAliasProject \/ FallbackToInbox)

TypeOK ==
  /\ allowlistActive \in BOOLEAN
  /\ senderAllowed \in BOOLEAN
  /\ aliasMatchesProject \in BOOLEAN
  /\ blockedDiscarded \in 0..1
  /\ blockedPersistedDocs \in 0..1
  /\ attachmentsExtracted \in 0..(MaxAttachments + 1)
  /\ routedToProject \in BOOLEAN
  /\ resolvedToInbox \in BOOLEAN
  /\ captureDone \in BOOLEAN

AttachmentCapHolds ==
  attachmentsExtracted <= MaxAttachments

BlockedSenderNeverPersists ==
  (allowlistActive = TRUE /\ senderAllowed = FALSE) =>
    (blockedPersistedDocs = 0 /\ attachmentsExtracted = 0 /\ routedToProject = FALSE)

AliasRoutingSound ==
  /\ ~(routedToProject /\ resolvedToInbox)
  /\ (routedToProject => aliasMatchesProject = TRUE)

EventuallyDone ==
  <>(captureDone = TRUE)

====
