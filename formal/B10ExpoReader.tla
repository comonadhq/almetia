---- MODULE B10ExpoReader ----
EXTENDS Naturals

VARIABLES
  pinnedOpen,
  readDocState,
  unreadDocState,
  neverDocState,
  highlightsIntact,
  anchorExact,
  autoCachePaused,
  refetchAbortedWrite,
  refetchedFull

vars == <<
  pinnedOpen,
  readDocState,
  unreadDocState,
  neverDocState,
  highlightsIntact,
  anchorExact,
  autoCachePaused,
  refetchAbortedWrite,
  refetchedFull
>>

TypeOK ==
  /\ pinnedOpen \in BOOLEAN
  /\ readDocState \in {"downloaded", "evicted"}
  /\ unreadDocState \in {"downloaded", "evicted"}
  /\ neverDocState \in {"not_downloaded", "evicted"}
  /\ highlightsIntact \in BOOLEAN
  /\ anchorExact \in BOOLEAN
  /\ autoCachePaused \in BOOLEAN
  /\ refetchAbortedWrite \in BOOLEAN
  /\ refetchedFull \in BOOLEAN

Init ==
  /\ pinnedOpen = TRUE
  /\ readDocState = "downloaded"
  /\ unreadDocState = "downloaded"
  /\ neverDocState = "not_downloaded"
  /\ highlightsIntact = TRUE
  /\ anchorExact = FALSE
  /\ autoCachePaused = FALSE
  /\ refetchAbortedWrite = FALSE
  /\ refetchedFull = FALSE

SelectAndAnchor ==
  /\ ~anchorExact
  /\ readDocState = "downloaded"
  /\ anchorExact' = TRUE
  /\ UNCHANGED <<
      pinnedOpen,
      readDocState,
      unreadDocState,
      neverDocState,
      highlightsIntact,
      autoCachePaused,
      refetchAbortedWrite,
      refetchedFull
    >>

UnpinAndEvictRead ==
  /\ anchorExact
  /\ pinnedOpen
  /\ readDocState = "downloaded"
  /\ pinnedOpen' = FALSE
  /\ IF ~pinnedOpen'
       THEN /\ readDocState' = "evicted"
            /\ unreadDocState' = "downloaded"
            /\ highlightsIntact' = TRUE
       ELSE /\ readDocState' = "downloaded"
            /\ unreadDocState' = "evicted"
            /\ highlightsIntact' = TRUE
  /\ UNCHANGED <<
      neverDocState,
      anchorExact,
      autoCachePaused,
      refetchAbortedWrite,
      refetchedFull
    >>

PauseOnUnreadOverflow ==
  /\ readDocState = "evicted"
  /\ ~autoCachePaused
  /\ autoCachePaused' = TRUE
  /\ neverDocState' = "not_downloaded"
  /\ UNCHANGED <<
      pinnedOpen,
      readDocState,
      unreadDocState,
      highlightsIntact,
      anchorExact,
      refetchAbortedWrite,
      refetchedFull
    >>

RefetchEvictedDocument ==
  /\ readDocState = "evicted"
  /\ autoCachePaused
  /\ ~refetchedFull
  /\ readDocState' = "downloaded"
  /\ refetchedFull' = TRUE
  /\ refetchAbortedWrite' = FALSE
  /\ UNCHANGED <<
      pinnedOpen,
      unreadDocState,
      neverDocState,
      highlightsIntact,
      anchorExact,
      autoCachePaused
    >>

Stutter ==
  /\ refetchedFull
  /\ UNCHANGED vars

Next ==
  \/ SelectAndAnchor
  \/ UnpinAndEvictRead
  \/ PauseOnUnreadOverflow
  \/ RefetchEvictedDocument
  \/ Stutter

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

UnreadNeverEvicted ==
  unreadDocState = "downloaded"

HighlightsSurviveEviction ==
  highlightsIntact

EvictedSeparateFromNeverDownloaded ==
  neverDocState = "not_downloaded"

AbortedRefetchNeverWrites ==
  ~refetchAbortedWrite

EventuallyRestored ==
  <>(anchorExact /\ refetchedFull)
====
