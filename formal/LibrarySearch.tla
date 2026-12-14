---- MODULE LibrarySearch ----
EXTENDS Naturals

Spaces == {"space_a", "space_b"}
Projects == {"proj_a", "proj_c"}
Entities == {"doc_a", "doc_overlap", "doc_unfiled", "doc_b", "hl_a", "note_a"}
Modes == {"hybrid", "lexical"}
MaybeMode == Modes \cup {"none"}
Actors == {
  "owner_a",
  "owner_b",
  "agent_no_source",
  "agent_with_source",
  "agent_hl_source",
  "agent_source_only"
}
FilterProjects == {"all", "proj_a", "proj_c"}
Errors == {"none", "forbidden_403", "revoked_401", "stale_400"}

ActorSpace(a) == IF a = "owner_b" THEN "space_b" ELSE "space_a"
IsAgent(a) == a \in {"agent_no_source", "agent_with_source", "agent_hl_source", "agent_source_only"}

ActorScopes(a) ==
  IF a = "owner_a" \/ a = "owner_b" THEN {"documents", "highlights", "brain", "source", "projects"}
  ELSE IF a = "agent_no_source" THEN {"documents", "highlights", "brain", "projects"}
  ELSE IF a = "agent_with_source" THEN {"documents", "highlights", "brain", "source", "projects"}
  ELSE IF a = "agent_hl_source" THEN {"highlights", "source"}
  ELSE {"source"}

ActorGrantedProjects(a) ==
  IF IsAgent(a) THEN {"proj_a"} ELSE Projects

EntitySpace(e) == IF e = "doc_b" THEN "space_b" ELSE "space_a"
EntityProjects(e) ==
  IF e = "doc_a" \/ e = "hl_a" \/ e = "note_a" THEN {"proj_a"}
  ELSE IF e = "doc_overlap" THEN {"proj_a", "proj_c"}
  ELSE {}

EntityKind(e) ==
  IF e = "hl_a" THEN "highlight"
  ELSE IF e = "note_a" THEN "note"
  ELSE "document"

CanAdmit(a) ==
  \/ "documents" \in ActorScopes(a)
  \/ "highlights" \in ActorScopes(a)
  \/ "brain" \in ActorScopes(a)

CanReadDocTitle(a) == "documents" \in ActorScopes(a)
CanReadDocBody(a) ==
  /\ "source" \in ActorScopes(a)
  /\ ("documents" \in ActorScopes(a) \/ "brain" \in ActorScopes(a))
CanReadHighlight(a) ==
  "highlights" \in ActorScopes(a) \/ "brain" \in ActorScopes(a)
CanReadNote(a) == "brain" \in ActorScopes(a)

EntityInScope(a, e, filterProj) ==
  /\ EntitySpace(e) = ActorSpace(a)
  /\ IF IsAgent(a) THEN (EntityProjects(e) \cap ActorGrantedProjects(a)) /= {} ELSE TRUE
  /\ IF filterProj = "all" THEN TRUE ELSE filterProj \in (EntityProjects(e) \cap ActorGrantedProjects(a))

EntityReadable(a, e, includeBody) ==
  IF EntityKind(e) = "document" THEN (CanReadDocTitle(a) \/ includeBody)
  ELSE IF EntityKind(e) = "highlight" THEN CanReadHighlight(a)
  ELSE CanReadNote(a)

VisibleProjectsFor(a, res) ==
  IF "projects" \in ActorScopes(a) THEN
    UNION { EntityProjects(e) \cap ActorGrantedProjects(a) : e \in res }
  ELSE {}

VARIABLES
  revoked,
  membershipEpoch,
  snapshotVersion,
  activeChunkVersion,
  cursorIssued,
  cursorEpoch,
  cursorMode,
  cursorActor,
  lastActor,
  lastMode,
  lastResult,
  lastResultProjects,
  lastReadBody,
  lastSucceeded,
  lastError

vars == <<
  revoked,
  membershipEpoch,
  snapshotVersion,
  activeChunkVersion,
  cursorIssued,
  cursorEpoch,
  cursorMode,
  cursorActor,
  lastActor,
  lastMode,
  lastResult,
  lastResultProjects,
  lastReadBody,
  lastSucceeded,
  lastError
>>

TypeOK ==
  /\ revoked \in BOOLEAN
  /\ membershipEpoch \in {1, 2}
  /\ snapshotVersion \in {1, 2}
  /\ activeChunkVersion \in {1, 2}
  /\ cursorIssued \in BOOLEAN
  /\ cursorEpoch \in {0, 1, 2}
  /\ cursorMode \in MaybeMode
  /\ cursorActor \in Actors
  /\ lastActor \in Actors
  /\ lastMode \in Modes
  /\ lastResult \in SUBSET Entities
  /\ lastResultProjects \in SUBSET Projects
  /\ lastReadBody \in BOOLEAN
  /\ lastSucceeded \in BOOLEAN
  /\ lastError \in Errors

Init ==
  /\ revoked = FALSE
  /\ membershipEpoch = 1
  /\ snapshotVersion = 1
  /\ activeChunkVersion = 1
  /\ cursorIssued = FALSE
  /\ cursorEpoch = 0
  /\ cursorMode = "none"
  /\ cursorActor = "owner_a"
  /\ lastActor = "owner_a"
  /\ lastMode = "hybrid"
  /\ lastResult = {}
  /\ lastResultProjects = {}
  /\ lastReadBody = FALSE
  /\ lastSucceeded = FALSE
  /\ lastError = "none"

ExecuteSearch(a, m, filterProj) ==
  /\ a \in Actors
  /\ m \in Modes
  /\ filterProj \in FilterProjects
  /\ lastActor' = a
  /\ lastMode' = m
  /\ IF IsAgent(a) /\ revoked THEN
       /\ lastSucceeded' = FALSE
       /\ lastError' = "revoked_401"
       /\ lastResult' = {}
       /\ lastResultProjects' = {}
       /\ lastReadBody' = FALSE
       /\ UNCHANGED <<revoked, membershipEpoch, snapshotVersion, activeChunkVersion, cursorIssued, cursorEpoch, cursorMode, cursorActor>>
     ELSE IF ~CanAdmit(a) \/ (filterProj /= "all" /\ ~("projects" \in ActorScopes(a))) THEN
       /\ lastSucceeded' = FALSE
       /\ lastError' = "forbidden_403"
       /\ lastResult' = {}
       /\ lastResultProjects' = {}
       /\ lastReadBody' = FALSE
       /\ UNCHANGED <<revoked, membershipEpoch, snapshotVersion, activeChunkVersion, cursorIssued, cursorEpoch, cursorMode, cursorActor>>
     ELSE
       LET allowSearchBody == CanReadDocBody(a)
           res == { e \in Entities : EntityInScope(a, e, filterProj) /\ EntityReadable(a, e, allowSearchBody) }
       IN /\ lastSucceeded' = TRUE
          /\ lastError' = "none"
          /\ lastResult' = res
          /\ lastResultProjects' = VisibleProjectsFor(a, res)
          /\ lastReadBody' = allowSearchBody
          /\ cursorIssued' = TRUE
          /\ cursorEpoch' = membershipEpoch
          /\ cursorMode' = m
          /\ cursorActor' = a
          /\ UNCHANGED <<revoked, membershipEpoch, snapshotVersion, activeChunkVersion>>

PageWithCursor(a, m) ==
  /\ cursorIssued
  /\ a \in Actors
  /\ m \in Modes
  /\ lastActor' = a
  /\ lastMode' = m
  /\ IF IsAgent(a) /\ revoked THEN
       /\ lastSucceeded' = FALSE
       /\ lastError' = "revoked_401"
       /\ lastResult' = {}
       /\ lastResultProjects' = {}
       /\ lastReadBody' = FALSE
       /\ UNCHANGED <<revoked, membershipEpoch, snapshotVersion, activeChunkVersion, cursorIssued, cursorEpoch, cursorMode, cursorActor>>
     ELSE IF ~CanAdmit(a) THEN
       /\ lastSucceeded' = FALSE
       /\ lastError' = "forbidden_403"
       /\ lastResult' = {}
       /\ lastResultProjects' = {}
       /\ lastReadBody' = FALSE
       /\ UNCHANGED <<revoked, membershipEpoch, snapshotVersion, activeChunkVersion, cursorIssued, cursorEpoch, cursorMode, cursorActor>>
     ELSE IF cursorActor /= a \/ cursorEpoch /= membershipEpoch \/ cursorMode /= m THEN
       /\ lastSucceeded' = FALSE
       /\ lastError' = "stale_400"
       /\ lastResult' = {}
       /\ lastResultProjects' = {}
       /\ lastReadBody' = FALSE
       /\ UNCHANGED <<revoked, membershipEpoch, snapshotVersion, activeChunkVersion, cursorIssued, cursorEpoch, cursorMode, cursorActor>>
     ELSE
       LET allowBody == CanReadDocBody(a)
           res == { e \in Entities : EntityInScope(a, e, "all") /\ EntityReadable(a, e, allowBody) }
       IN /\ lastSucceeded' = TRUE
          /\ lastError' = "none"
          /\ lastResult' = res
          /\ lastResultProjects' = VisibleProjectsFor(a, res)
          /\ lastReadBody' = allowBody
          /\ UNCHANGED <<revoked, membershipEpoch, snapshotVersion, activeChunkVersion, cursorIssued, cursorEpoch, cursorMode, cursorActor>>

MutateMembership ==
  /\ membershipEpoch = 1
  /\ membershipEpoch' = 2
  /\ lastSucceeded' = FALSE
  /\ lastResult' = {}
  /\ lastResultProjects' = {}
  /\ lastReadBody' = FALSE
  /\ lastError' = "none"
  /\ UNCHANGED <<revoked, snapshotVersion, activeChunkVersion, cursorIssued, cursorEpoch, cursorMode, cursorActor, lastActor, lastMode>>

ReplaceSnapshot ==
  /\ snapshotVersion = 1
  /\ snapshotVersion' = 2
  /\ activeChunkVersion' = 2
  /\ lastSucceeded' = FALSE
  /\ lastResult' = {}
  /\ lastResultProjects' = {}
  /\ lastReadBody' = FALSE
  /\ lastError' = "none"
  /\ UNCHANGED <<revoked, membershipEpoch, cursorIssued, cursorEpoch, cursorMode, cursorActor, lastActor, lastMode>>

RevokeGrant ==
  /\ ~revoked
  /\ revoked' = TRUE
  /\ lastSucceeded' = FALSE
  /\ lastResult' = {}
  /\ lastResultProjects' = {}
  /\ lastReadBody' = FALSE
  /\ lastError' = "none"
  /\ UNCHANGED <<membershipEpoch, snapshotVersion, activeChunkVersion, cursorIssued, cursorEpoch, cursorMode, cursorActor, lastActor, lastMode>>

Next ==
  \/ \E a \in Actors, m \in Modes, f \in FilterProjects : ExecuteSearch(a, m, f)
  \/ \E a \in Actors, m \in Modes : PageWithCursor(a, m)
  \/ MutateMembership
  \/ ReplaceSnapshot
  \/ RevokeGrant

Spec == Init /\ [][Next]_vars

SourceReadBlindness ==
  lastReadBody =>
    /\ "source" \in ActorScopes(lastActor)
    /\ ("documents" \in ActorScopes(lastActor) \/ "brain" \in ActorScopes(lastActor))

NoCrossSpaceOrUngrantedLeak ==
  lastSucceeded =>
    /\ CanAdmit(lastActor)
    /\ \A e \in lastResult : EntitySpace(e) = ActorSpace(lastActor)
    /\ (IsAgent(lastActor) =>
         /\ ~revoked
         /\ ~("doc_unfiled" \in lastResult)
         /\ lastResultProjects \subseteq ActorGrantedProjects(lastActor))

RevokedGrantDeniedBeforeCursor ==
  (revoked /\ IsAgent(lastActor) /\ lastError /= "none") =>
    (lastError = "revoked_401" /\ ~lastSucceeded)

StaleOrModeShiftCursorRejected ==
  (lastSucceeded /\ cursorIssued) =>
    (cursorActor = lastActor /\ cursorEpoch = membershipEpoch /\ cursorMode = lastMode)

AtomicSnapshotVersion ==
  activeChunkVersion = snapshotVersion

====
