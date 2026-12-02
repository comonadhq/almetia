---- MODULE Issue94HighlightsScroll ----
EXTENDS Naturals

Viewports == {"mobile_short", "desktop"}
HighlightLengths == {"short", "long"}

VARIABLES
  viewport,
  highlightLength,
  switchChecked,
  clampOnPaddedOuter,
  mainOverflowAuto,
  drawerScrollContainer,
  switchResetsMarginStart,
  lineBleedsIntoPadding,
  drawerControlsReachable,
  singleDocumentScroll,
  switchThumbInsideTrack,
  settled

vars == <<
  viewport,
  highlightLength,
  switchChecked,
  clampOnPaddedOuter,
  mainOverflowAuto,
  drawerScrollContainer,
  switchResetsMarginStart,
  lineBleedsIntoPadding,
  drawerControlsReachable,
  singleDocumentScroll,
  switchThumbInsideTrack,
  settled
>>

Init ==
  /\ viewport \in Viewports
  /\ highlightLength \in HighlightLengths
  /\ switchChecked \in BOOLEAN
  /\ clampOnPaddedOuter = FALSE
  /\ mainOverflowAuto = FALSE
  /\ drawerScrollContainer = TRUE
  /\ switchResetsMarginStart = TRUE
  /\ lineBleedsIntoPadding = FALSE
  /\ drawerControlsReachable = TRUE
  /\ singleDocumentScroll = TRUE
  /\ switchThumbInsideTrack = TRUE
  /\ settled = FALSE

RenderLayout ==
  /\ settled = FALSE
  /\ lineBleedsIntoPadding' = (highlightLength = "long" /\ clampOnPaddedOuter)
  /\ singleDocumentScroll' = ~mainOverflowAuto
  /\ drawerControlsReachable' = (viewport = "desktop" \/ drawerScrollContainer)
  /\ switchThumbInsideTrack' = (~switchChecked \/ switchResetsMarginStart)
  /\ settled' = TRUE
  /\ UNCHANGED <<
      viewport,
      highlightLength,
      switchChecked,
      clampOnPaddedOuter,
      mainOverflowAuto,
      drawerScrollContainer,
      switchResetsMarginStart
    >>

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
  /\ switchChecked \in BOOLEAN
  /\ clampOnPaddedOuter \in BOOLEAN
  /\ mainOverflowAuto \in BOOLEAN
  /\ drawerScrollContainer \in BOOLEAN
  /\ switchResetsMarginStart \in BOOLEAN
  /\ lineBleedsIntoPadding \in BOOLEAN
  /\ drawerControlsReachable \in BOOLEAN
  /\ singleDocumentScroll \in BOOLEAN
  /\ switchThumbInsideTrack \in BOOLEAN
  /\ settled \in BOOLEAN

NoHighlightBleed ==
  ~lineBleedsIntoPadding

SingleDocumentScroll ==
  singleDocumentScroll

DrawerReachableOnShortMobile ==
  drawerControlsReachable

SwitchThumbWithinTrack ==
  switchThumbInsideTrack

EventuallySettled ==
  <>[] settled

====
