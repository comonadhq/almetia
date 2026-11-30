---- MODULE B07PortalM2 ----
EXTENDS Naturals

VARIABLES todayLoaded, conflictHandled, draftIntact, conflictLinkReady, projectState, detailView, trpcCalls, v1Calls, rawControls, axeErrors, verified

vars == <<todayLoaded, conflictHandled, draftIntact, conflictLinkReady, projectState, detailView, trpcCalls, v1Calls, rawControls, axeErrors, verified>>

TypeOK ==
  /\ todayLoaded \in BOOLEAN
  /\ conflictHandled \in BOOLEAN
  /\ draftIntact \in BOOLEAN
  /\ conflictLinkReady \in BOOLEAN
  /\ projectState \in {"none", "active", "deleted"}
  /\ detailView \in {"idle", "ready", "not_found"}
  /\ trpcCalls \in 0..6
  /\ v1Calls \in 0..1
  /\ rawControls \in 0..1
  /\ axeErrors \in 0..1
  /\ verified \in BOOLEAN

Init ==
  /\ todayLoaded = FALSE
  /\ conflictHandled = FALSE
  /\ draftIntact = TRUE
  /\ conflictLinkReady = FALSE
  /\ projectState = "none"
  /\ detailView = "idle"
  /\ trpcCalls = 0
  /\ v1Calls = 0
  /\ rawControls = 0
  /\ axeErrors = 0
  /\ verified = FALSE

LoadToday ==
  /\ ~todayLoaded
  /\ trpcCalls < 6
  /\ todayLoaded' = TRUE
  /\ trpcCalls' = trpcCalls + 1
  /\ UNCHANGED <<conflictHandled, draftIntact, conflictLinkReady, projectState, detailView, v1Calls, rawControls, axeErrors, verified>>

TriggerConflict ==
  /\ ~conflictHandled
  /\ trpcCalls < 6
  /\ conflictHandled' = TRUE
  /\ draftIntact' = TRUE
  /\ conflictLinkReady' = TRUE
  /\ trpcCalls' = trpcCalls + 1
  /\ UNCHANGED <<todayLoaded, projectState, detailView, v1Calls, rawControls, axeErrors, verified>>

CreateProject ==
  /\ projectState = "none"
  /\ trpcCalls < 6
  /\ projectState' = "active"
  /\ trpcCalls' = trpcCalls + 1
  /\ UNCHANGED <<todayLoaded, conflictHandled, draftIntact, conflictLinkReady, detailView, v1Calls, rawControls, axeErrors, verified>>

LoadActiveDetail ==
  /\ projectState = "active"
  /\ detailView = "idle"
  /\ trpcCalls < 6
  /\ detailView' = "ready"
  /\ trpcCalls' = trpcCalls + 1
  /\ UNCHANGED <<todayLoaded, conflictHandled, draftIntact, conflictLinkReady, projectState, v1Calls, rawControls, axeErrors, verified>>

DeleteProject ==
  /\ projectState = "active"
  /\ trpcCalls < 6
  /\ projectState' = "deleted"
  /\ detailView' = "idle"
  /\ trpcCalls' = trpcCalls + 1
  /\ UNCHANGED <<todayLoaded, conflictHandled, draftIntact, conflictLinkReady, v1Calls, rawControls, axeErrors, verified>>

LoadDeletedDetail ==
  /\ projectState = "deleted"
  /\ detailView = "idle"
  /\ trpcCalls < 6
  /\ detailView' = "not_found"
  /\ trpcCalls' = trpcCalls + 1
  /\ UNCHANGED <<todayLoaded, conflictHandled, draftIntact, conflictLinkReady, projectState, v1Calls, rawControls, axeErrors, verified>>

VerifyPortal ==
  /\ ~verified
  /\ todayLoaded
  /\ conflictHandled
  /\ projectState = "deleted"
  /\ detailView = "not_found"
  /\ trpcCalls > 0
  /\ v1Calls = 0
  /\ rawControls = 0
  /\ axeErrors = 0
  /\ verified' = TRUE
  /\ UNCHANGED <<todayLoaded, conflictHandled, draftIntact, conflictLinkReady, projectState, detailView, trpcCalls, v1Calls, rawControls, axeErrors>>

Stutter ==
  /\ verified
  /\ UNCHANGED vars

Next ==
  \/ LoadToday
  \/ TriggerConflict
  \/ CreateProject
  \/ LoadActiveDetail
  \/ DeleteProject
  \/ LoadDeletedDetail
  \/ VerifyPortal
  \/ Stutter

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

ZeroV1PortalCalls ==
  v1Calls = 0

ConflictPreservesDraft ==
  conflictLinkReady => draftIntact

DeletedProjectNeverReady ==
  projectState # "active" => detailView # "ready"

VerifiedRequiresCleanGates ==
  verified => (rawControls = 0 /\ axeErrors = 0 /\ v1Calls = 0 /\ trpcCalls > 0)

EventuallyVerified == <>(verified)
====
