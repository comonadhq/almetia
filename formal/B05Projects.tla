------------------------------ MODULE B05Projects ------------------------------
EXTENDS Integers, FiniteSets

CONSTANTS Projects, Subjects, MaxSteps

VARIABLES projectDeleted, memberships, subjectsAlive, stepCount

vars == <<projectDeleted, memberships, subjectsAlive, stepCount>>

ProjectSpace(p) == IF p = "p1" THEN "sA" ELSE "sB"

SubjectSpace(s) == IF s \in {"d1", "h1"} THEN "sA" ELSE "sB"

Init ==
  /\ projectDeleted = [p \in Projects |-> FALSE]
  /\ memberships = {}
  /\ subjectsAlive = Subjects
  /\ stepCount = 0

AddMembership(p, s) ==
  /\ stepCount < MaxSteps
  /\ ~projectDeleted[p]
  /\ s \in subjectsAlive
  /\ ProjectSpace(p) = SubjectSpace(s)
  /\ memberships' = memberships \cup {<<p, s>>}
  /\ stepCount' = stepCount + 1
  /\ UNCHANGED <<projectDeleted, subjectsAlive>>

RemoveMembership(p, s) ==
  /\ stepCount < MaxSteps
  /\ <<p, s>> \in memberships
  /\ memberships' = memberships \ {<<p, s>>}
  /\ stepCount' = stepCount + 1
  /\ UNCHANGED <<projectDeleted, subjectsAlive>>

DeleteProject(p) ==
  /\ stepCount < MaxSteps
  /\ ~projectDeleted[p]
  /\ projectDeleted' = [projectDeleted EXCEPT ![p] = TRUE]
  /\ memberships' = {m \in memberships : m[1] # p}
  /\ stepCount' = stepCount + 1
  /\ UNCHANGED subjectsAlive

Terminal ==
  stepCount = MaxSteps \/ \A p \in Projects : projectDeleted[p]

Finish ==
  /\ Terminal
  /\ UNCHANGED vars

Next ==
  \/ \E p \in Projects, s \in Subjects : AddMembership(p, s)
  \/ \E p \in Projects, s \in Subjects : RemoveMembership(p, s)
  \/ \E p \in Projects : DeleteProject(p)
  \/ Finish

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK ==
  /\ projectDeleted \in [Projects -> BOOLEAN]
  /\ memberships \subseteq (Projects \X Subjects)
  /\ subjectsAlive \subseteq Subjects
  /\ stepCount \in 0..MaxSteps

SameSpaceMembership ==
  \A m \in memberships : ProjectSpace(m[1]) = SubjectSpace(m[2])

SubjectsSurviveDelete ==
  subjectsAlive = Subjects

DeletedProjectHasNoActiveMembers ==
  \A p \in Projects : projectDeleted[p] => \A m \in memberships : m[1] # p

Ends == <>(Terminal)
=============================================================================
