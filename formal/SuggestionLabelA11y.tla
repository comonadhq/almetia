---- MODULE SuggestionLabelA11y ----
EXTENDS Naturals, Sequences

Surfaces == {"strip", "inbox_card"}
VisibleTokens == {"Add to Project", "Adding..."}
ContextTokens == {"Project", "Document"}
AllTokens == VisibleTokens \cup ContextTokens \cup {"Add to"}

VisibleFor(isBusy) ==
  IF isBusy THEN <<"Adding...">> ELSE <<"Add to Project">>

ContextFor(s, hasProject, hasDoc) ==
  IF s = "inbox_card" THEN
    IF hasProject /\ hasDoc THEN <<"Project", "Document">>
    ELSE IF hasProject THEN <<"Project">>
    ELSE IF hasDoc THEN <<"Document">>
    ELSE <<>>
  ELSE
    IF hasProject THEN <<"Project">>
    ELSE <<>>

NameFor(s, isBusy, hasProject, hasDoc) ==
  VisibleFor(isBusy) \o ContextFor(s, hasProject, hasDoc)

VARIABLES
  surface,
  busy,
  projectPresent,
  docPresent,
  visibleLabel,
  targetContext,
  accessibleName

vars == <<surface, busy, projectPresent, docPresent, visibleLabel, targetContext, accessibleName>>

TypeOK ==
  /\ surface \in Surfaces
  /\ busy \in BOOLEAN
  /\ projectPresent \in BOOLEAN
  /\ docPresent \in BOOLEAN
  /\ visibleLabel \in Seq(VisibleTokens)
  /\ Len(visibleLabel) = 1
  /\ targetContext \in Seq(ContextTokens)
  /\ Len(targetContext) <= 2
  /\ accessibleName \in Seq(AllTokens)
  /\ Len(accessibleName) >= 1
  /\ Len(accessibleName) <= 3

Init ==
  /\ surface = "strip"
  /\ busy = FALSE
  /\ projectPresent = TRUE
  /\ docPresent = FALSE
  /\ visibleLabel = VisibleFor(FALSE)
  /\ targetContext = ContextFor("strip", TRUE, FALSE)
  /\ accessibleName = NameFor("strip", FALSE, TRUE, FALSE)

RenderTarget(s, hasProject, hasDoc) ==
  /\ s \in Surfaces
  /\ hasProject \in BOOLEAN
  /\ hasDoc \in BOOLEAN
  /\ surface' = s
  /\ busy' = FALSE
  /\ projectPresent' = hasProject
  /\ docPresent' = hasDoc
  /\ visibleLabel' = VisibleFor(FALSE)
  /\ targetContext' = ContextFor(s, hasProject, hasDoc)
  /\ accessibleName' = NameFor(s, FALSE, hasProject, hasDoc)

StartConfirm ==
  /\ ~busy
  /\ busy' = TRUE
  /\ visibleLabel' = VisibleFor(TRUE)
  /\ targetContext' = ContextFor(surface, projectPresent, docPresent)
  /\ accessibleName' = NameFor(surface, TRUE, projectPresent, docPresent)
  /\ UNCHANGED <<surface, projectPresent, docPresent>>

FinishConfirm ==
  /\ busy
  /\ busy' = FALSE
  /\ visibleLabel' = VisibleFor(FALSE)
  /\ targetContext' = ContextFor(surface, projectPresent, docPresent)
  /\ accessibleName' = NameFor(surface, FALSE, projectPresent, docPresent)
  /\ UNCHANGED <<surface, projectPresent, docPresent>>

Next ==
  \/ \E s \in Surfaces, hp \in BOOLEAN, hd \in BOOLEAN : RenderTarget(s, hp, hd)
  \/ StartConfirm
  \/ FinishConfirm

Spec == Init /\ [][Next]_vars

VisibleLabelLeadsAccessibleName ==
  accessibleName[1] = visibleLabel[1]

AvailableContextIncluded ==
  /\ Len(accessibleName) = 1 + Len(targetContext)
  /\ (Len(targetContext) > 0 => SubSeq(accessibleName, 2, Len(accessibleName)) = targetContext)
  /\ (Len(targetContext) = 0 => accessibleName = visibleLabel)

BusyMatchesVisibleLabel ==
  /\ (busy => visibleLabel = <<"Adding...">>)
  /\ (~busy => visibleLabel = <<"Add to Project">>)

====
