---- MODULE ProductBugFixes ----
VARIABLES
  signedInLoginRedirect,
  redirectCookiesCopied,
  lineSepBlockKind,
  listFenceState,
  paritySkippedImages,
  pointerDragging,
  popoverMounted,
  popoverFlow,
  proseShiftPx

vars == <<
  signedInLoginRedirect,
  redirectCookiesCopied,
  lineSepBlockKind,
  listFenceState,
  paritySkippedImages,
  pointerDragging,
  popoverMounted,
  popoverFlow,
  proseShiftPx
>>

Init ==
  /\ signedInLoginRedirect = "idle"
  /\ redirectCookiesCopied = FALSE
  /\ lineSepBlockKind = "pending"
  /\ listFenceState = "idle"
  /\ paritySkippedImages = 0
  /\ pointerDragging = FALSE
  /\ popoverMounted = FALSE
  /\ popoverFlow = "fixed"
  /\ proseShiftPx = 0

HandleSignedInLoginRedirect ==
  /\ signedInLoginRedirect = "idle"
  /\ signedInLoginRedirect' = "absolute_same_origin"
  /\ redirectCookiesCopied' = TRUE
  /\ UNCHANGED <<
       lineSepBlockKind,
       listFenceState,
       paritySkippedImages,
       pointerDragging,
       popoverMounted,
       popoverFlow,
       proseShiftPx
     >>

ProjectLineSeparatorBlock ==
  /\ lineSepBlockKind = "pending"
  /\ lineSepBlockKind' \in {"heading", "list_item", "code"}
  /\ UNCHANGED <<
       signedInLoginRedirect,
       redirectCookiesCopied,
       listFenceState,
       paritySkippedImages,
       pointerDragging,
       popoverMounted,
       popoverFlow,
       proseShiftPx
     >>

OpenListItemFence ==
  /\ listFenceState = "idle"
  /\ listFenceState' = "open_in_list"
  /\ UNCHANGED <<
       signedInLoginRedirect,
       redirectCookiesCopied,
       lineSepBlockKind,
       paritySkippedImages,
       pointerDragging,
       popoverMounted,
       popoverFlow,
       proseShiftPx
     >>

CloseListItemFence ==
  /\ listFenceState = "open_in_list"
  /\ listFenceState' = "closed"
  /\ paritySkippedImages' = 0
  /\ UNCHANGED <<
       signedInLoginRedirect,
       redirectCookiesCopied,
       lineSepBlockKind,
       pointerDragging,
       popoverMounted,
       popoverFlow,
       proseShiftPx
     >>

StartPointerDrag ==
  /\ pointerDragging = FALSE
  /\ popoverMounted = FALSE
  /\ pointerDragging' = TRUE
  /\ UNCHANGED <<
       signedInLoginRedirect,
       redirectCookiesCopied,
       lineSepBlockKind,
       listFenceState,
       paritySkippedImages,
       popoverMounted,
       popoverFlow,
       proseShiftPx
     >>

SelectionChangeEvent ==
  /\ pointerDragging = FALSE
  /\ popoverMounted = FALSE
  /\ popoverMounted' = TRUE
  /\ proseShiftPx' = IF popoverFlow = "fixed" THEN 0 ELSE 96
  /\ UNCHANGED <<
       signedInLoginRedirect,
       redirectCookiesCopied,
       lineSepBlockKind,
       listFenceState,
       paritySkippedImages,
       pointerDragging,
       popoverFlow
     >>

ReleasePointerDrag ==
  /\ pointerDragging = TRUE
  /\ pointerDragging' = FALSE
  /\ popoverMounted' = TRUE
  /\ proseShiftPx' = IF popoverFlow = "fixed" THEN 0 ELSE 96
  /\ UNCHANGED <<
       signedInLoginRedirect,
       redirectCookiesCopied,
       lineSepBlockKind,
       listFenceState,
       paritySkippedImages,
       popoverFlow
     >>

DismissSelectionPopover ==
  /\ popoverMounted = TRUE
  /\ popoverMounted' = FALSE
  /\ proseShiftPx' = 0
  /\ UNCHANGED <<
       signedInLoginRedirect,
       redirectCookiesCopied,
       lineSepBlockKind,
       listFenceState,
       paritySkippedImages,
       pointerDragging,
       popoverFlow
     >>

Next ==
  \/ HandleSignedInLoginRedirect
  \/ ProjectLineSeparatorBlock
  \/ OpenListItemFence
  \/ CloseListItemFence
  \/ StartPointerDrag
  \/ SelectionChangeEvent
  \/ ReleasePointerDrag
  \/ DismissSelectionPopover

Spec ==
  /\ Init
  /\ [][Next]_vars

TypeOK ==
  /\ signedInLoginRedirect \in {"idle", "absolute_same_origin", "relative"}
  /\ redirectCookiesCopied \in BOOLEAN
  /\ lineSepBlockKind \in {"pending", "heading", "list_item", "code", "paragraph"}
  /\ listFenceState \in {"idle", "open_in_list", "closed", "unclosed_swallow"}
  /\ paritySkippedImages \in {0, 1}
  /\ pointerDragging \in BOOLEAN
  /\ popoverMounted \in BOOLEAN
  /\ popoverFlow \in {"fixed", "normal"}
  /\ proseShiftPx \in {0, 96}

LoginRedirectAlwaysAbsolute ==
  signedInLoginRedirect /= "relative" /\
  (signedInLoginRedirect = "absolute_same_origin" => redirectCookiesCopied = TRUE)

LineSepBlockNeverMisclassified ==
  lineSepBlockKind /= "paragraph"

ListFenceClosesCleanly ==
  listFenceState /= "unclosed_swallow" /\
  (listFenceState = "closed" => paritySkippedImages = 0)

NoMidDragCapture ==
  pointerDragging => popoverMounted = FALSE

ProseStationary ==
  proseShiftPx = 0

====
