---- MODULE RecallPractice ----
EXTENDS Naturals, FiniteSets

Save == "[control:model-confirm]"
Daily == "[control:model-due]"
Practice == "[control:model-extra]"
Cards == 1..2
Spaces == 1..2

VARIABLES scenario, owner, tenant, permitted, current
fixed == <<scenario, owner, tenant, permitted>>
vars == <<scenario, owner, tenant, permitted, current>>
CanRead == owner = tenant /\ permitted
State == [
  page : {"open","draft","failed","lost","saved","cancel","review","source","back","extra"},
  receipt : 0..2, cards : 0..2, passages : 0..2, active : BOOLEAN, text : BOOLEAN,
  archived : BOOLEAN, due : SUBSET Cards, skipped : SUBSET Cards, grades : SUBSET Cards,
  total : 0..2, card : Cards, answer : BOOLEAN, savedAnswer : BOOLEAN,
  savedCard : Cards, attempts : SUBSET Cards, moved : BOOLEAN
]

Init ==
  /\ scenario \in {Save,Daily,Practice}
  /\ owner \in Spaces /\ tenant \in Spaces /\ permitted \in BOOLEAN
  /\ (scenario # Save => CanRead)
  /\ current = [page |-> CASE scenario = Save -> "open" [] scenario = Daily -> "review" [] OTHER -> "extra",
       receipt |-> 0, cards |-> 0, passages |-> 0, active |-> FALSE, text |-> FALSE,
       archived |-> FALSE, due |-> IF scenario = Daily THEN Cards ELSE {},
       skipped |-> {}, grades |-> {}, total |-> IF scenario = Daily THEN 2 ELSE 0,
       card |-> 1, answer |-> FALSE, savedAnswer |-> FALSE, savedCard |-> 1,
       attempts |-> {}, moved |-> FALSE]

Preview ==
  /\ current.page = "open"
  /\ current' = [current EXCEPT !.text = CanRead, !.page = IF CanRead THEN "draft" ELSE "cancel"]

Cancel ==
  /\ current.page = "draft"
  /\ current' = [current EXCEPT !.page = "cancel"]

Confirm ==
  /\ current.page \in {"draft","failed"}
  /\ \E result \in {"rollback","lost","ok"} :
      /\ current' = [current EXCEPT
           !.page = CASE result = "rollback" -> "failed" [] result = "lost" -> "lost" [] OTHER -> "saved",
           !.receipt = IF result = "rollback" THEN 0 ELSE 1,
           !.passages = IF result = "rollback" THEN 0 ELSE 1,
           !.cards = IF result = "rollback" THEN 0 ELSE 1,
           !.active = result # "rollback"]

Retry ==
  /\ current.page = "lost"
  /\ current' = [current EXCEPT !.page = "saved", !.cards = current.cards, !.receipt = current.receipt]

Archive ==
  /\ current.page = "saved" /\ ~current.archived
  /\ current' = [current EXCEPT !.archived = TRUE, !.due = {1}, !.total = 1]

Skip ==
  /\ current.page = "review" /\ current.card \in current.due \ current.skipped
  /\ current' = [current EXCEPT !.skipped = @ \cup {current.card}, !.total = current.total, !.answer = FALSE]

Continue ==
  /\ current.page = "review"
  /\ \E c \in current.due \ current.skipped :
      /\ current' = [current EXCEPT !.card = c, !.answer = FALSE]

Revisit ==
  /\ current.page = "review" /\ current.skipped # {}
  /\ current' = [current EXCEPT !.skipped = {}]

Reveal ==
  /\ current.page = "review" /\ current.card \in current.due \ current.skipped
  /\ current' = [current EXCEPT !.answer = TRUE]

Grade ==
  /\ current.page = "review" /\ current.answer /\ current.card \in current.due \ current.skipped
  /\ current' = [current EXCEPT !.due = @ \ {current.card}, !.total = @ - 1,
      !.grades = @ \cup {current.card}, !.answer = FALSE]

Source ==
  /\ current.page = "review" /\ current.card \in current.due \ current.skipped
  /\ current' = [current EXCEPT !.page = "source", !.savedCard = current.card,
       !.savedAnswer = current.answer, !.answer = FALSE]

Back ==
  /\ current.page = "source"
  /\ current' = [current EXCEPT !.page = "back", !.card = current.savedCard, !.answer = current.savedAnswer]

Extra ==
  /\ current.page = "extra"
  /\ \E c \in Cards \ current.attempts :
       /\ current' = [current EXCEPT !.attempts = @ \cup {c}, !.moved = FALSE, !.grades = current.grades]

Next ==
  /\ UNCHANGED fixed
  /\ Preview \/ Cancel \/ Confirm \/ Retry \/ Archive \/ Skip \/ Continue \/ Revisit
     \/ Reveal \/ Grade \/ Source \/ Back \/ Extra \/ UNCHANGED current

Spec == Init /\ [][Next]_vars
TypeOK == current \in State
OnlyConfirmed == current.page \in {"draft","cancel","failed"} =>
  current.cards = 0 /\ current.passages = 0 /\ current.receipt = 0 /\ ~current.active
OneCard == current.page \in {"saved","lost"} =>
  current.cards = 1 /\ current.passages = 1 /\ current.receipt = 1 /\ current.active
UnreadWaits == scenario = Save =>
  current.due = (IF current.archived THEN {1} ELSE {})
StillDue == scenario = Daily =>
  current.total = Cardinality(current.due) /\ current.due = Cards \ current.grades /\ current.skipped \subseteq current.due
ExtraUnchanged == scenario = Practice =>
  ~current.moved /\ current.grades = {} /\ current.due = {}
SameQuestion == current.page = "back" =>
  current.answer = current.savedAnswer /\ current.card = current.savedCard
Access == ~CanRead => ~current.text /\ current.cards = 0
====
