---- MODULE CaptureReceipt ----
EXTENDS Naturals

Page == "[control:receipt-page-model]"
Linked == "[control:receipt-linked-model]"
Standalone == "[control:receipt-standalone-model]"
Shortcut == "[control:receipt-shortcut-model]"
Original == 1
Other == 2
Spaces == {Original, Other}
Tabs == {Original, Other}
Passages == {Original, Other}

VARIABLES kind, target, state
vars == <<kind, target, state>>

State == [
  phase : {"queue", "waiting", "failed", "discarded", "attach", "write",
           "lost", "local", "done", "desktop"},
  space : Spaces, tab : Tabs, edited : BOOLEAN, staleClear : BOOLEAN,
  owner : 0..2, pageWrites : 0..2, attachments : 0..2, passages : 0..2, savedKey : 0..2,
  checks : 0..3, retried : BOOLEAN, returned : 0..2, link : 0..2,
  practice : {"none","active","ended"}, cards : 0..1, viewed : 0..2,
  ready : BOOLEAN, pressed : 0..2, dismissed : BOOLEAN, pending : BOOLEAN, layers : 0..2,
  focus : {"page", "save"}
]

Init ==
  /\ kind \in {Page, Linked, Standalone, Shortcut}
  /\ target \in (IF kind \in {Page, Shortcut} THEN {0} ELSE Passages)
  /\ state = [phase |-> IF kind = Shortcut THEN "desktop" ELSE "queue",
       space |-> Original, tab |-> Original, edited |-> FALSE, staleClear |-> FALSE,
       owner |-> 0, pageWrites |-> 0, attachments |-> 0, passages |-> 0, savedKey |-> 0,
       checks |-> 0, retried |-> FALSE, returned |-> 0, link |-> 0,
       practice |-> "none", cards |-> 0, viewed |-> 0,
       ready |-> FALSE, pressed |-> 0, dismissed |-> FALSE, pending |-> FALSE, layers |-> 0, focus |-> "page"]

Switch ==
  /\ kind # Shortcut
  /\ \E space \in Spaces, tab \in Tabs :
       state' = [state EXCEPT !.space = space, !.tab = tab]

Edit ==
  /\ kind # Shortcut /\ ~state.edited
  /\ state' = [state EXCEPT !.edited = TRUE]

Submit ==
  /\ state.phase = "queue" /\ state.space = Original
  /\ state' = [state EXCEPT !.owner = state.space,
       !.pageWrites = IF kind = Standalone THEN 0 ELSE 1,
       !.phase = IF kind = Standalone THEN "write" ELSE "waiting"]

Check ==
  /\ state.phase = "waiting" /\ state.space = state.owner /\ state.checks < 2
  /\ \E outcome \in {"processing", "failed", "discarded", "completed"} :
       state' = [state EXCEPT !.checks = @ + 1,
         !.phase = CASE outcome = "completed" -> IF kind = Page THEN "local" ELSE "attach"
                     [] outcome = "discarded" -> "discarded"
                     [] outcome = "failed" \/ state.checks = 1 -> "failed"
                     [] OTHER -> "waiting"]

Retry ==
  /\ state.phase = "failed" /\ ~state.retried /\ state.space = state.owner
  /\ state' = [state EXCEPT !.phase = "waiting", !.retried = TRUE, !.checks = 0,
       !.pageWrites = state.pageWrites]

Attach ==
  /\ state.phase = "attach" /\ state.space = state.owner
  /\ state' = [state EXCEPT !.attachments = @ + 1, !.phase = "write"]

SavePassage ==
  /\ state.phase = "write" /\ state.space = state.owner
  /\ \E lost \in BOOLEAN :
       state' = [state EXCEPT !.phase = IF lost THEN "lost" ELSE "local",
         !.savedKey = Original, !.passages = @ + 1, !.returned = target, !.cards = state.cards]

Replay ==
  /\ state.phase = "lost" /\ state.space = state.owner
  /\ LET key == Original
     IN state' = [state EXCEPT !.phase = "local",
          !.passages = IF key = state.savedKey THEN @ ELSE @ + 1,
          !.attachments = state.attachments]

Store ==
  /\ state.phase = "local"
  /\ \E available \in BOOLEAN :
       LET stale == state.tab # Original \/ state.space # state.owner \/ state.edited
           clear == available /\ ~stale
       IN state' = [state EXCEPT !.phase = IF available THEN "done" ELSE "local",
            !.link = IF available THEN state.returned ELSE 0,
            !.staleClear = clear /\ stale, !.passages = state.passages]

Practise ==
  /\ state.phase = "done" /\ state.link # 0 /\ state.practice = "none"
  /\ state.space = state.owner
  /\ state' = [state EXCEPT !.practice = "active", !.cards = 1]

End ==
  /\ state.practice = "active" /\ state.space = state.owner
  /\ state' = [state EXCEPT !.practice = "ended", !.cards = 0, !.link = state.link]

Cite ==
  /\ state.phase = "done" /\ state.link # 0
  /\ state' = [state EXCEPT !.viewed = IF state.space = state.owner THEN state.space ELSE 0]

Press ==
  /\ state.phase = "desktop" /\ state.pressed < 2
  /\ state' = [state EXCEPT !.pressed = @ + 1, !.dismissed = FALSE, !.pending = ~state.ready,
       !.layers = IF state.ready THEN 1 ELSE 0,
       !.focus = IF state.ready THEN "save" ELSE "page"]

Ready ==
  /\ state.phase = "desktop" /\ ~state.ready
  /\ state' = [state EXCEPT !.ready = TRUE, !.pending = FALSE,
       !.layers = IF state.pending THEN 1 ELSE 0,
       !.focus = IF state.pending THEN "save" ELSE "page"]

Escape ==
  /\ state.layers = 1
  /\ state' = [state EXCEPT !.layers = 0, !.dismissed = TRUE, !.focus = "page"]

Next ==
  /\ UNCHANGED <<kind, target>>
  /\ Switch \/ Edit \/ Submit \/ Check \/ Retry \/ Attach \/ SavePassage \/ Replay
     \/ Store \/ Practise \/ End \/ Cite \/ Press \/ Ready \/ Escape \/ UNCHANGED state

Spec == Init /\ [][Next]_vars
TypeOK == state \in State
Once == state.pageWrites <= 1 /\ state.passages <= 1 /\ state.attachments <= 1
Scope == state.owner \in {0, Original} /\ state.viewed \in {0, state.owner}
Exact == state.link = IF state.phase = "done" THEN target ELSE 0
Draft == ~state.staleClear
Bounded == state.checks <= 2 /\ (state.phase = "waiting" => state.checks < 2)
Choice == state.cards = IF state.practice = "active" THEN 1 ELSE 0
Layer == state.layers <= 1 /\ (state.focus = "save" <=> state.layers = 1)
         /\ ((state.pressed > 0 /\ state.ready /\ ~state.dismissed) <=> state.layers = 1)
         /\ (state.pending => ~state.ready)
         /\ (kind = Shortcut => state.pageWrites = 0 /\ state.passages = 0)
====
