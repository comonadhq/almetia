---- MODULE MobileReadingPatternsS1 ----
EXTENDS Naturals, FiniteSets

Spaces == {"space_a", "space_b"}
SearchSources == {"online", "fts5"}
TriageStates == {"inbox", "later", "archived", "discarded"}
Projects == {"none", "proj_a"}
CaptureIntents == {"intent_1"}
Revisions == {1, 2}

VARIABLES
  activeSpace,
  searchSource,
  searchCursor,
  lastSearchSpace,
  lastSearchSource,
  docPinned,
  cacheRootHasMedia,
  docRootHasMedia,
  sharedRefCount,
  autoCachePaused,
  pendingMediaPurge,
  signedIn,
  docReadingStatus,
  docRevision,
  undoActive,
  undoPreviousStatus,
  undoAppliedStatus,
  undoBaseRevision,
  undoExpired,
  captureKeysIssued,
  captureEventsCount

vars == <<
  activeSpace,
  searchSource,
  searchCursor,
  lastSearchSpace,
  lastSearchSource,
  docPinned,
  cacheRootHasMedia,
  docRootHasMedia,
  sharedRefCount,
  autoCachePaused,
  pendingMediaPurge,
  signedIn,
  docReadingStatus,
  docRevision,
  undoActive,
  undoPreviousStatus,
  undoAppliedStatus,
  undoBaseRevision,
  undoExpired,
  captureKeysIssued,
  captureEventsCount
>>

TypeOK ==
  /\ activeSpace \in Spaces
  /\ searchSource \in SearchSources
  /\ searchCursor \in {0, 1}
  /\ lastSearchSpace \in Spaces
  /\ lastSearchSource \in SearchSources
  /\ docPinned \in BOOLEAN
  /\ cacheRootHasMedia \in BOOLEAN
  /\ docRootHasMedia \in BOOLEAN
  /\ sharedRefCount \in {0, 1, 2}
  /\ autoCachePaused \in BOOLEAN
  /\ pendingMediaPurge \in BOOLEAN
  /\ signedIn \in BOOLEAN
  /\ docReadingStatus \in TriageStates
  /\ docRevision \in Revisions
  /\ undoActive \in BOOLEAN
  /\ undoPreviousStatus \in TriageStates
  /\ undoAppliedStatus \in TriageStates
  /\ undoBaseRevision \in Revisions
  /\ undoExpired \in BOOLEAN
  /\ captureKeysIssued \in SUBSET (Spaces \X CaptureIntents \X Projects)
  /\ captureEventsCount \in 0..4

Init ==
  /\ activeSpace = "space_a"
  /\ searchSource = "online"
  /\ searchCursor = 0
  /\ lastSearchSpace = "space_a"
  /\ lastSearchSource = "online"
  /\ docPinned = FALSE
  /\ cacheRootHasMedia = TRUE
  /\ docRootHasMedia = FALSE
  /\ sharedRefCount = 2
  /\ autoCachePaused = FALSE
  /\ pendingMediaPurge = FALSE
  /\ signedIn = TRUE
  /\ docReadingStatus = "inbox"
  /\ docRevision = 1
  /\ undoActive = FALSE
  /\ undoPreviousStatus = "inbox"
  /\ undoAppliedStatus = "inbox"
  /\ undoBaseRevision = 1
  /\ undoExpired = FALSE
  /\ captureKeysIssued = {}
  /\ captureEventsCount = 0

SearchPage(src) ==
  /\ signedIn
  /\ src \in SearchSources
  /\ IF src /= searchSource THEN
       /\ searchSource' = src
       /\ searchCursor' = 0
     ELSE
       /\ searchSource' = searchSource
       /\ searchCursor' = 1
  /\ lastSearchSpace' = activeSpace
  /\ lastSearchSource' = src
  /\ UNCHANGED <<
       activeSpace, docPinned, cacheRootHasMedia, docRootHasMedia,
       sharedRefCount, autoCachePaused, pendingMediaPurge, signedIn,
       docReadingStatus, docRevision, undoActive, undoPreviousStatus,
       undoAppliedStatus, undoBaseRevision, undoExpired,
       captureKeysIssued, captureEventsCount
     >>

SwitchSpace(sp) ==
  /\ sp \in Spaces
  /\ sp /= activeSpace
  /\ activeSpace' = sp
  /\ lastSearchSpace' = sp
  /\ searchCursor' = 0
  /\ docPinned' = FALSE
  /\ cacheRootHasMedia' = FALSE
  /\ docRootHasMedia' = FALSE
  /\ sharedRefCount' = 0
  /\ autoCachePaused' = FALSE
  /\ pendingMediaPurge' = FALSE
  /\ undoActive' = FALSE
  /\ UNCHANGED <<
       searchSource, lastSearchSource, signedIn, docReadingStatus,
       docRevision, undoPreviousStatus, undoAppliedStatus, undoBaseRevision,
       undoExpired, captureKeysIssued, captureEventsCount
     >>

PinDocumentOffline ==
  /\ signedIn
  /\ ~docPinned
  /\ cacheRootHasMedia
  /\ docPinned' = TRUE
  /\ docRootHasMedia' = TRUE
  /\ UNCHANGED <<
       activeSpace, searchSource, searchCursor, lastSearchSpace,
       lastSearchSource, cacheRootHasMedia, sharedRefCount, autoCachePaused,
       pendingMediaPurge, signedIn, docReadingStatus, docRevision,
       undoActive, undoPreviousStatus, undoAppliedStatus, undoBaseRevision,
       undoExpired, captureKeysIssued, captureEventsCount
     >>

EvictUnpinnedCache ==
  /\ signedIn
  /\ cacheRootHasMedia' = FALSE
  /\ autoCachePaused' = docPinned
  /\ sharedRefCount' = IF docPinned THEN 1 ELSE 0
  /\ UNCHANGED <<
       activeSpace, searchSource, searchCursor, lastSearchSpace,
       lastSearchSource, docPinned, docRootHasMedia, pendingMediaPurge,
       signedIn, docReadingStatus, docRevision, undoActive,
       undoPreviousStatus, undoAppliedStatus, undoBaseRevision, undoExpired,
       captureKeysIssued, captureEventsCount
     >>

UnpinDocumentOffline ==
  /\ signedIn
  /\ docPinned
  /\ docPinned' = FALSE
  /\ docRootHasMedia' = FALSE
  /\ sharedRefCount' = IF cacheRootHasMedia THEN 1 ELSE 0
  /\ autoCachePaused' = FALSE
  /\ UNCHANGED <<
       activeSpace, searchSource, searchCursor, lastSearchSpace,
       lastSearchSource, cacheRootHasMedia, pendingMediaPurge, signedIn,
       docReadingStatus, docRevision, undoActive, undoPreviousStatus,
       undoAppliedStatus, undoBaseRevision, undoExpired,
       captureKeysIssued, captureEventsCount
     >>

SignOutWithPurgeFailure ==
  /\ signedIn
  /\ signedIn' = FALSE
  /\ docPinned' = FALSE
  /\ pendingMediaPurge' = TRUE
  /\ undoActive' = FALSE
  /\ searchCursor' = 0
  /\ UNCHANGED <<
       activeSpace, searchSource, lastSearchSpace, lastSearchSource,
       cacheRootHasMedia, docRootHasMedia, sharedRefCount, autoCachePaused,
       docReadingStatus, docRevision, undoPreviousStatus, undoAppliedStatus,
       undoBaseRevision, undoExpired, captureKeysIssued, captureEventsCount
     >>

RecoverPendingPurgeOnRestart ==
  /\ pendingMediaPurge
  /\ cacheRootHasMedia' = FALSE
  /\ docRootHasMedia' = FALSE
  /\ sharedRefCount' = 0
  /\ autoCachePaused' = FALSE
  /\ pendingMediaPurge' = FALSE
  /\ UNCHANGED <<
       activeSpace, searchSource, searchCursor, lastSearchSpace,
       lastSearchSource, docPinned, signedIn, docReadingStatus, docRevision,
       undoActive, undoPreviousStatus, undoAppliedStatus, undoBaseRevision,
       undoExpired, captureKeysIssued, captureEventsCount
     >>

TriageDocument(nextStatus) ==
  /\ signedIn
  /\ nextStatus \in TriageStates
  /\ nextStatus /= docReadingStatus
  /\ undoActive' = TRUE
  /\ undoPreviousStatus' = docReadingStatus
  /\ undoAppliedStatus' = nextStatus
  /\ undoBaseRevision' = docRevision
  /\ undoExpired' = FALSE
  /\ docReadingStatus' = nextStatus
  /\ UNCHANGED <<
       activeSpace, searchSource, searchCursor, lastSearchSpace,
       lastSearchSource, docPinned, cacheRootHasMedia, docRootHasMedia,
       sharedRefCount, autoCachePaused, pendingMediaPurge, signedIn,
       docRevision, captureKeysIssued, captureEventsCount
     >>

ConcurrentServerPull ==
  /\ signedIn
  /\ docRevision = 1
  /\ docRevision' = 2
  /\ UNCHANGED <<
       activeSpace, searchSource, searchCursor, lastSearchSpace,
       lastSearchSource, docPinned, cacheRootHasMedia, docRootHasMedia,
       sharedRefCount, autoCachePaused, pendingMediaPurge, signedIn,
       docReadingStatus, undoActive, undoPreviousStatus, undoAppliedStatus,
       undoBaseRevision, undoExpired, captureKeysIssued, captureEventsCount
     >>

ExpireUndoToast ==
  /\ undoActive
  /\ ~undoExpired
  /\ undoExpired' = TRUE
  /\ UNCHANGED <<
       activeSpace, searchSource, searchCursor, lastSearchSpace,
       lastSearchSource, docPinned, cacheRootHasMedia, docRootHasMedia,
       sharedRefCount, autoCachePaused, pendingMediaPurge, signedIn,
       docReadingStatus, docRevision, undoActive, undoPreviousStatus,
       undoAppliedStatus, undoBaseRevision, captureKeysIssued,
       captureEventsCount
     >>

ApplyRevisionBoundUndo ==
  /\ signedIn
  /\ undoActive
  /\ ~undoExpired
  /\ docRevision = undoBaseRevision
  /\ docReadingStatus = undoAppliedStatus
  /\ docReadingStatus' = undoPreviousStatus
  /\ undoActive' = FALSE
  /\ UNCHANGED <<
       activeSpace, searchSource, searchCursor, lastSearchSpace,
       lastSearchSource, docPinned, cacheRootHasMedia, docRootHasMedia,
       sharedRefCount, autoCachePaused, pendingMediaPurge, signedIn,
       docRevision, undoPreviousStatus, undoAppliedStatus, undoBaseRevision,
       undoExpired, captureKeysIssued, captureEventsCount
     >>

SubmitCapture(proj) ==
  /\ signedIn
  /\ proj \in Projects
  /\ LET k == <<activeSpace, "intent_1", proj>>
     IN IF k \in captureKeysIssued THEN
          UNCHANGED <<captureKeysIssued, captureEventsCount>>
        ELSE
          /\ captureKeysIssued' = captureKeysIssued \cup {k}
          /\ captureEventsCount' = captureEventsCount + 1
  /\ UNCHANGED <<
       activeSpace, searchSource, searchCursor, lastSearchSpace,
       lastSearchSource, docPinned, cacheRootHasMedia, docRootHasMedia,
       sharedRefCount, autoCachePaused, pendingMediaPurge, signedIn,
       docReadingStatus, docRevision, undoActive, undoPreviousStatus,
       undoAppliedStatus, undoBaseRevision, undoExpired
     >>

Next ==
  \/ \E src \in SearchSources : SearchPage(src)
  \/ \E sp \in Spaces : SwitchSpace(sp)
  \/ PinDocumentOffline
  \/ EvictUnpinnedCache
  \/ UnpinDocumentOffline
  \/ SignOutWithPurgeFailure
  \/ RecoverPendingPurgeOnRestart
  \/ \E st \in TriageStates : TriageDocument(st)
  \/ ConcurrentServerPull
  \/ ExpireUndoToast
  \/ ApplyRevisionBoundUndo
  \/ \E proj \in Projects : SubmitCapture(proj)

Spec == Init /\ [][Next]_vars

NoStaleSpaceOrSourceLeak ==
  /\ lastSearchSpace = activeSpace
  /\ lastSearchSource = searchSource

PinnedSurvivesEviction ==
  /\ docPinned => (docRootHasMedia /\ sharedRefCount >= 1)
  /\ (cacheRootHasMedia \/ docRootHasMedia) => (sharedRefCount >= 1 \/ pendingMediaPurge)

SignOutRecoversBothRoots ==
  (~signedIn /\ ~pendingMediaPurge) => (~cacheRootHasMedia /\ ~docRootHasMedia)

RevisionBoundUndoSafety ==
  (undoActive /\ ~undoExpired /\ docRevision = undoBaseRevision) =>
    (docReadingStatus = undoAppliedStatus)

IntentDedupOneKey ==
  captureEventsCount = Cardinality(captureKeysIssued)

====
