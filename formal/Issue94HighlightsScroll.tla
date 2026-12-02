---- MODULE Issue94HighlightsScroll ----
EXTENDS Naturals

Viewports == {"mobile_short", "desktop"}
HighlightLengths == {"short", "long"}

VARIABLES
  viewport,
  highlightLength,
  clampOnPaddedOuter,
  mainOverflowAuto,
  drawerScrollContainer,
  lineBleedsIntoPadding,
  drawerControlsReachable,
  singleDocumentScroll,
  settled

vars == <<
  viewport,
  highlightLength,
  clampOnPaddedOuter,
  mainOverflowAuto,
  drawerScrollContainer,
  lineBleedsIntoPadding,
  drawerControlsReachable,
  singleDocumentScroll,
  settled
>>

Init ==
  /\ viewport \in Viewports
  /\ highlightLength \in HighlightLengths
  /\ clampOnPaddedOuter = FALSE
  /\ mainOverflowAuto = FALSE
  /\ drawerScrollContainer = TRUE
  /\ lineBleedsIntoPadding = FALSE
  /\ drawerControlsReachable = TRUE
  /\ singleDocumentScroll = TRUE
  /\ settled = FALSE

RenderLayout ==
  /\ settled = FALSE
  /\ lineBleedsIntoPadding' = (highlightLength = "long" /\ clampOnPaddedOuter)
  /\ singleDocumentScroll' = ~mainOverflowAuto
  /\ drawerControlsReachable' = (viewport = "desktop" \/ drawerScrollContainer)
  /\ settled' = TRUE
  /\ UNCHANGED <<viewport, highlightLength, clampOnPaddedOuter, mainOverflowAuto, drawerScrollContainer>>

Done ==
  /\ settled = TRUE
  /\ UNCHANGED vars

Next ==
  \/ RenderLayout
  \/ Done

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(RenderLayout)

TypeOK ==
  /\ viewport \in Viewports
  /\ highlightLength \in HighlightLengths
  /\ clampOnPaddedOuter \in BOOLEAN
  /\ mainOverflowAuto \in BOOLEAN
  /\ drawerScrollContainer \in BOOLEAN
  /\ lineBleedsIntoPadding \in BOOLEAN
  /\ drawerControlsReachable \in BOOLEAN
  /\ singleDocumentScroll \in BOOLEAN
  /\ settled \in BOOLEAN

NoHighlightBleed ==
  ~lineBleedsIntoPadding

SingleDocumentScroll ==
  singleDocumentScroll

DrawerReachableOnShortMobile ==
  drawerControlsReachable

EventuallySettled ==
  <>[] settled

====
