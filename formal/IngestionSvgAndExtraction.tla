---- MODULE IngestionSvgAndExtraction ----
VARIABLES
  svgCssPhase,
  svgSurfaceFill,
  svgAltSource,
  svgSecuritySanitized,
  canvasOverlayPresent,
  canvasCaptionKept,
  metadataDlPresent,
  legitimateDlKept,
  authorPreserved,
  extracted

vars == <<
  svgCssPhase,
  svgSurfaceFill,
  svgAltSource,
  svgSecuritySanitized,
  canvasOverlayPresent,
  canvasCaptionKept,
  metadataDlPresent,
  legitimateDlKept,
  authorPreserved,
  extracted
>>

Init ==
  /\ svgCssPhase = "raw"
  /\ svgSurfaceFill = "unset"
  /\ svgAltSource = "unset"
  /\ svgSecuritySanitized = FALSE
  /\ canvasOverlayPresent = TRUE
  /\ canvasCaptionKept = TRUE
  /\ metadataDlPresent = TRUE
  /\ legitimateDlKept = TRUE
  /\ authorPreserved = FALSE
  /\ extracted = FALSE

ResolvePageCssAndVars ==
  /\ svgCssPhase = "raw"
  /\ svgCssPhase' = "resolved"
  /\ svgSurfaceFill' \in {"light_resolved", "light_fallback"}
  /\ svgSecuritySanitized' = TRUE
  /\ UNCHANGED <<
       svgAltSource,
       canvasOverlayPresent,
       canvasCaptionKept,
       metadataDlPresent,
       legitimateDlKept,
       authorPreserved,
       extracted
     >>

ResolveSvgAccessibleName ==
  /\ svgAltSource = "unset"
  /\ svgAltSource' \in {"title", "aria_label", "aria_labelledby"}
  /\ UNCHANGED <<
       svgCssPhase,
       svgSurfaceFill,
       svgSecuritySanitized,
       canvasOverlayPresent,
       canvasCaptionKept,
       metadataDlPresent,
       legitimateDlKept,
       authorPreserved,
       extracted
     >>

RasterizeInlineSvg ==
  /\ svgCssPhase = "resolved"
  /\ svgSecuritySanitized = TRUE
  /\ svgAltSource /= "unset"
  /\ svgCssPhase' = "rasterized"
  /\ UNCHANGED <<
       svgSurfaceFill,
       svgAltSource,
       svgSecuritySanitized,
       canvasOverlayPresent,
       canvasCaptionKept,
       metadataDlPresent,
       legitimateDlKept,
       authorPreserved,
       extracted
     >>

StripCanvasOverlay ==
  /\ canvasOverlayPresent = TRUE
  /\ extracted = FALSE
  /\ canvasOverlayPresent' = FALSE
  /\ canvasCaptionKept' = TRUE
  /\ UNCHANGED <<
       svgCssPhase,
       svgSurfaceFill,
       svgAltSource,
       svgSecuritySanitized,
       metadataDlPresent,
       legitimateDlKept,
       authorPreserved,
       extracted
     >>

StripMetadataDl ==
  /\ metadataDlPresent = TRUE
  /\ extracted = FALSE
  /\ metadataDlPresent' = FALSE
  /\ authorPreserved' = TRUE
  /\ legitimateDlKept' = TRUE
  /\ UNCHANGED <<
       svgCssPhase,
       svgSurfaceFill,
       svgAltSource,
       svgSecuritySanitized,
       canvasOverlayPresent,
       canvasCaptionKept,
       extracted
     >>

RunDefuddleExtraction ==
  /\ extracted = FALSE
  /\ svgCssPhase = "rasterized"
  /\ canvasOverlayPresent = FALSE
  /\ metadataDlPresent = FALSE
  /\ extracted' = TRUE
  /\ UNCHANGED <<
       svgCssPhase,
       svgSurfaceFill,
       svgAltSource,
       svgSecuritySanitized,
       canvasOverlayPresent,
       canvasCaptionKept,
       metadataDlPresent,
       legitimateDlKept,
       authorPreserved
     >>

IdleAfterExtraction ==
  /\ extracted = TRUE
  /\ UNCHANGED vars

Next ==
  \/ ResolvePageCssAndVars
  \/ ResolveSvgAccessibleName
  \/ RasterizeInlineSvg
  \/ StripCanvasOverlay
  \/ StripMetadataDl
  \/ RunDefuddleExtraction
  \/ IdleAfterExtraction

Spec ==
  /\ Init
  /\ [][Next]_vars

TypeOK ==
  /\ svgCssPhase \in {"raw", "resolved", "rasterized"}
  /\ svgSurfaceFill \in {"unset", "light_resolved", "light_fallback", "black_default"}
  /\ svgAltSource \in {"unset", "title", "aria_label", "aria_labelledby", "generic"}
  /\ svgSecuritySanitized \in BOOLEAN
  /\ canvasOverlayPresent \in BOOLEAN
  /\ canvasCaptionKept \in BOOLEAN
  /\ metadataDlPresent \in BOOLEAN
  /\ legitimateDlKept \in BOOLEAN
  /\ authorPreserved \in BOOLEAN
  /\ extracted \in BOOLEAN

SvgNeverBlackOnRasterize ==
  svgCssPhase = "rasterized" =>
    (svgSurfaceFill \in {"light_resolved", "light_fallback"} /\ svgSecuritySanitized = TRUE)

SvgAltPreservedWhenLabelled ==
  svgCssPhase = "rasterized" =>
    svgAltSource \in {"title", "aria_label", "aria_labelledby"}

NoOverlayOrMetadataLeak ==
  extracted = TRUE =>
    (canvasOverlayPresent = FALSE /\
     metadataDlPresent = FALSE /\
     canvasCaptionKept = TRUE /\
     legitimateDlKept = TRUE /\
     authorPreserved = TRUE)

====
