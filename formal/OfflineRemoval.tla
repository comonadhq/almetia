---- MODULE OfflineRemoval ----
EXTENDS Naturals, FiniteSets

Finish == "[control:offline-finish-model]"
Practice == "[control:offline-practice-model]"
Keep == "[control:offline-keep-model]"
Drop == "[control:offline-delete-model]"
End == "[control:offline-end-model]"
Devices == 1..2
Spaces == 1..2
Original == {1,2}
VARIABLES action, owner, tenant, phone, state
fixed == <<action,owner,tenant,phone>>
vars == <<action,owner,tenant,phone,state>>
State == [
  phase : {"preview","queued","cancel","conflict","lost","done"},
  live : SUBSET (1..3), shown : SUBSET (1..3), revision : 0..2,
  origin : {"linked","standalone"}, capture : {"pending","new","duplicate","saved"},
  actors : SUBSET Devices, restored : BOOLEAN, effects : 0..2,
  draftCards : 0..2, extra : 0..5,
  independent : BOOLEAN, pinned : BOOLEAN, document : BOOLEAN, archived : BOOLEAN,
  active : 0..2, due : 1..3, late : BOOLEAN, history : 1..2
]

Init ==
  /\ owner \in Spaces /\ tenant \in Spaces /\ phone \in Devices
  /\ action \in {Finish,Practice,Keep,Drop,End}
  /\ \E mode \in {"pending","saved"}, seq \in {0,1} :
    state = [phase |-> "preview", live |-> Original, shown |-> {}, revision |-> seq,
      origin |-> "linked", capture |-> mode, actors |-> {}, restored |-> FALSE, effects |-> 0,
      draftCards |-> 0, extra |-> 0, independent |-> TRUE, pinned |-> TRUE, document |-> TRUE, archived |-> FALSE,
      active |-> 1, due |-> 1, late |-> FALSE, history |-> 1]

Queue ==
  /\ state.phase = "preview"
  /\ state' = [state EXCEPT !.phase = "queued", !.shown = state.live]

Cancel ==
  /\ state.phase \in {"preview","queued"}
  /\ state' = [state EXCEPT !.phase = "cancel"]

Resolve ==
  /\ state.phase = "queued" /\ state.capture = "pending"
  /\ \E outcome \in {"new","duplicate"} :
     state' = [state EXCEPT !.capture = outcome, !.revision = IF @ = 0 THEN 1 ELSE @]

Change ==
  /\ state.phase = "queued" /\ state.actors = {}
  /\ \E other \in Devices \ {phone}, drift \in {"convert","swap","edit"} :
     state' = [state EXCEPT !.actors = {other},
       !.origin = IF drift = "convert" THEN "standalone" ELSE @,
       !.live = IF drift = "swap" THEN {1,3} ELSE @,
       !.revision = IF drift = "edit" THEN 2 ELSE @]

Restart ==
  /\ state.phase \in {"queued","lost"} /\ ~state.restored
  /\ state' = [state EXCEPT !.restored = TRUE]

Commit ==
  /\ state.phase = "queued" /\ state.capture # "pending"
  /\ \E result \in {"success","rollback","lost"} :
    LET exact == state.shown = state.live /\ state.origin = "linked"
        scoped == owner = tenant /\ state.capture # "duplicate"
        valid == scoped /\ exact /\ state.revision = 1
        write == valid /\ result # "rollback"
        drop == write /\ action = Drop
    IN state' = [state EXCEPT
       !.phase = CASE ~valid -> "conflict" [] ~write -> "queued" [] result = "lost" -> "lost" [] OTHER -> "done",
       !.effects = IF write THEN 1 ELSE 0,
       !.live = IF drop THEN {} ELSE @,
       !.draftCards = IF write /\ action = Practice THEN 1 ELSE 0,
       !.independent = state.independent,
       !.document = ~(write /\ action \in {Keep,Drop}),
       !.archived = write /\ action = Finish,
       !.active = IF drop \/ (write /\ action = End) THEN 0 ELSE @,
       !.due = state.due, !.pinned = ~drop]

Replay ==
  /\ state.phase \in {"lost","done"}
  /\ state' = [state EXCEPT !.phase = "done", !.effects = state.effects, !.draftCards = state.draftCards]

Extra ==
  /\ state.phase = "done" /\ action = Practice /\ state.extra < 5
  /\ state' = [state EXCEPT !.extra = @ + 1, !.due = state.due]

StartFresh ==
  /\ state.active = 0 /\ action = End
  /\ state' = [state EXCEPT !.active = 2, !.due = 2, !.late = FALSE]

OldGrade ==
  /\ state.active = 2 /\ ~state.late
  /\ state' = [state EXCEPT !.late = TRUE, !.due = state.due, !.history = state.history]

Next ==
  /\ UNCHANGED fixed
  /\ Queue \/ Cancel \/ Resolve \/ Change \/ Restart \/ Commit \/ Replay \/ Extra
     \/ StartFresh \/ OldGrade \/ UNCHANGED state
Spec == Init /\ [][Next]_vars
TypeOK == state \in State
Applied == state.phase \in {"done","lost"}
Once == state.effects = IF Applied THEN 1 ELSE 0
Draft == state.draftCards = (IF Applied /\ action = Practice THEN 1 ELSE 0)
Scope == Applied => owner = tenant /\ state.capture \in {"saved","new"}
Exact == Applied => state.revision = 1 /\ state.origin = "linked" /\ state.actors = {}
Independent == state.independent /\ (state.live = {} <=> Applied /\ action = Drop)
Kept == (state.document = ~(Applied /\ action \in {Keep,Drop})) /\
        (state.pinned = ~(Applied /\ action = Drop))
Fresh == state.history = 1 /\ (state.active = 2 => state.due = 2 /\ action = End) /\
         (Applied /\ action = End => state.active # 1)
Schedule == (state.active = 1 => state.due = 1) /\
            (state.archived = (Applied /\ action = Finish)) /\
            (action \in {Finish,Practice,Keep} => state.active = 1)
====
