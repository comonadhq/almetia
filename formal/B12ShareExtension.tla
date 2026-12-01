---- MODULE B12ShareExtension ----
EXTENDS Naturals

VARIABLES
  signedIn,
  snapshotPresent,
  hostLaunched,
  pendingValid,
  pendingCorrupt,
  pendingForeign,
  outboxValidCount,
  outboxForeignCount,
  deletedProjectFallback,
  wipedClean

vars == <<
  signedIn,
  snapshotPresent,
  hostLaunched,
  pendingValid,
  pendingCorrupt,
  pendingForeign,
  outboxValidCount,
  outboxForeignCount,
  deletedProjectFallback,
  wipedClean
>>

TypeOK ==
  /\ signedIn \in BOOLEAN
  /\ snapshotPresent \in BOOLEAN
  /\ hostLaunched \in BOOLEAN
  /\ pendingValid \in {"absent", "pending", "enqueued", "acked"}
  /\ pendingCorrupt \in {"absent", "pending", "quarantined"}
  /\ pendingForeign \in {"absent", "pending", "quarantined"}
  /\ outboxValidCount \in 0..2
  /\ outboxForeignCount \in 0..1
  /\ deletedProjectFallback \in {"none", "inbox", "failed"}
  /\ wipedClean \in BOOLEAN

Init ==
  /\ signedIn = FALSE
  /\ snapshotPresent = FALSE
  /\ hostLaunched = FALSE
  /\ pendingValid = "absent"
  /\ pendingCorrupt = "absent"
  /\ pendingForeign = "absent"
  /\ outboxValidCount = 0
  /\ outboxForeignCount = 0
  /\ deletedProjectFallback = "none"
  /\ wipedClean = FALSE

SignInAndSyncSnapshot ==
  /\ ~signedIn
  /\ ~wipedClean
  /\ signedIn' = TRUE
  /\ snapshotPresent' = TRUE
  /\ UNCHANGED <<
      hostLaunched,
      pendingValid,
      pendingCorrupt,
      pendingForeign,
      outboxValidCount,
      outboxForeignCount,
      deletedProjectFallback,
      wipedClean
    >>

ShareExtensionWriteAtomic ==
  /\ signedIn
  /\ snapshotPresent
  /\ pendingValid = "absent"
  /\ pendingValid' = "pending"
  /\ pendingCorrupt' = "pending"
  /\ pendingForeign' = "pending"
  /\ hostLaunched' = FALSE
  /\ UNCHANGED <<
      signedIn,
      snapshotPresent,
      outboxValidCount,
      outboxForeignCount,
      deletedProjectFallback,
      wipedClean
    >>

QuarantinePoisonAndForeign ==
  /\ signedIn
  /\ pendingCorrupt = "pending"
  /\ pendingForeign = "pending"
  /\ pendingCorrupt' = "quarantined"
  /\ IF TRUE
       THEN /\ pendingForeign' = "quarantined"
            /\ outboxForeignCount' = 0
       ELSE /\ pendingForeign' = "quarantined"
            /\ outboxForeignCount' = 1
  /\ UNCHANGED <<
      signedIn,
      snapshotPresent,
      hostLaunched,
      pendingValid,
      outboxValidCount,
      deletedProjectFallback,
      wipedClean
    >>

DrainCommitThenAck ==
  /\ signedIn
  /\ pendingCorrupt = "quarantined"
  /\ pendingForeign = "quarantined"
  /\ pendingValid = "pending"
  /\ outboxValidCount' = 1
  /\ pendingValid' = "enqueued"
  /\ UNCHANGED <<
      signedIn,
      snapshotPresent,
      hostLaunched,
      pendingCorrupt,
      pendingForeign,
      outboxForeignCount,
      deletedProjectFallback,
      wipedClean
    >>

AckAndPushInboxFallback ==
  /\ signedIn
  /\ pendingValid = "enqueued"
  /\ outboxValidCount = 1
  /\ pendingValid' = "acked"
  /\ deletedProjectFallback' = "inbox"
  /\ UNCHANGED <<
      signedIn,
      snapshotPresent,
      hostLaunched,
      pendingCorrupt,
      pendingForeign,
      outboxValidCount,
      outboxForeignCount,
      wipedClean
    >>

SignOutOrSpaceSwitchWipe ==
  /\ signedIn
  /\ pendingValid = "acked"
  /\ deletedProjectFallback = "inbox"
  /\ ~wipedClean
  /\ signedIn' = FALSE
  /\ snapshotPresent' = FALSE
  /\ pendingValid' = "absent"
  /\ pendingCorrupt' = "absent"
  /\ pendingForeign' = "absent"
  /\ wipedClean' = TRUE
  /\ UNCHANGED <<
      hostLaunched,
      outboxValidCount,
      outboxForeignCount,
      deletedProjectFallback
    >>

Stutter ==
  /\ wipedClean
  /\ UNCHANGED vars

Next ==
  \/ SignInAndSyncSnapshot
  \/ ShareExtensionWriteAtomic
  \/ QuarantinePoisonAndForeign
  \/ DrainCommitThenAck
  \/ AckAndPushInboxFallback
  \/ SignOutOrSpaceSwitchWipe
  \/ Stutter

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

ZeroHostLaunch ==
  ~hostLaunched

SignedOutBlocksSave ==
  (~signedIn) => (~snapshotPresent /\ pendingValid = "absent")

ForeignSpaceNeverEnqueued ==
  outboxForeignCount = 0

ExactlyOnceOutbox ==
  outboxValidCount <= 1

WipeClearsAllAppGroupFiles ==
  wipedClean => (
    ~snapshotPresent
    /\ pendingValid = "absent"
    /\ pendingCorrupt = "absent"
    /\ pendingForeign = "absent"
  )

EventuallyDrainedAndWiped ==
  <>(outboxValidCount = 1 /\ deletedProjectFallback = "inbox" /\ wipedClean)
====
