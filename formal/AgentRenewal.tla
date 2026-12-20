---- MODULE AgentRenewal ----
EXTENDS Naturals

Login == "[control:model-rotate]"
Save == "[control:model-worker]"
Read == "[control:model-cite]"
Study == "[control:model-grade]"

VARIABLES scenario, current, before, action
vars == <<scenario, current, before, action>>

State == [
  tick : 0..2, generation : 0..2, deadline : 1..2,
  bound : BOOLEAN, live : BOOLEAN, other : BOOLEAN, write : BOOLEAN,
  member : BOOLEAN, parent : BOOLEAN, source : BOOLEAN,
  job : {"none", "queued", "committed", "denied"},
  link : {"none", "detail", "passage", "context"},
  grade : {"none", "pending", "resolved"}, changes : 0..2
]

Init ==
  /\ scenario \in {Login, Save, Read, Study}
  /\ \E bound, write, member, parent, source \in BOOLEAN :
       /\ scenario # Login => bound /\ write
       /\ scenario # Read => member /\ parent /\ source
       /\ current = [tick |-> 0, generation |-> 0, deadline |-> 1,
            bound |-> bound, live |-> TRUE, other |-> TRUE, write |-> write,
            member |-> member, parent |-> parent, source |-> source,
            job |-> "none", link |-> "none", grade |-> "none", changes |-> 0]
  /\ before = current
  /\ action = "init"

Step(label) == action' = label /\ before' = current /\ UNCHANGED scenario
Access(s) == s.live /\ s.tick < s.deadline
Eligible == current.live /\ current.bound /\ current.tick < 2 /\ current.generation < 2

Tick ==
  /\ current.tick < 2
  /\ Step("tick")
  /\ current' = [current EXCEPT !.tick = @ + 1]

Rotate ==
  /\ scenario \in {Login, Save} /\ Eligible
  /\ Step("rotate")
  /\ \E requestWrite \in BOOLEAN :
      current' = [current EXCEPT !.generation = @ + 1, !.deadline = current.tick + 1,
                   !.write = current.write /\ requestWrite]

Rollback ==
  /\ scenario = Login /\ Eligible
  /\ Step("rollback")
  /\ current' = current

Replay ==
  /\ scenario = Login /\ current.generation > 0 /\ current.live
  /\ Step("replay")
  /\ current' = [current EXCEPT !.live = FALSE]

Revoke ==
  /\ current.live
  /\ Step("revoke")
  /\ current' = [current EXCEPT !.live = FALSE]

Queue ==
  /\ scenario = Save /\ current.job = "none" /\ current.generation = 0
  /\ Access(current) /\ current.write
  /\ Step("queue")
  /\ current' = [current EXCEPT !.job = "queued"]

Finish ==
  /\ scenario = Save /\ current.job = "queued"
  /\ Step("worker")
  /\ current' = [current EXCEPT !.job =
        IF current.live /\ current.tick < 1 THEN "committed" ELSE "denied"]

Remove ==
  /\ scenario = Read /\ current.member
  /\ Step("remove")
  /\ current' = [current EXCEPT !.member = FALSE]

Lookup ==
  /\ scenario = Read
  /\ Step("lookup")
  /\ current' = [current EXCEPT !.link =
       IF ~Access(current) \/ ~current.member THEN "none"
       ELSE IF ~current.parent THEN "detail"
       ELSE IF current.source THEN "context" ELSE "passage"]

Propose ==
  /\ scenario = Study /\ Access(current) /\ current.grade = "none"
  /\ Step("propose")
  /\ current' = [current EXCEPT !.grade = "pending"]

Inspect ==
  /\ scenario = Study /\ current.grade = "pending"
  /\ Step("inspect")
  /\ current' = current

Accept ==
  /\ scenario = Study /\ current.grade = "pending"
  /\ Step("accept")
  /\ current' = [current EXCEPT !.grade = "resolved", !.changes = @ + 1]

Next ==
  \/ Tick \/ Rotate \/ Rollback \/ Replay \/ Revoke \/ Queue \/ Finish
  \/ Remove \/ Lookup \/ Propose \/ Inspect \/ Accept
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeOK == before \in State /\ current \in State
Bounded == action = "rotate" =>
  /\ before.bound /\ before.live /\ before.tick < 2
  /\ current.generation = before.generation + 1
  /\ current.deadline <= 2 /\ (current.write => before.write)
NoReplay == action = "replay" => ~current.live
Separate == current.other /\ (action = "revoke" => ~current.live)
Atomic == action = "rollback" => current = before
OriginalToken == action = "worker" =>
  ((current.job = "committed") <=> (before.live /\ before.tick = 0))
VisibleLink == action = "lookup" =>
  /\ (current.link # "none" <=> (Access(before) /\ before.member))
  /\ (current.link \in {"passage","context"} => before.parent)
  /\ (current.link = "context" => before.source)
Pending == current.changes = (IF current.grade = "resolved" THEN 1 ELSE 0)
====
