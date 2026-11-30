---- MODULE B09WebReader ----
EXTENDS Naturals

VARIABLES loaded, restored, armed, savedProgress, clobberedZero, anchorState, trpcCalls, v1Calls, rawControls, axeErrors, verified

vars == <<loaded, restored, armed, savedProgress, clobberedZero, anchorState, trpcCalls, v1Calls, rawControls, axeErrors, verified>>

TypeOK ==
  /\ loaded \in BOOLEAN
  /\ restored \in BOOLEAN
  /\ armed \in BOOLEAN
  /\ savedProgress \in 0..10
  /\ clobberedZero \in BOOLEAN
  /\ anchorState \in {"none", "exact", "reanchored", "unanchored"}
  /\ trpcCalls \in 0..6
  /\ v1Calls \in 0..1
  /\ rawControls \in 0..1
  /\ axeErrors \in 0..1
  /\ verified \in BOOLEAN

Init ==
  /\ loaded = FALSE
  /\ restored = FALSE
  /\ armed = FALSE
  /\ savedProgress = 6
  /\ clobberedZero = FALSE
  /\ anchorState = "none"
  /\ trpcCalls = 0
  /\ v1Calls = 0
  /\ rawControls = 0
  /\ axeErrors = 0
  /\ verified = FALSE

LoadDocument ==
  /\ ~loaded
  /\ trpcCalls < 6
  /\ loaded' = TRUE
  /\ trpcCalls' = trpcCalls + 1
  /\ UNCHANGED <<restored, armed, savedProgress, clobberedZero, anchorState, v1Calls, rawControls, axeErrors, verified>>

RestoreScroll ==
  /\ loaded
  /\ ~restored
  /\ restored' = TRUE
  /\ armed' = TRUE
  /\ UNCHANGED <<loaded, savedProgress, clobberedZero, anchorState, trpcCalls, v1Calls, rawControls, axeErrors, verified>>

InitialScrollBeforeRestore ==
  /\ loaded
  /\ ~restored
  /\ armed
  /\ trpcCalls < 6
  /\ savedProgress' = 0
  /\ clobberedZero' = TRUE
  /\ trpcCalls' = trpcCalls + 1
  /\ UNCHANGED <<loaded, restored, armed, anchorState, v1Calls, rawControls, axeErrors, verified>>

SaveProgress ==
  /\ loaded
  /\ armed
  /\ savedProgress < 9
  /\ trpcCalls < 6
  /\ savedProgress' = 9
  /\ trpcCalls' = trpcCalls + 1
  /\ UNCHANGED <<loaded, restored, armed, clobberedZero, anchorState, v1Calls, rawControls, axeErrors, verified>>

CreateAnchor ==
  /\ loaded
  /\ anchorState = "none"
  /\ trpcCalls < 6
  /\ anchorState' = "exact"
  /\ trpcCalls' = trpcCalls + 1
  /\ UNCHANGED <<loaded, restored, armed, savedProgress, clobberedZero, v1Calls, rawControls, axeErrors, verified>>

ReanchorSnapshot ==
  /\ anchorState = "exact"
  /\ anchorState' = "reanchored"
  /\ UNCHANGED <<loaded, restored, armed, savedProgress, clobberedZero, trpcCalls, v1Calls, rawControls, axeErrors, verified>>

VerifyReader ==
  /\ ~verified
  /\ loaded
  /\ restored
  /\ savedProgress = 9
  /\ anchorState = "reanchored"
  /\ trpcCalls > 0
  /\ v1Calls = 0
  /\ rawControls = 0
  /\ axeErrors = 0
  /\ verified' = TRUE
  /\ UNCHANGED <<loaded, restored, armed, savedProgress, clobberedZero, anchorState, trpcCalls, v1Calls, rawControls, axeErrors>>

Stutter ==
  /\ verified
  /\ UNCHANGED vars

Next ==
  \/ LoadDocument
  \/ RestoreScroll
  \/ InitialScrollBeforeRestore
  \/ SaveProgress
  \/ CreateAnchor
  \/ ReanchorSnapshot
  \/ VerifyReader
  \/ Stutter

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

ZeroV1Calls ==
  v1Calls = 0

RestoreBeforeWrite ==
  armed => restored

NeverClobbersSavedProgress ==
  ~clobberedZero

VerifiedRequiresCleanGates ==
  verified => (rawControls = 0 /\ axeErrors = 0 /\ v1Calls = 0 /\ trpcCalls > 0)

EventuallyVerified == <>(verified)
====
