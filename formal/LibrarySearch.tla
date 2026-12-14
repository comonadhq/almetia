---- MODULE LibrarySearch ----
EXTENDS Naturals

Spaces == {"space_a", "space_b"}
Projects == {"proj_a", "proj_c"}
Entities == {"doc_a", "doc_body_only", "doc_overlap", "doc_unfiled", "doc_b", "hl_a", "note_a"}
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
Versions == {1, 2}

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
  IF e \in {"doc_a", "doc_body_only", "hl_a", "note_a"} THEN {"proj_a"}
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
  IF e = "doc_body_only" THEN includeBody
  ELSE IF EntityKind(e) = "document" THEN (CanReadDocTitle(a) \/ includeBody)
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
  activeChunkVersions,
  cursorIssued,
  cursorEpoch,
  cursorMode,
  cursorActor,
  lastActor,
  lastMode,
  lastFilter,
  lastResult,
  lastResultProjects,
  lastResultChunkVersions,
  lastSucceeded,
  lastError

vars == <<
  revoked,
  membershipEpoch,
  snapshotVersion,
  activeChunkVersions,
  cursorIssued,
  cursorEpoch,
  cursorMode,
  cursorActor,
  lastActor,
  lastMode,
  lastFilter,
  lastResult,
  lastResultProjects,
  lastResultChunkVersions,
  lastSucceeded,
  lastError
>>

TypeOK ==
  /\ revoked \in BOOLEAN
  /\ membershipEpoch \in {1, 2}
  /\ snapshotVersion \in Versions
  /\ activeChunkVersions \in SUBSET Versions
  /\ cursorIssued \in BOOLEAN
  /\ cursorEpoch \in {0, 1, 2}
  /\ cursorMode \in MaybeMode
  /\ cursorActor \in Actors
  /\ lastActor \in Actors
  /\ lastMode \in Modes
  /\ lastFilter \in FilterProjects
  /\ lastResult \in SUBSET Entities
  /\ lastResultProjects \in SUBSET Projects
  /\ lastResultChunkVersions \in SUBSET Versions
  /\ lastSucceeded \in BOOLEAN
  /\ lastError \in Errors

Init ==
  /\ revoked = FALSE
  /\ membershipEpoch = 1
  /\ snapshotVersion = 1
  /\ activeChunkVersions = {1}
  /\ cursorIssued = FALSE
  /\ cursorEpoch = 0
  /\ cursorMode = "none"
  /\ cursorActor = "owner_a"
  /\ lastActor = "owner_a"
  /\ lastMode = "hybrid"
  /\ lastFilter = "all"
  /\ lastResult = {}
  /\ lastResultProjects = {}
  /\ lastResultChunkVersions = {}
  /\ lastSucceeded = FALSE
  /\ lastError = "none"

ExecuteSearch(a, m, filterProj) ==
  /\ a \in Actors
  /\ m \in Modes
  /\ filterProj \in FilterProjects
  /\ lastActor' = a
  /\ lastMode' = m
  /\ lastFilter' = filterProj
  /\ IF IsAgent(a) /\ revoked THEN
       /\ lastSucceeded' = FALSE
       /\ lastError' = "revoked_401"
       /\ lastResult' = {}
       /\ lastResultProjects' = {}
       /\ lastResultChunkVersions' = {}
       /\ UNCHANGED <<revoked, membershipEpoch, snapshotVersion, activeChunkVersions, cursorIssued, cursorEpoch, cursorMode, cursorActor>>
     ELSE IF ~CanAdmit(a) \/ (filterProj /= "all" /\ ~("projects" \in ActorScopes(a))) THEN
       /\ lastSucceeded' = FALSE
       /\ lastError' = "forbidden_403"
       /\ lastResult' = {}
       /\ lastResultProjects' = {}
       /\ lastResultChunkVersions' = {}
       /\ UNCHANGED <<revoked, membershipEpoch, snapshotVersion, activeChunkVersions, cursorIssued, cursorEpoch, cursorMode, cursorActor>>
     ELSE
       LET allowSearchBody == CanReadDocBody(a)
           res == { e \in Entities : EntityInScope(a, e, filterProj) /\ EntityReadable(a, e, allowSearchBody) }
       IN /\ lastSucceeded' = TRUE
          /\ lastError' = "none"
          /\ lastResult' = res
          /\ lastResultProjects' = VisibleProjectsFor(a, res)
          /\ lastResultChunkVersions' = IF allowSearchBody THEN activeChunkVersions ELSE {}
          /\ cursorIssued' = TRUE
          /\ cursorEpoch' = membershipEpoch
          /\ cursorMode' = m
          /\ cursorActor' = a
          /\ UNCHANGED <<revoked, membershipEpoch, snapshotVersion, activeChunkVersions>>

PageWithCursor(a, m) ==
  /\ cursorIssued
  /\ a \in Actors
  /\ m \in Modes
  /\ lastActor' = a
  /\ lastMode' = m
  /\ lastFilter' = "all"
  /\ IF IsAgent(a) /\ revoked THEN
       /\ lastSucceeded' = FALSE
       /\ lastError' = "revoked_401"
       /\ lastResult' = {}
       /\ lastResultProjects' = {}
       /\ lastResultChunkVersions' = {}
       /\ UNCHANGED <<revoked, membershipEpoch, snapshotVersion, activeChunkVersions, cursorIssued, cursorEpoch, cursorMode, cursorActor>>
     ELSE IF ~CanAdmit(a) THEN
       /\ lastSucceeded' = FALSE
       /\ lastError' = "forbidden_403"
       /\ lastResult' = {}
       /\ lastResultProjects' = {}
       /\ lastResultChunkVersions' = {}
       /\ UNCHANGED <<revoked, membershipEpoch, snapshotVersion, activeChunkVersions, cursorIssued, cursorEpoch, cursorMode, cursorActor>>
     ELSE IF cursorActor /= a \/ cursorEpoch /= membershipEpoch \/ cursorMode /= m THEN
       /\ lastSucceeded' = FALSE
       /\ lastError' = "stale_400"
       /\ lastResult' = {}
       /\ lastResultProjects' = {}
       /\ lastResultChunkVersions' = {}
       /\ UNCHANGED <<revoked, membershipEpoch, snapshotVersion, activeChunkVersions, cursorIssued, cursorEpoch, cursorMode, cursorActor>>
     ELSE
       LET allowBody == CanReadDocBody(a)
           res == { e \in Entities : EntityInScope(a, e, "all") /\ EntityReadable(a, e, allowBody) }
       IN /\ lastSucceeded' = TRUE
          /\ lastError' = "none"
          /\ lastResult' = res
          /\ lastResultProjects' = VisibleProjectsFor(a, res)
          /\ lastResultChunkVersions' = IF allowBody THEN activeChunkVersions ELSE {}
          /\ UNCHANGED <<revoked, membershipEpoch, snapshotVersion, activeChunkVersions, cursorIssued, cursorEpoch, cursorMode, cursorActor>>

MutateMembership ==
  /\ membershipEpoch = 1
  /\ membershipEpoch' = 2
  /\ lastSucceeded' = FALSE
  /\ lastResult' = {}
  /\ lastResultProjects' = {}
  /\ lastResultChunkVersions' = {}
  /\ lastError' = "none"
  /\ UNCHANGED <<revoked, snapshotVersion, activeChunkVersions, cursorIssued, cursorEpoch, cursorMode, cursorActor, lastActor, lastMode, lastFilter>>

ReplaceSnapshot ==
  /\ snapshotVersion = 1
  /\ snapshotVersion' = 2
  /\ activeChunkVersions' = {2}
  /\ lastSucceeded' = FALSE
  /\ lastResult' = {}
  /\ lastResultProjects' = {}
  /\ lastResultChunkVersions' = {}
  /\ lastError' = "none"
  /\ UNCHANGED <<revoked, membershipEpoch, cursorIssued, cursorEpoch, cursorMode, cursorActor, lastActor, lastMode, lastFilter>>

RevokeGrant ==
  /\ ~revoked
  /\ revoked' = TRUE
  /\ lastSucceeded' = FALSE
  /\ lastResult' = {}
  /\ lastResultProjects' = {}
  /\ lastResultChunkVersions' = {}
  /\ lastError' = "none"
  /\ UNCHANGED <<membershipEpoch, snapshotVersion, activeChunkVersions, cursorIssued, cursorEpoch, cursorMode, cursorActor, lastActor, lastMode, lastFilter>>

Next ==
  \/ \E a \in Actors, m \in Modes, f \in FilterProjects : ExecuteSearch(a, m, f)
  \/ \E a \in Actors, m \in Modes : PageWithCursor(a, m)
  \/ MutateMembership
  \/ ReplaceSnapshot
  \/ RevokeGrant

Spec == Init /\ [][Next]_vars

BodyFreeReadable(a, e) ==
  CASE e = "doc_body_only" -> FALSE
    [] e \in {"doc_a", "doc_overlap", "doc_unfiled", "doc_b"} -> "documents" \in ActorScopes(a)
    [] e = "hl_a" -> ("highlights" \in ActorScopes(a) \/ "brain" \in ActorScopes(a))
    [] OTHER -> "brain" \in ActorScopes(a)

GroundTruthAllowed(a, f) ==
  CASE a = "owner_b" -> IF f = "all" THEN {"doc_b"} ELSE {}
    [] a = "owner_a" ->
         IF f = "all" THEN {"doc_a", "doc_body_only", "doc_overlap", "doc_unfiled", "hl_a", "note_a"}
         ELSE IF f = "proj_a" THEN {"doc_a", "doc_body_only", "doc_overlap", "hl_a", "note_a"}
         ELSE {"doc_overlap"}
    [] a = "agent_with_source" ->
         IF f \in {"all", "proj_a"} THEN {"doc_a", "doc_body_only", "doc_overlap", "hl_a", "note_a"} ELSE {}
    [] a = "agent_no_source" ->
         IF f \in {"all", "proj_a"} THEN {"doc_a", "doc_overlap", "hl_a", "note_a"} ELSE {}
    [] a = "agent_hl_source" ->
         IF f = "all" THEN {"hl_a"} ELSE {}
    [] OTHER -> {}

GroundTruthProjects(a) ==
  CASE a \in {"owner_a", "owner_b"} -> {"proj_a", "proj_c"}
    [] a \in {"agent_no_source", "agent_with_source"} -> {"proj_a"}
    [] OTHER -> {}

SourceReadBlindness ==
  (lastSucceeded /\ (~("source" \in ActorScopes(lastActor)) \/ (~("documents" \in ActorScopes(lastActor)) /\ ~("brain" \in ActorScopes(lastActor))))) =>
    /\ ~("doc_body_only" \in lastResult)
    /\ \A e \in lastResult : BodyFreeReadable(lastActor, e)

NoCrossSpaceOrUngrantedLeak ==
  lastSucceeded =>
    /\ lastActor /= "agent_source_only"
    /\ lastResult \subseteq GroundTruthAllowed(lastActor, lastFilter)
    /\ lastResultProjects \subseteq GroundTruthProjects(lastActor)
    /\ (IsAgent(lastActor) => ~revoked)

RevokedGrantDeniedBeforeCursor ==
  (revoked /\ IsAgent(lastActor) /\ lastError /= "none") =>
    (lastError = "revoked_401" /\ ~lastSucceeded)

StaleOrModeShiftCursorRejected ==
  (lastSucceeded /\ cursorIssued) =>
    (cursorActor = lastActor /\ cursorEpoch = membershipEpoch /\ cursorMode = lastMode)

AtomicSnapshotVersion ==
  /\ activeChunkVersions = {snapshotVersion}
  /\ lastSucceeded => lastResultChunkVersions \subseteq {snapshotVersion}

====
