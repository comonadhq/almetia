---- MODULE Removal ----
EXTENDS Naturals, FiniteSets

Practice == "[control:model-retirement]"
Keep == "[control:model-conversion]"
Delete == "[control:model-deletion]"
Proposal == "[control:model-request]"
Spaces == 1..2
Clients == 1..2
Passages == 1..3
Original == {1,2}

VARIABLES action, owner, tenant, client, agent, current
fixed == <<action, owner, tenant, client, agent>>
vars == <<action, owner, tenant, client, agent, current>>
Bound == owner = tenant /\ client = agent
State == [
  phase : {"open","pending","cancel","declined","rejected","lost","done"},
  access : {"live","expired","revoked","removed"},
  active : 0..2, paused : BOOLEAN, schedule : 1..2,
  selection : SUBSET Passages, live : SUBSET Passages, removed : SUBSET Passages,
  document : BOOLEAN, pinned : BOOLEAN, independent : BOOLEAN, effects : 0..2,
  history : 1..2, stale : BOOLEAN, votes : SUBSET Clients, old : BOOLEAN
]

Init ==
  /\ action \in {Practice, Keep, Delete}
  /\ owner \in Spaces /\ tenant \in Spaces
  /\ client \in Clients /\ agent \in Clients
  /\ current = [phase |-> "open", access |-> "live", active |-> 1,
      paused |-> FALSE, schedule |-> 1, live |-> Original, selection |-> {},
      removed |-> {}, document |-> TRUE, pinned |-> TRUE, independent |-> TRUE,
      effects |-> 0, history |-> 1, stale |-> FALSE, votes |-> {}, old |-> FALSE]

Pause ==
  /\ current.phase = "open" /\ ~current.paused
  /\ current' = [current EXCEPT !.paused = TRUE, !.schedule = current.schedule]

Resume ==
  /\ current.phase = "open" /\ current.paused
  /\ current' = [current EXCEPT !.paused = FALSE]

Propose ==
  /\ current.phase = "open"
  /\ current' = [current EXCEPT !.phase = IF Bound THEN "pending" ELSE "cancel",
       !.selection = IF Bound THEN current.live ELSE {}]

Change ==
  /\ current.phase = "pending" /\ ~current.stale
  /\ \E next \in {{1,3},Passages} :
    current' = [current EXCEPT !.live = next, !.stale = TRUE]

Withdraw ==
  /\ current.phase = "pending" /\ current.access = "live"
  /\ \E reason \in {"expired","revoked","removed"} :
    current' = [current EXCEPT !.access = reason]

Decline ==
  /\ current.phase = "pending"
  /\ current' = [current EXCEPT !.phase = "declined"]

Approve ==
  /\ current.phase = "pending"
  /\ \E voter \in Clients \ current.votes, result \in {"ok","lost","rollback"} :
    LET fresh == current.selection = current.live
        allow == current.access = "live" /\ fresh
        commit == allow /\ result # "rollback"
        drop == commit /\ action = Delete
        endStudy == commit /\ action # Keep
    IN current' = [current EXCEPT
       !.phase = CASE ~allow -> "rejected" [] ~commit -> "pending" [] result = "lost" -> "lost" [] OTHER -> "done",
       !.votes = IF commit THEN @ \cup {voter} ELSE @,
       !.effects = IF commit THEN 1 ELSE 0,
       !.document = ~(commit /\ action # Practice),
       !.live = IF drop THEN @ \ current.selection ELSE @,
       !.removed = IF drop THEN current.selection ELSE {},
       !.independent = current.independent,
       !.pinned = ~drop,
       !.active = IF endStudy THEN 0 ELSE @,
       !.paused = IF endStudy THEN FALSE ELSE @]

Replay ==
  /\ current.phase \in {"lost","done"}
  /\ \E voter \in Clients \ current.votes :
    current' = [current EXCEPT !.phase = "done", !.votes = @ \cup {voter}, !.effects = current.effects]

StartFresh ==
  /\ current.active = 0 /\ action = Practice
  /\ current' = [current EXCEPT !.active = 2, !.schedule = 2, !.old = FALSE]

OldGrade ==
  /\ action = Practice /\ current.active # 1 /\ ~current.old
  /\ current' = [current EXCEPT !.old = TRUE, !.history = current.history]

Next ==
  /\ UNCHANGED fixed
  /\ Pause \/ Resume \/ Propose \/ Change \/ Withdraw \/ Decline \/ Approve \/ Replay
     \/ StartFresh \/ OldGrade \/ UNCHANGED current

Spec == Init /\ [][Next]_vars
TypeOK == current \in State
Committed == current.phase \in {"lost","done"}
OwnerOnce == current.effects = (IF Committed THEN 1 ELSE 0)
Scope == (~Bound => current.selection = {}) /\ (Committed => Bound /\ current.access = "live")
ExactImpact == Committed => ~current.stale
RightTarget == current.independent /\ (current.removed # {} => current.removed = Original)
KeepText == IF Committed /\ action = Delete
            THEN current.live = {} /\ ~current.pinned /\ ~current.document /\ current.active = 0
            ELSE current.live # {} /\ current.pinned /\ current.removed = {} /\
              (current.document = ~(Committed /\ action = Keep))
FreshStart == current.history = 1 /\
  (IF Committed /\ action = Practice THEN current.active \in {0,2} ELSE current.active # 0 \/ Committed) /\
  (current.active = 2 => current.schedule = 2 /\ ~current.paused)
PauseKeeps == current.active = 1 => current.schedule = 1
====
