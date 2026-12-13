---- MODULE ReflectMentionOrder ----
EXTENDS Naturals

CONSTANTS
  Empty,
  OnlyH1,
  H1ThenH2,
  H2ThenH1

VARIABLES
  step,
  elapsedOver500ms,
  caretAtEnd,
  mentionOrder,
  trailingPrepended

vars == <<step, elapsedOver500ms, caretAtEnd, mentionOrder, trailingPrepended>>

Steps == {"init", "typed_first", "inserted_h1", "inserted_h2", "typed_trailing"}
Orders == {Empty, OnlyH1, H1ThenH2, H2ThenH1}

TypeOK ==
  /\ step \in Steps
  /\ elapsedOver500ms \in BOOLEAN
  /\ caretAtEnd \in BOOLEAN
  /\ mentionOrder \in Orders
  /\ trailingPrepended \in BOOLEAN

Init ==
  /\ step = "init"
  /\ elapsedOver500ms \in BOOLEAN
  /\ caretAtEnd = TRUE
  /\ mentionOrder = Empty
  /\ trailingPrepended = FALSE

TypeFirstPrompt ==
  /\ step = "init"
  /\ step' = "typed_first"
  /\ caretAtEnd' = TRUE
  /\ UNCHANGED <<elapsedOver500ms, mentionOrder, trailingPrepended>>

InsertFirstMention ==
  /\ step = "typed_first"
  /\ step' = "inserted_h1"
  /\ caretAtEnd' = TRUE
  /\ mentionOrder' = OnlyH1
  /\ UNCHANGED <<elapsedOver500ms, trailingPrepended>>

TypeAndInsertSecondMention ==
  /\ step = "inserted_h1"
  /\ LET nextCaretAtEnd == caretAtEnd
     IN /\ caretAtEnd' = nextCaretAtEnd
        /\ mentionOrder' = IF nextCaretAtEnd THEN H1ThenH2 ELSE H2ThenH1
        /\ step' = "inserted_h2"
        /\ UNCHANGED <<elapsedOver500ms, trailingPrepended>>

TypeTrailingSentence ==
  /\ step = "inserted_h2"
  /\ step' = "typed_trailing"
  /\ trailingPrepended' = ~caretAtEnd
  /\ caretAtEnd' = TRUE
  /\ UNCHANGED <<elapsedOver500ms, mentionOrder>>

Done ==
  /\ step = "typed_trailing"
  /\ UNCHANGED vars

Next ==
  \/ TypeFirstPrompt
  \/ InsertFirstMention
  \/ TypeAndInsertSecondMention
  \/ TypeTrailingSentence
  \/ Done

Spec == Init /\ [][Next]_vars

MentionOrderPreserved ==
  (step \in {"inserted_h2", "typed_trailing"}) => (mentionOrder = H1ThenH2)

TrailingTextAtEnd ==
  ~trailingPrepended

====
