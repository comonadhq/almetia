---- MODULE B26YouTube ----
EXTENDS Naturals

MaxSnapshots == 2

VARIABLES
  validVideoId,
  oembedFetched,
  timedtextCalls,
  documentReady,
  snapshotCount,
  highlightAnchorsIntact,
  transcriptAttached,
  settled

vars == <<
  validVideoId,
  oembedFetched,
  timedtextCalls,
  documentReady,
  snapshotCount,
  highlightAnchorsIntact,
  transcriptAttached,
  settled
>>

Init ==
  /\ validVideoId \in BOOLEAN
  /\ oembedFetched = FALSE
  /\ timedtextCalls = 0
  /\ documentReady = FALSE
  /\ snapshotCount = 0
  /\ highlightAnchorsIntact = TRUE
  /\ transcriptAttached = FALSE
  /\ settled = FALSE

RejectMalformedVideo ==
  /\ settled = FALSE
  /\ validVideoId = FALSE
  /\ settled' = TRUE
  /\ UNCHANGED <<
       validVideoId,
       oembedFetched,
       timedtextCalls,
       documentReady,
       snapshotCount,
       highlightAnchorsIntact,
       transcriptAttached
     >>

CacheViaOEmbed ==
  /\ settled = FALSE
  /\ validVideoId = TRUE
  /\ oembedFetched = FALSE
  /\ oembedFetched' = TRUE
  /\ documentReady' = TRUE
  /\ snapshotCount' = snapshotCount + 1
  /\ UNCHANGED <<
       validVideoId,
       timedtextCalls,
       highlightAnchorsIntact,
       transcriptAttached,
       settled
     >>

AttachSanitizedTranscript ==
  /\ settled = FALSE
  /\ validVideoId = TRUE
  /\ oembedFetched = TRUE
  /\ snapshotCount < MaxSnapshots
  /\ transcriptAttached' = TRUE
  /\ snapshotCount' = snapshotCount + 1
  /\ settled' = TRUE
  /\ UNCHANGED <<
       validVideoId,
       oembedFetched,
       timedtextCalls,
       documentReady,
       highlightAnchorsIntact
     >>

FinishWithoutTranscript ==
  /\ settled = FALSE
  /\ validVideoId = TRUE
  /\ oembedFetched = TRUE
  /\ settled' = TRUE
  /\ UNCHANGED <<
       validVideoId,
       oembedFetched,
       timedtextCalls,
       documentReady,
       snapshotCount,
       highlightAnchorsIntact,
       transcriptAttached
     >>

StaySettled ==
  /\ settled = TRUE
  /\ UNCHANGED vars

Next ==
  \/ RejectMalformedVideo
  \/ CacheViaOEmbed
  \/ AttachSanitizedTranscript
  \/ FinishWithoutTranscript
  \/ StaySettled

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(
       RejectMalformedVideo
         \/ CacheViaOEmbed
         \/ AttachSanitizedTranscript
         \/ FinishWithoutTranscript
     )

TypeOK ==
  /\ validVideoId \in BOOLEAN
  /\ oembedFetched \in BOOLEAN
  /\ timedtextCalls \in 0..1
  /\ documentReady \in BOOLEAN
  /\ snapshotCount \in 0..MaxSnapshots
  /\ highlightAnchorsIntact \in BOOLEAN
  /\ transcriptAttached \in BOOLEAN
  /\ settled \in BOOLEAN

ZeroTimedtextAccess ==
  timedtextCalls = 0

MalformedNeverCaches ==
  validVideoId = FALSE => (oembedFetched = FALSE /\ documentReady = FALSE /\ snapshotCount = 0)

SnapshotsAppendOnly ==
  /\ highlightAnchorsIntact = TRUE
  /\ (transcriptAttached = TRUE => snapshotCount >= 2)
  /\ (oembedFetched = TRUE => documentReady = TRUE)

EventuallySettled ==
  <>(settled = TRUE)

====
