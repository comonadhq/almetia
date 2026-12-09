---- MODULE B13MobileParity ----
EXTENDS Naturals

Spaces == {"none", "spaceA", "spaceB"}

VARIABLES
  activeSpace,
  cachedMediaSpace,
  mediaEvicted,
  attachmentOffsetMapped,
  highlightAnchored,
  editorBundleVerified,
  editorMountedOffline,
  reflectSourceLinked,
  reflectNoteSaved

vars == <<
  activeSpace,
  cachedMediaSpace,
  mediaEvicted,
  attachmentOffsetMapped,
  highlightAnchored,
  editorBundleVerified,
  editorMountedOffline,
  reflectSourceLinked,
  reflectNoteSaved
>>

Init ==
  /\ activeSpace = "none"
  /\ cachedMediaSpace = "none"
  /\ mediaEvicted = FALSE
  /\ attachmentOffsetMapped = FALSE
  /\ highlightAnchored = FALSE
  /\ editorBundleVerified = FALSE
  /\ editorMountedOffline = FALSE
  /\ reflectSourceLinked = FALSE
  /\ reflectNoteSaved = FALSE

SignIn(s) ==
  /\ s \in {"spaceA", "spaceB"}
  /\ activeSpace = "none"
  /\ cachedMediaSpace = "none"
  /\ activeSpace' = s
  /\ UNCHANGED <<
       cachedMediaSpace,
       mediaEvicted,
       attachmentOffsetMapped,
       highlightAnchored,
       editorBundleVerified,
       editorMountedOffline,
       reflectSourceLinked,
       reflectNoteSaved
     >>

CacheDocumentMedia ==
  /\ activeSpace \in {"spaceA", "spaceB"}
  /\ cachedMediaSpace = "none"
  /\ cachedMediaSpace' = activeSpace
  /\ mediaEvicted' = FALSE
  /\ UNCHANGED <<
       activeSpace,
       attachmentOffsetMapped,
       highlightAnchored,
       editorBundleVerified,
       editorMountedOffline,
       reflectSourceLinked,
       reflectNoteSaved
     >>

EvictDocumentMedia ==
  /\ cachedMediaSpace /= "none"
  /\ ~mediaEvicted
  /\ mediaEvicted' = TRUE
  /\ UNCHANGED <<
       activeSpace,
       cachedMediaSpace,
       attachmentOffsetMapped,
       highlightAnchored,
       editorBundleVerified,
       editorMountedOffline,
       reflectSourceLinked,
       reflectNoteSaved
     >>

MapAttachmentOffsets ==
  /\ activeSpace /= "none"
  /\ ~attachmentOffsetMapped
  /\ attachmentOffsetMapped' = TRUE
  /\ UNCHANGED <<
       activeSpace,
       cachedMediaSpace,
       mediaEvicted,
       highlightAnchored,
       editorBundleVerified,
       editorMountedOffline,
       reflectSourceLinked,
       reflectNoteSaved
     >>

AnchorHighlight ==
  /\ activeSpace /= "none"
  /\ attachmentOffsetMapped
  /\ ~highlightAnchored
  /\ highlightAnchored' = TRUE
  /\ UNCHANGED <<
       activeSpace,
       cachedMediaSpace,
       mediaEvicted,
       attachmentOffsetMapped,
       editorBundleVerified,
       editorMountedOffline,
       reflectSourceLinked,
       reflectNoteSaved
     >>

VerifyOfflineEditorBundle ==
  /\ ~editorBundleVerified
  /\ editorBundleVerified' = TRUE
  /\ UNCHANGED <<
       activeSpace,
       cachedMediaSpace,
       mediaEvicted,
       attachmentOffsetMapped,
       highlightAnchored,
       editorMountedOffline,
       reflectSourceLinked,
       reflectNoteSaved
     >>

MountOfflineEditor ==
  /\ editorBundleVerified
  /\ ~editorMountedOffline
  /\ editorMountedOffline' = TRUE
  /\ UNCHANGED <<
       activeSpace,
       cachedMediaSpace,
       mediaEvicted,
       attachmentOffsetMapped,
       highlightAnchored,
       editorBundleVerified,
       reflectSourceLinked,
       reflectNoteSaved
     >>

SaveReflectNote ==
  /\ activeSpace /= "none"
  /\ ~reflectNoteSaved
  /\ reflectSourceLinked' = TRUE
  /\ reflectNoteSaved' = TRUE
  /\ UNCHANGED <<
       activeSpace,
       cachedMediaSpace,
       mediaEvicted,
       attachmentOffsetMapped,
       highlightAnchored,
       editorBundleVerified,
       editorMountedOffline
     >>

SwitchSpace(nextSpace) ==
  /\ activeSpace \in {"spaceA", "spaceB"}
  /\ nextSpace \in {"spaceA", "spaceB"}
  /\ nextSpace /= activeSpace
  /\ activeSpace' = nextSpace
  /\ cachedMediaSpace' = "none"
  /\ mediaEvicted' = FALSE
  /\ UNCHANGED <<
       attachmentOffsetMapped,
       highlightAnchored,
       editorBundleVerified,
       editorMountedOffline,
       reflectSourceLinked,
       reflectNoteSaved
     >>

SignOut ==
  /\ activeSpace /= "none"
  /\ activeSpace' = "none"
  /\ cachedMediaSpace' = "none"
  /\ mediaEvicted' = FALSE
  /\ UNCHANGED <<
       attachmentOffsetMapped,
       highlightAnchored,
       editorBundleVerified,
       editorMountedOffline,
       reflectSourceLinked,
       reflectNoteSaved
     >>

Next ==
  \/ (\E s \in {"spaceA", "spaceB"} : SignIn(s))
  \/ CacheDocumentMedia
  \/ EvictDocumentMedia
  \/ MapAttachmentOffsets
  \/ AnchorHighlight
  \/ VerifyOfflineEditorBundle
  \/ MountOfflineEditor
  \/ SaveReflectNote
  \/ (\E nextSpace \in {"spaceA", "spaceB"} : SwitchSpace(nextSpace))
  \/ SignOut

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ activeSpace \in Spaces
  /\ cachedMediaSpace \in Spaces
  /\ mediaEvicted \in BOOLEAN
  /\ attachmentOffsetMapped \in BOOLEAN
  /\ highlightAnchored \in BOOLEAN
  /\ editorBundleVerified \in BOOLEAN
  /\ editorMountedOffline \in BOOLEAN
  /\ reflectSourceLinked \in BOOLEAN
  /\ reflectNoteSaved \in BOOLEAN

TenantMediaIsolation ==
  (cachedMediaSpace /= "none") => (cachedMediaSpace = activeSpace)

HighlightOffsetsRequireAttachmentMapping ==
  highlightAnchored => attachmentOffsetMapped

OfflineEditorRequiresVerifiedBundle ==
  editorMountedOffline => editorBundleVerified

ReflectSaveRequiresSourceLink ==
  reflectNoteSaved => reflectSourceLinked

====
