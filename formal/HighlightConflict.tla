---- MODULE HighlightConflict ----
EXTENDS Naturals

VARIABLES limit, page, target, editor
vars == <<limit, page, target, editor>>

Init ==
  /\ limit \in {1, 25, 50, 100}
  /\ page = 0
  /\ target = 0
  /\ editor = 0

ListPage ==
  /\ page = 0
  /\ page' = limit
  /\ UNCHANGED <<limit, target, editor>>

Conflict ==
  /\ page > 0
  /\ target = 0
  /\ target' = 101
  /\ UNCHANGED <<limit, page, editor>>

OpenExisting ==
  /\ target > 0
  /\ editor = 0
  /\ editor' = target
  /\ UNCHANGED <<limit, page, target>>

Next == ListPage \/ Conflict \/ OpenExisting \/ (editor > 0 /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars

PageBound == page = 0 \/ (page = limit /\ page < 101)
ExactPassage == editor = 0 \/ (editor = target /\ target > page)
====
