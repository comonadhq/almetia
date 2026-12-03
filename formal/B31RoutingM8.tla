---- MODULE B31RoutingM8 ----
EXTENDS Naturals

Projects == {"p1", "p2", "pArch"}
AgentGranted == {"p1"}

VARIABLES
  projectStatus,
  linked,
  dismissed,
  readingStatus,
  brainStatus,
  enrolments,
  suggested,
  agentSuggested,
  agentSawStub

vars == <<
  projectStatus,
  linked,
  dismissed,
  readingStatus,
  brainStatus,
  enrolments,
  suggested,
  agentSuggested,
  agentSawStub
>>

EligibleProjects ==
  { p \in Projects :
      /\ projectStatus[p] = "active"
      /\ p \notin linked
      /\ p \notin dismissed
  }

Init ==
  /\ projectStatus = [p \in Projects |-> IF p = "pArch" THEN "archived" ELSE "active"]
  /\ linked = {}
  /\ dismissed = {}
  /\ readingStatus = "inbox"
  /\ brainStatus = "none"
  /\ enrolments = 0
  /\ suggested = {}
  /\ agentSuggested = {}
  /\ agentSawStub = FALSE

SuggestOwner ==
  /\ suggested' = IF readingStatus = "discarded" THEN {} ELSE EligibleProjects
  /\ UNCHANGED <<
       projectStatus, linked, dismissed, readingStatus,
       brainStatus, enrolments, agentSuggested, agentSawStub
     >>

Dismiss(p) ==
  /\ p \in Projects
  /\ readingStatus # "discarded"
  /\ dismissed' = dismissed \cup {p}
  /\ suggested' = suggested \ {p}
  /\ agentSuggested' = agentSuggested \ {p}
  /\ UNCHANGED <<
       projectStatus, linked, readingStatus,
       brainStatus, enrolments, agentSawStub
     >>

Confirm(p) ==
  /\ p \in suggested
  /\ projectStatus[p] = "active"
  /\ readingStatus # "discarded"
  /\ linked' = linked \cup {p}
  /\ suggested' = suggested \ {p}
  /\ agentSuggested' = agentSuggested \ {p}
  /\ brainStatus' = brainStatus
  /\ enrolments' = enrolments
  /\ UNCHANGED <<projectStatus, dismissed, readingStatus, agentSawStub>>

ArchiveProject(p) ==
  /\ p \in Projects
  /\ projectStatus[p] = "active"
  /\ projectStatus' = [projectStatus EXCEPT ![p] = "archived"]
  /\ suggested' = suggested \ {p}
  /\ agentSuggested' = agentSuggested \ {p}
  /\ UNCHANGED <<linked, dismissed, readingStatus, brainStatus, enrolments, agentSawStub>>

DiscardDoc ==
  /\ readingStatus # "discarded"
  /\ readingStatus' = "discarded"
  /\ suggested' = {}
  /\ agentSuggested' = {}
  /\ UNCHANGED <<projectStatus, linked, dismissed, brainStatus, enrolments, agentSawStub>>

SuggestAgent ==
  /\ agentSuggested' =
       IF readingStatus = "discarded"
       THEN {}
       ELSE EligibleProjects \cap AgentGranted
  /\ agentSawStub' = FALSE
  /\ UNCHANGED <<
       projectStatus, linked, dismissed, readingStatus,
       brainStatus, enrolments, suggested
     >>

Next ==
  \/ SuggestOwner
  \/ SuggestAgent
  \/ DiscardDoc
  \/ \E p \in Projects : Dismiss(p)
  \/ \E p \in Projects : Confirm(p)
  \/ \E p \in Projects : ArchiveProject(p)

Spec ==
  /\ Init
  /\ [][Next]_vars

TypeOK ==
  /\ projectStatus \in [Projects -> {"active", "archived"}]
  /\ linked \subseteq Projects
  /\ dismissed \subseteq Projects
  /\ readingStatus \in {"inbox", "discarded"}
  /\ brainStatus \in {"none", "reference", "evergreen"}
  /\ enrolments \in 0..1
  /\ suggested \subseteq Projects
  /\ agentSuggested \subseteq Projects
  /\ agentSawStub \in BOOLEAN

SuggestedOnlyActiveEligible ==
  \A p \in suggested :
    /\ projectStatus[p] = "active"
    /\ p \notin linked
    /\ p \notin dismissed
    /\ readingStatus # "discarded"

NoAutoEndorsement ==
  /\ brainStatus = "none"
  /\ enrolments = 0

AgentStrictlyGranted ==
  /\ agentSuggested \subseteq AgentGranted
  /\ ~agentSawStub

====
