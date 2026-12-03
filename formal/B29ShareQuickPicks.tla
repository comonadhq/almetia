---- MODULE B29ShareQuickPicks ----
EXTENDS Naturals, Sequences

MaxRecents == 4
Projects == {"p1", "p2", "p3", "p4", "p5"}

VARIABLES
  activeProjects,
  recentProjects,
  selectedProject,
  savedPassageCount,
  linkedProjectCount,
  fallbackInboxCount,
  hasProjectWriteScope,
  wiped

vars == <<
  activeProjects,
  recentProjects,
  selectedProject,
  savedPassageCount,
  linkedProjectCount,
  fallbackInboxCount,
  hasProjectWriteScope,
  wiped
>>

Init ==
  /\ activeProjects = {"p1", "p2", "p3", "p4", "p5"}
  /\ recentProjects = <<>>
  /\ selectedProject = "none"
  /\ savedPassageCount = 0
  /\ linkedProjectCount = 0
  /\ fallbackInboxCount = 0
  /\ hasProjectWriteScope = TRUE
  /\ wiped = FALSE

PickProject(p) ==
  /\ ~wiped
  /\ p \in activeProjects
  /\ selectedProject' = p
  /\ UNCHANGED <<
       activeProjects, recentProjects, savedPassageCount,
       linkedProjectCount, fallbackInboxCount, hasProjectWriteScope, wiped
     >>

SaveAndDrainPassageWithProject ==
  /\ ~wiped
  /\ selectedProject # "none"
  /\ hasProjectWriteScope = TRUE
  /\ savedPassageCount < 3
  /\ savedPassageCount' = savedPassageCount + 1
  /\ IF selectedProject \in activeProjects
       THEN /\ linkedProjectCount' = linkedProjectCount + 1
            /\ fallbackInboxCount' = fallbackInboxCount
       ELSE /\ linkedProjectCount' = linkedProjectCount
            /\ fallbackInboxCount' = fallbackInboxCount + 1
  /\ recentProjects' =
       IF Len(recentProjects) < MaxRecents
         THEN <<selectedProject>> \o recentProjects
         ELSE SubSeq(<<selectedProject>> \o recentProjects, 1, MaxRecents)
  /\ UNCHANGED <<activeProjects, selectedProject, hasProjectWriteScope, wiped>>

ArchiveOrDeleteProject(p) ==
  /\ ~wiped
  /\ p \in activeProjects
  /\ activeProjects' = activeProjects \ {p}
  /\ recentProjects' = SelectSeq(recentProjects, LAMBDA x: x # p)
  /\ UNCHANGED <<
       selectedProject, savedPassageCount, linkedProjectCount,
       fallbackInboxCount, hasProjectWriteScope, wiped
     >>

WipeSpace ==
  /\ ~wiped
  /\ wiped' = TRUE
  /\ recentProjects' = <<>>
  /\ selectedProject' = "none"
  /\ UNCHANGED <<
       activeProjects, savedPassageCount, linkedProjectCount,
       fallbackInboxCount, hasProjectWriteScope
     >>

Done ==
  /\ wiped = TRUE
  /\ UNCHANGED vars

Next ==
  \/ \E p \in Projects: PickProject(p)
  \/ SaveAndDrainPassageWithProject
  \/ \E p \in Projects: ArchiveOrDeleteProject(p)
  \/ WipeSpace
  \/ Done

Spec ==
  /\ Init
  /\ [][Next]_vars

TypeOK ==
  /\ activeProjects \subseteq Projects
  /\ Len(recentProjects) <= MaxRecents
  /\ selectedProject \in Projects \cup {"none"}
  /\ savedPassageCount \in 0..3
  /\ linkedProjectCount \in 0..3
  /\ fallbackInboxCount \in 0..3
  /\ hasProjectWriteScope \in BOOLEAN
  /\ wiped \in BOOLEAN

RecentsBounded ==
  Len(recentProjects) <= MaxRecents

WipeClearsRecents ==
  wiped => Len(recentProjects) = 0

PassageCountsMatch ==
  linkedProjectCount + fallbackInboxCount = savedPassageCount

====
