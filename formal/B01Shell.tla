---- MODULE B01Shell ----
EXTENDS Naturals

VARIABLES
  sidebarState,
  cookieState,
  paletteOpen,
  helpOpen,
  helpSnapshotCount,
  drawerOpen,
  viewport,
  focusTarget,
  imeComposing,
  inEditable,
  focusedControl,
  doubleFired,
  modBFiredInEditor,
  imeBypassed

vars == <<
  sidebarState,
  cookieState,
  paletteOpen,
  helpOpen,
  helpSnapshotCount,
  drawerOpen,
  viewport,
  focusTarget,
  imeComposing,
  inEditable,
  focusedControl,
  doubleFired,
  modBFiredInEditor,
  imeBypassed
>>

SidebarValues == {"expanded", "collapsed"}
ViewportValues == {"mobile", "desktop"}
FocusTargets == {"body", "button", "editor", "drawer", "desktopToggle"}

TypeOK ==
  /\ sidebarState \in SidebarValues
  /\ cookieState \in SidebarValues
  /\ paletteOpen \in BOOLEAN
  /\ helpOpen \in BOOLEAN
  /\ helpSnapshotCount \in 0..2
  /\ drawerOpen \in BOOLEAN
  /\ viewport \in ViewportValues
  /\ focusTarget \in FocusTargets
  /\ imeComposing \in BOOLEAN
  /\ inEditable \in BOOLEAN
  /\ focusedControl \in BOOLEAN
  /\ doubleFired \in BOOLEAN
  /\ modBFiredInEditor \in BOOLEAN
  /\ imeBypassed \in BOOLEAN

Init ==
  /\ sidebarState = "expanded"
  /\ cookieState = "expanded"
  /\ paletteOpen = FALSE
  /\ helpOpen = FALSE
  /\ helpSnapshotCount = 0
  /\ drawerOpen = FALSE
  /\ viewport = "desktop"
  /\ focusTarget = "body"
  /\ imeComposing = FALSE
  /\ inEditable = FALSE
  /\ focusedControl = FALSE
  /\ doubleFired = FALSE
  /\ modBFiredInEditor = FALSE
  /\ imeBypassed = FALSE

EnterEditor ==
  /\ ~paletteOpen /\ ~helpOpen /\ ~drawerOpen
  /\ inEditable' = TRUE
  /\ focusedControl' = FALSE
  /\ focusTarget' = "editor"
  /\ UNCHANGED <<sidebarState, cookieState, paletteOpen, helpOpen, helpSnapshotCount, drawerOpen, viewport, imeComposing, doubleFired, modBFiredInEditor, imeBypassed>>

FocusButton ==
  /\ ~paletteOpen /\ ~helpOpen /\ ~drawerOpen
  /\ inEditable' = FALSE
  /\ focusedControl' = TRUE
  /\ focusTarget' = "button"
  /\ UNCHANGED <<sidebarState, cookieState, paletteOpen, helpOpen, helpSnapshotCount, drawerOpen, viewport, imeComposing, doubleFired, modBFiredInEditor, imeBypassed>>

FocusBody ==
  /\ ~paletteOpen /\ ~helpOpen /\ ~drawerOpen
  /\ inEditable' = FALSE
  /\ focusedControl' = FALSE
  /\ focusTarget' = "body"
  /\ UNCHANGED <<sidebarState, cookieState, paletteOpen, helpOpen, helpSnapshotCount, drawerOpen, viewport, imeComposing, doubleFired, modBFiredInEditor, imeBypassed>>

ToggleIme ==
  /\ imeComposing' = ~imeComposing
  /\ UNCHANGED <<sidebarState, cookieState, paletteOpen, helpOpen, helpSnapshotCount, drawerOpen, viewport, focusTarget, inEditable, focusedControl, doubleFired, modBFiredInEditor, imeBypassed>>

PressModB ==
  /\ ~paletteOpen /\ ~helpOpen /\ ~drawerOpen
  /\ ~imeComposing
  /\ ~inEditable
  /\ sidebarState' = IF sidebarState = "expanded" THEN "collapsed" ELSE "expanded"
  /\ cookieState' = sidebarState'
  /\ modBFiredInEditor' = (modBFiredInEditor \/ inEditable)
  /\ imeBypassed' = (imeBypassed \/ imeComposing)
  /\ UNCHANGED <<paletteOpen, helpOpen, helpSnapshotCount, drawerOpen, viewport, focusTarget, imeComposing, inEditable, focusedControl, doubleFired>>

PressSpaceOnControl ==
  /\ ~paletteOpen /\ ~helpOpen /\ ~drawerOpen
  /\ ~imeComposing
  /\ focusedControl
  /\ doubleFired' = FALSE
  /\ UNCHANGED <<sidebarState, cookieState, paletteOpen, helpOpen, helpSnapshotCount, drawerOpen, viewport, focusTarget, imeComposing, inEditable, focusedControl, modBFiredInEditor, imeBypassed>>

OpenHelpWithShiftQuestion ==
  /\ ~paletteOpen /\ ~helpOpen /\ ~drawerOpen
  /\ ~imeComposing
  /\ ~inEditable
  /\ helpSnapshotCount' = 2
  /\ helpOpen' = TRUE
  /\ UNCHANGED <<sidebarState, cookieState, paletteOpen, drawerOpen, viewport, focusTarget, imeComposing, inEditable, focusedControl, doubleFired, modBFiredInEditor, imeBypassed>>

CloseHelp ==
  /\ helpOpen
  /\ helpOpen' = FALSE
  /\ helpSnapshotCount' = 0
  /\ UNCHANGED <<sidebarState, cookieState, paletteOpen, drawerOpen, viewport, focusTarget, imeComposing, inEditable, focusedControl, doubleFired, modBFiredInEditor, imeBypassed>>

OpenPalette ==
  /\ ~paletteOpen /\ ~helpOpen /\ ~drawerOpen
  /\ ~imeComposing
  /\ paletteOpen' = TRUE
  /\ UNCHANGED <<sidebarState, cookieState, helpOpen, helpSnapshotCount, drawerOpen, viewport, focusTarget, imeComposing, inEditable, focusedControl, doubleFired, modBFiredInEditor, imeBypassed>>

ClosePaletteModalLayer ==
  /\ paletteOpen
  /\ paletteOpen' = FALSE
  /\ UNCHANGED <<sidebarState, cookieState, helpOpen, helpSnapshotCount, drawerOpen, viewport, focusTarget, imeComposing, inEditable, focusedControl, doubleFired, modBFiredInEditor, imeBypassed>>

OpenMobileDrawer ==
  /\ ~paletteOpen /\ ~helpOpen /\ ~drawerOpen
  /\ viewport' = "mobile"
  /\ drawerOpen' = TRUE
  /\ focusTarget' = "drawer"
  /\ UNCHANGED <<sidebarState, cookieState, paletteOpen, helpOpen, helpSnapshotCount, imeComposing, inEditable, focusedControl, doubleFired, modBFiredInEditor, imeBypassed>>

ResizeDrawerToDesktop ==
  /\ drawerOpen
  /\ viewport = "mobile"
  /\ viewport' = "desktop"
  /\ drawerOpen' = FALSE
  /\ focusTarget' = "desktopToggle"
  /\ UNCHANGED <<sidebarState, cookieState, paletteOpen, helpOpen, helpSnapshotCount, imeComposing, inEditable, focusedControl, doubleFired, modBFiredInEditor, imeBypassed>>

HydrateFromInvalidCookie ==
  /\ ~paletteOpen /\ ~helpOpen /\ ~drawerOpen
  /\ sidebarState' = "expanded"
  /\ cookieState' = "expanded"
  /\ UNCHANGED <<paletteOpen, helpOpen, helpSnapshotCount, drawerOpen, viewport, focusTarget, imeComposing, inEditable, focusedControl, doubleFired, modBFiredInEditor, imeBypassed>>

Next ==
  \/ EnterEditor
  \/ FocusButton
  \/ FocusBody
  \/ ToggleIme
  \/ PressModB
  \/ PressSpaceOnControl
  \/ OpenHelpWithShiftQuestion
  \/ CloseHelp
  \/ OpenPalette
  \/ ClosePaletteModalLayer
  \/ OpenMobileDrawer
  \/ ResizeDrawerToDesktop
  \/ HydrateFromInvalidCookie

Spec == Init /\ [][Next]_vars

NoEditorOrImeHotkeyLeak ==
  /\ ~modBFiredInEditor
  /\ ~imeBypassed
  /\ ~doubleFired

HelpSnapshotCapturedBeforeOpen ==
  helpOpen => helpSnapshotCount > 0

CookieMatchesSidebarAndDrawerFocusSafe ==
  /\ sidebarState = cookieState
  /\ (viewport = "desktop" => ~drawerOpen /\ focusTarget /= "drawer")
====
