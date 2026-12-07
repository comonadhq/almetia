----------------------------- MODULE B04Markdown -----------------------------
EXTENDS Integers

DocKeys == {1, 2}
DocKinds == {"clean", "lossy"}
EditorModes == {"wysiwyg", "raw"}
CursorContexts == {"prose", "code", "link"}
Values == 0..2
PmValues == {-1, 0, 1, 2}

VARIABLES
  docKey,
  docKind,
  mode,
  modeLatched,
  lossyConfirmed,
  propVal,
  pmVal,
  pendingEchoes,
  historyDocKey,
  historyNeedsReset,
  cursorContext,
  mentionOpen,
  dirtyWrites,
  userEdited

vars == <<
  docKey,
  docKind,
  mode,
  modeLatched,
  lossyConfirmed,
  propVal,
  pmVal,
  pendingEchoes,
  historyDocKey,
  historyNeedsReset,
  cursorContext,
  mentionOpen,
  dirtyWrites,
  userEdited
>>

Init ==
  /\ docKey = 1
  /\ docKind \in DocKinds
  /\ mode = IF docKind = "clean" THEN "wysiwyg" ELSE "raw"
  /\ modeLatched = FALSE
  /\ lossyConfirmed = FALSE
  /\ propVal \in {0, 1}
  /\ pmVal = IF docKind = "clean" THEN propVal ELSE -1
  /\ pendingEchoes = 0
  /\ historyDocKey = 1
  /\ historyNeedsReset = FALSE
  /\ cursorContext = "prose"
  /\ mentionOpen = FALSE
  /\ dirtyWrites = 0
  /\ userEdited = FALSE

WysiwygEdit ==
  /\ mode = "wysiwyg"
  /\ pmVal >= 0
  /\ pmVal < 2
  /\ pendingEchoes < 2
  /\ dirtyWrites < 2
  /\ pmVal' = pmVal + 1
  /\ pendingEchoes' = pendingEchoes + 1
  /\ modeLatched' = TRUE
  /\ dirtyWrites' = dirtyWrites + 1
  /\ userEdited' = TRUE
  /\ UNCHANGED <<
       docKey, docKind, mode, lossyConfirmed, propVal,
       historyDocKey, historyNeedsReset, cursorContext, mentionOpen
     >>

DeliverEcho ==
  /\ mode = "wysiwyg"
  /\ pendingEchoes > 0
  /\ propVal' = IF pendingEchoes = 1 THEN pmVal ELSE propVal
  /\ pendingEchoes' = pendingEchoes - 1
  /\ UNCHANGED <<
       docKey, docKind, mode, modeLatched, lossyConfirmed, pmVal,
       historyDocKey, historyNeedsReset, cursorContext, mentionOpen,
       dirtyWrites, userEdited
     >>

ExternalSync(nextVal) ==
  /\ nextVal \in Values
  /\ propVal' = nextVal
  /\ pendingEchoes' = 0
  /\ pmVal' = IF mode = "wysiwyg" THEN nextVal ELSE -1
  /\ mentionOpen' = FALSE
  /\ UNCHANGED <<
       docKey, docKind, mode, modeLatched, lossyConfirmed,
       historyDocKey, historyNeedsReset, cursorContext,
       dirtyWrites, userEdited
     >>

AsyncLoadLossy ==
  /\ ~modeLatched
  /\ mode = "wysiwyg"
  /\ propVal = 0
  /\ docKind = "clean"
  /\ docKind' = "lossy"
  /\ propVal' = 1
  /\ mode' = "raw"
  /\ pmVal' = -1
  /\ pendingEchoes' = 0
  /\ mentionOpen' = FALSE
  /\ UNCHANGED <<
       docKey, modeLatched, lossyConfirmed, historyDocKey,
       historyNeedsReset, cursorContext, dirtyWrites, userEdited
     >>

RawEdit(nextKind, nextVal) ==
  /\ mode = "raw"
  /\ nextKind \in DocKinds
  /\ nextVal \in Values
  /\ dirtyWrites < 2
  /\ docKind' = nextKind
  /\ propVal' = nextVal
  /\ pmVal' = -1
  /\ pendingEchoes' = 0
  /\ modeLatched' = TRUE
  /\ lossyConfirmed' = IF nextKind = "clean" THEN FALSE ELSE lossyConfirmed
  /\ dirtyWrites' = dirtyWrites + 1
  /\ userEdited' = TRUE
  /\ UNCHANGED <<
       docKey, mode, historyDocKey, historyNeedsReset,
       cursorContext, mentionOpen
     >>

SwitchRawToRichClean ==
  /\ mode = "raw"
  /\ docKind = "clean"
  /\ mode' = "wysiwyg"
  /\ modeLatched' = TRUE
  /\ pmVal' = propVal
  /\ pendingEchoes' = 0
  /\ historyDocKey' = IF historyNeedsReset THEN docKey ELSE historyDocKey
  /\ historyNeedsReset' = FALSE
  /\ mentionOpen' = FALSE
  /\ UNCHANGED <<
       docKey, docKind, lossyConfirmed, propVal,
       cursorContext, dirtyWrites, userEdited
     >>

ConfirmSwitchRawToRichLossy ==
  /\ mode = "raw"
  /\ docKind = "lossy"
  /\ mode' = "wysiwyg"
  /\ modeLatched' = TRUE
  /\ lossyConfirmed' = TRUE
  /\ pmVal' = propVal
  /\ pendingEchoes' = 0
  /\ historyDocKey' = IF historyNeedsReset THEN docKey ELSE historyDocKey
  /\ historyNeedsReset' = FALSE
  /\ mentionOpen' = FALSE
  /\ UNCHANGED <<
       docKey, docKind, propVal, cursorContext, dirtyWrites, userEdited
     >>

SwitchRichToRaw ==
  /\ mode = "wysiwyg"
  /\ mode' = "raw"
  /\ modeLatched' = TRUE
  /\ mentionOpen' = FALSE
  /\ UNCHANGED <<
       docKey, docKind, lossyConfirmed, propVal, pmVal, pendingEchoes,
       historyDocKey, historyNeedsReset, cursorContext,
       dirtyWrites, userEdited
     >>

SwitchDocument(nextKey, nextKind, nextVal) ==
  /\ nextKey \in DocKeys
  /\ nextKey # docKey
  /\ nextKind \in DocKinds
  /\ nextVal \in {0, 1}
  /\ docKey' = nextKey
  /\ docKind' = nextKind
  /\ mode' = IF nextKind = "clean" THEN "wysiwyg" ELSE "raw"
  /\ modeLatched' = FALSE
  /\ lossyConfirmed' = FALSE
  /\ propVal' = nextVal
  /\ pmVal' = IF nextKind = "clean" THEN nextVal ELSE -1
  /\ pendingEchoes' = 0
  /\ historyDocKey' = IF nextKind = "clean" THEN nextKey ELSE historyDocKey
  /\ historyNeedsReset' = (nextKind = "lossy")
  /\ mentionOpen' = FALSE
  /\ UNCHANGED << cursorContext, dirtyWrites, userEdited >>

MoveCursor(nextCtx) ==
  /\ nextCtx \in CursorContexts
  /\ cursorContext' = nextCtx
  /\ mentionOpen' = IF nextCtx = "prose" THEN mentionOpen ELSE FALSE
  /\ UNCHANGED <<
       docKey, docKind, mode, modeLatched, lossyConfirmed, propVal, pmVal,
       pendingEchoes, historyDocKey, historyNeedsReset,
       dirtyWrites, userEdited
     >>

TriggerMention ==
  /\ cursorContext = "prose"
  /\ ~mentionOpen
  /\ mentionOpen' = TRUE
  /\ UNCHANGED <<
       docKey, docKind, mode, modeLatched, lossyConfirmed, propVal, pmVal,
       pendingEchoes, historyDocKey, historyNeedsReset, cursorContext,
       dirtyWrites, userEdited
     >>

Next ==
  \/ WysiwygEdit
  \/ DeliverEcho
  \/ \E v \in Values : ExternalSync(v)
  \/ AsyncLoadLossy
  \/ \E k \in DocKinds, v \in Values : RawEdit(k, v)
  \/ SwitchRawToRichClean
  \/ ConfirmSwitchRawToRichLossy
  \/ SwitchRichToRaw
  \/ \E dk \in DocKeys, k \in DocKinds, v \in {0, 1} : SwitchDocument(dk, k, v)
  \/ \E ctx \in CursorContexts : MoveCursor(ctx)
  \/ TriggerMention

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ docKey \in DocKeys
  /\ docKind \in DocKinds
  /\ mode \in EditorModes
  /\ modeLatched \in BOOLEAN
  /\ lossyConfirmed \in BOOLEAN
  /\ propVal \in Values
  /\ pmVal \in PmValues
  /\ pendingEchoes \in 0..2
  /\ historyDocKey \in DocKeys
  /\ historyNeedsReset \in BOOLEAN
  /\ cursorContext \in CursorContexts
  /\ mentionOpen \in BOOLEAN
  /\ dirtyWrites \in 0..2
  /\ userEdited \in BOOLEAN

RichEditorHydratedAndNoSilentLoss ==
  /\ (mode = "wysiwyg" => pmVal # -1)
  /\ ((mode = "wysiwyg" /\ pendingEchoes = 0) => pmVal = propVal)
  /\ ((mode = "wysiwyg" /\ docKind = "lossy") => lossyConfirmed)

NoCrossDocumentUndo ==
  mode = "wysiwyg" => (historyDocKey = docKey /\ ~historyNeedsReset)

NoOpMountAndCodeSafeMention ==
  /\ (~userEdited => dirtyWrites = 0)
  /\ (mentionOpen => cursorContext = "prose")

=============================================================================
