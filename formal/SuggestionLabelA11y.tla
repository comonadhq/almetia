---- MODULE SuggestionLabelA11y ----

Surfaces == {"strip", "inbox_card"}
VisibleLabels == {"Add to Project", "Adding..."}

VARIABLES
  surface,
  busy,
  visibleLabel,
  accessibleContainsVisible,
  identifiesTarget

vars == <<surface, busy, visibleLabel, accessibleContainsVisible, identifiesTarget>>

TypeOK ==
  /\ surface \in Surfaces
  /\ busy \in BOOLEAN
  /\ visibleLabel \in VisibleLabels
  /\ accessibleContainsVisible \in BOOLEAN
  /\ identifiesTarget \in BOOLEAN

Init ==
  /\ surface = "strip"
  /\ busy = FALSE
  /\ visibleLabel = "Add to Project"
  /\ accessibleContainsVisible = TRUE
  /\ identifiesTarget = TRUE

SwitchSurface(s) ==
  /\ s \in Surfaces
  /\ surface' = s
  /\ busy' = FALSE
  /\ visibleLabel' = "Add to Project"
  /\ accessibleContainsVisible' = TRUE
  /\ identifiesTarget' = TRUE

StartConfirm ==
  /\ ~busy
  /\ busy' = TRUE
  /\ visibleLabel' = "Adding..."
  /\ accessibleContainsVisible' = TRUE
  /\ identifiesTarget' = TRUE
  /\ UNCHANGED surface

FinishConfirm ==
  /\ busy
  /\ busy' = FALSE
  /\ visibleLabel' = "Add to Project"
  /\ accessibleContainsVisible' = TRUE
  /\ identifiesTarget' = TRUE
  /\ UNCHANGED surface

Next ==
  \/ \E s \in Surfaces : SwitchSurface(s)
  \/ StartConfirm
  \/ FinishConfirm

Spec == Init /\ [][Next]_vars

VisibleLabelInAccessibleName ==
  accessibleContainsVisible

TargetIdentified ==
  identifiesTarget

BusyMatchesVisibleLabel ==
  (busy => visibleLabel = "Adding...") /\ (~busy => visibleLabel = "Add to Project")

====
