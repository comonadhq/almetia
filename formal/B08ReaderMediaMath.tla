------------------------- MODULE B08ReaderMediaMath -------------------------
EXTENDS Integers

Docs == {1, 2}
Media == {1, 2}
CAP == 4
MaxClock == 4
Epochs == 1..2

\* Doc 1 uses shared Media 1 (size 1 + media 2 = 3).
\* Doc 2 uses shared Media 1 and exclusive Media 2 (size 1 + media 2 + media 1 = 4).
\* Caching both Docs together totals 5 bytes (1 + 1 + 2 + 1) > CAP (4),
\* forcing LRU eviction of the older Document while keeping shared Media 1 on disk.
DocUsesMedia(d, m) ==
  (d = 1 /\ m = 1) \/ (d = 2 /\ m \in {1, 2})

DocSize(d) == 1
MediaSize(m) == IF m = 1 THEN 2 ELSE 1

VARIABLES
  docCached,
  docClock,
  clock,
  mediaOnDisk,
  mediaEverCached,
  mediaDimKept,
  urlEpoch,
  signedUrlEpoch,
  retriedEpoch,
  figureState

vars == <<
  docCached,
  docClock,
  clock,
  mediaOnDisk,
  mediaEverCached,
  mediaDimKept,
  urlEpoch,
  signedUrlEpoch,
  retriedEpoch,
  figureState
>>

TotalBytesFor(dc, md) ==
  (IF dc[1] THEN DocSize(1) ELSE 0) +
  (IF dc[2] THEN DocSize(2) ELSE 0) +
  (IF md[1] THEN MediaSize(1) ELSE 0) +
  (IF md[2] THEN MediaSize(2) ELSE 0)

Init ==
  /\ docCached = [d \in Docs |-> FALSE]
  /\ docClock = [d \in Docs |-> 0]
  /\ clock = 0
  /\ mediaOnDisk = [m \in Media |-> FALSE]
  /\ mediaEverCached = [m \in Media |-> FALSE]
  /\ mediaDimKept = [m \in Media |-> FALSE]
  /\ urlEpoch = 1
  /\ signedUrlEpoch = 0
  /\ retriedEpoch = 0
  /\ figureState = "loading"

CacheDocument(d) ==
  /\ d \in Docs
  /\ ~docCached[d]
  /\ clock < MaxClock
  /\ LET other == IF d = 1 THEN 2 ELSE 1
         nextClock == clock + 1
         rawCached == [docCached EXCEPT ![d] = TRUE]
         rawMedia == [m \in Media |-> mediaOnDisk[m] \/ DocUsesMedia(d, m)]
         needsEvict == TotalBytesFor(rawCached, rawMedia) > CAP /\ docCached[other]
         finalCached == IF needsEvict THEN [rawCached EXCEPT ![other] = FALSE] ELSE rawCached
         finalMedia ==
           IF needsEvict
           THEN [m \in Media |->
             IF DocUsesMedia(other, m) /\ ~(\E d2 \in Docs : finalCached[d2] /\ DocUsesMedia(d2, m))
             THEN FALSE
             ELSE rawMedia[m]]
           ELSE rawMedia
     IN
       /\ docCached' = finalCached
       /\ docClock' = [docClock EXCEPT ![d] = nextClock]
       /\ clock' = nextClock
       /\ mediaOnDisk' = finalMedia
       /\ mediaEverCached' = [m \in Media |-> mediaEverCached[m] \/ DocUsesMedia(d, m)]
       /\ mediaDimKept' = [m \in Media |-> mediaDimKept[m] \/ DocUsesMedia(d, m)]
       /\ UNCHANGED <<urlEpoch, signedUrlEpoch, retriedEpoch, figureState>>

TouchDocument(d) ==
  /\ d \in Docs
  /\ docCached[d]
  /\ clock < MaxClock
  /\ docClock' = [docClock EXCEPT ![d] = clock + 1]
  /\ clock' = clock + 1
  /\ UNCHANGED <<
       docCached, mediaOnDisk, mediaEverCached, mediaDimKept,
       urlEpoch, signedUrlEpoch, retriedEpoch, figureState
     >>

ResolveSignedUrl ==
  /\ figureState = "loading"
  /\ signedUrlEpoch' = urlEpoch
  /\ figureState' = "ready"
  /\ UNCHANGED <<
       docCached, docClock, clock, mediaOnDisk, mediaEverCached,
       mediaDimKept, urlEpoch, retriedEpoch
     >>

ExpireSignedUrl ==
  /\ urlEpoch = 1
  /\ urlEpoch' = 2
  /\ UNCHANGED <<
       docCached, docClock, clock, mediaOnDisk, mediaEverCached,
       mediaDimKept, signedUrlEpoch, retriedEpoch, figureState
     >>

ImageLoadError ==
  /\ figureState = "ready"
  /\ signedUrlEpoch > 0
  /\ IF retriedEpoch # signedUrlEpoch
     THEN /\ retriedEpoch' = signedUrlEpoch
          /\ signedUrlEpoch' = urlEpoch
          /\ figureState' = "ready"
     ELSE /\ retriedEpoch' = retriedEpoch
          /\ signedUrlEpoch' = signedUrlEpoch
          /\ figureState' = "fallback"
  /\ UNCHANGED <<
       docCached, docClock, clock, mediaOnDisk, mediaEverCached,
       mediaDimKept, urlEpoch
     >>

ReloadFigure ==
  /\ figureState = "fallback"
  /\ figureState' = "loading"
  /\ signedUrlEpoch' = 0
  /\ retriedEpoch' = 0
  /\ UNCHANGED <<
       docCached, docClock, clock, mediaOnDisk, mediaEverCached,
       mediaDimKept, urlEpoch
     >>

WipeCache ==
  /\ clock > 0
  /\ docCached' = [d \in Docs |-> FALSE]
  /\ docClock' = [d \in Docs |-> 0]
  /\ clock' = 0
  /\ mediaOnDisk' = [m \in Media |-> FALSE]
  /\ mediaEverCached' = [m \in Media |-> FALSE]
  /\ mediaDimKept' = [m \in Media |-> FALSE]
  /\ UNCHANGED <<urlEpoch, signedUrlEpoch, retriedEpoch, figureState>>

Next ==
  \/ \E d \in Docs : CacheDocument(d)
  \/ \E d \in Docs : TouchDocument(d)
  \/ ResolveSignedUrl
  \/ ExpireSignedUrl
  \/ ImageLoadError
  \/ ReloadFigure
  \/ WipeCache

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ docCached \in [Docs -> BOOLEAN]
  /\ docClock \in [Docs -> 0..MaxClock]
  /\ clock \in 0..MaxClock
  /\ mediaOnDisk \in [Media -> BOOLEAN]
  /\ mediaEverCached \in [Media -> BOOLEAN]
  /\ mediaDimKept \in [Media -> BOOLEAN]
  /\ urlEpoch \in Epochs
  /\ signedUrlEpoch \in 0..2
  /\ retriedEpoch \in 0..2
  /\ figureState \in {"loading", "ready", "fallback"}

CacheWithinCap ==
  TotalBytesFor(docCached, mediaOnDisk) <= CAP

SharedMediaNeverDeletedWhileReferenced ==
  \A d \in Docs : \A m \in Media :
    (docCached[d] /\ DocUsesMedia(d, m)) => mediaOnDisk[m]

EvictedMediaKeepsDimensions ==
  \A m \in Media :
    (mediaEverCached[m] /\ ~mediaOnDisk[m]) => mediaDimKept[m]

SingleRetryNoInfiniteLoop ==
  /\ (figureState = "ready" => signedUrlEpoch > 0)
  /\ retriedEpoch <= urlEpoch

=============================================================================
