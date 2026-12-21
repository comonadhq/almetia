---- MODULE PassageNavigation ----
EXTENDS Naturals

Capture == "[control:model-save]"
Browse == "[control:model-browse]"
Annotate == "[control:model-note]"
Group == "[control:model-project]"

VARIABLES scenario, row, parent, visible, inherited, origin, current
vars == <<scenario, row, parent, visible, inherited, origin, current>>
fixed == <<scenario, row, parent, visible, inherited, origin>>
Origins == {"filtered", "recent", "unsafe"}
Pages == {"list", "reader", "passage", "details", "unavailable", "draft", "back", "saved", "failed"}
State == [
  page : Pages, target : 0..2, focus : 0..2, route : Origins \cup {"fallback"},
  key : 1..2, stored : 0..2, copies : 0..2, text : BOOLEAN,
  direct : 0..2, via : BOOLEAN, note : 0..2, confirmed : BOOLEAN,
  learning : BOOLEAN, position : 0..1
]

Init ==
  /\ scenario \in {Capture, Browse, Annotate, Group}
  /\ row \in 1..2
  /\ parent \in BOOLEAN
  /\ visible \in BOOLEAN
  /\ inherited \in BOOLEAN
  /\ origin \in Origins
  /\ (inherited => parent /\ scenario = Group)
  /\ (scenario # Browse => visible /\ origin = "recent")
  /\ \E duplicate \in BOOLEAN :
      /\ (duplicate => scenario = Capture)
      /\ current = [page |-> IF scenario = Capture THEN "draft" ELSE "list",
            target |-> 0, focus |-> 0, route |-> origin,
            key |-> 1, stored |-> IF duplicate THEN 1 ELSE 0,
            copies |-> IF duplicate THEN 1 ELSE 0, text |-> TRUE,
            direct |-> 0, via |-> inherited, note |-> 0, confirmed |-> FALSE,
            learning |-> FALSE, position |-> 1]

Submit ==
  /\ scenario = Capture /\ current.page = "draft"
  /\ \E reply \in {"before", "lost", "ok"} :
      /\ current' = [current EXCEPT
         !.stored = IF reply = "before" THEN @ ELSE current.key,
         !.copies = IF reply = "before" \/ current.stored = current.key THEN @ ELSE @ + 1,
         !.page = IF reply = "ok" THEN "saved" ELSE "failed",
         !.target = IF reply = "ok" THEN row ELSE 0,
         !.text = reply # "ok"]

Retry ==
  /\ scenario = Capture /\ current.page = "failed"
  /\ current' = [current EXCEPT !.page = "draft", !.key = current.key]

Open ==
  /\ current.page = "list"
  /\ current' = [current EXCEPT
       !.page = IF ~visible THEN "unavailable" ELSE IF parent THEN "reader" ELSE "passage",
       !.target = IF visible THEN row ELSE 0,
       !.position = current.position]

Details ==
  /\ current.page = "reader"
  /\ current' = [current EXCEPT !.page = "details", !.route = current.route]

Reading == current.page \in {"reader", "passage", "details"}

Back ==
  /\ Reading \/ current.page = "unavailable"
  /\ current' = [current EXCEPT !.page = "back", !.focus = row,
       !.route = IF current.route = "unsafe" THEN "fallback" ELSE current.route]

Compose ==
  /\ scenario = Annotate /\ Reading /\ ~current.confirmed
  /\ current' = [current EXCEPT !.page = "draft"]

Cancel ==
  /\ scenario = Annotate /\ current.page = "draft"
  /\ current' = [current EXCEPT !.page = "list", !.note = 0]

Confirm ==
  /\ scenario = Annotate /\ current.page = "draft"
  /\ current' = [current EXCEPT !.page = "list", !.confirmed = TRUE,
       !.note = current.target, !.learning = current.learning]

Assign ==
  /\ scenario = Group /\ Reading
  /\ current' = [current EXCEPT !.direct = current.target, !.via = current.via]

Remove ==
  /\ scenario = Group /\ current.direct # 0
  /\ current' = [current EXCEPT !.direct = 0]

Next ==
  /\ UNCHANGED fixed
  /\ Submit \/ Retry \/ Open \/ Details \/ Back \/ Compose \/ Cancel \/ Confirm \/ Assign \/ Remove
     \/ UNCHANGED current

Spec == Init /\ [][Next]_vars
TypeOK == current \in State
OneCapture == scenario = Capture =>
  /\ current.copies <= 1
  /\ current.text = (current.page # "saved")
  /\ (current.page = "saved" => current.target = row /\ current.copies = 1)
Exact ==
  /\ (Reading => visible /\ current.target = row /\ (parent <=> current.page \in {"reader", "details"}))
  /\ (~visible => current.target = 0)
ReturnToRow == current.page = "back" =>
  /\ current.focus = row
  /\ current.route = (IF origin = "unsafe" THEN "fallback" ELSE origin)
ReadOnly == ~current.learning /\ current.position = 1
NoteChoice == current.note = (IF current.confirmed THEN row ELSE 0)
Membership == current.via = inherited /\ current.direct \in {0, row}
====
