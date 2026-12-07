----------------------------- MODULE B04Markdown -----------------------------
EXTENDS Integers

DocKinds == {"clean", "lossy_crlf", "lossy_image"}
EditorModes == {"wysiwyg", "raw"}
CursorContexts == {"prose", "code", "link"}

VARIABLES
  docKind,
  editorMode,
  noticeShown,
  dirtyWrites,
  userEdited,
  cursorContext,
  mentionOpen,
  pendingEchoes,
  editorTextLen,
  syncedTextLen,
  unsafeLinksInDoc,
  remoteImgRendered,
  readerPlainLen,
  readerDomTextLen

vars == <<
  docKind,
  editorMode,
  noticeShown,
  dirtyWrites,
  userEdited,
  cursorContext,
  mentionOpen,
  pendingEchoes,
  editorTextLen,
  syncedTextLen,
  unsafeLinksInDoc,
  remoteImgRendered,
  readerPlainLen,
  readerDomTextLen
>>

Init ==
  /\ docKind \in DocKinds
  /\ editorMode = IF docKind = "clean" THEN "wysiwyg" ELSE "raw"
  /\ noticeShown = (docKind # "clean")
  /\ dirtyWrites = 0
  /\ userEdited = FALSE
  /\ cursorContext = "prose"
  /\ mentionOpen = FALSE
  /\ pendingEchoes = 0
  /\ editorTextLen = 0
  /\ syncedTextLen = 0
  /\ unsafeLinksInDoc = FALSE
  /\ remoteImgRendered = FALSE
  /\ readerPlainLen \in 1..2
  /\ readerDomTextLen = readerPlainLen

TypeChar ==
  /\ editorTextLen < 3
  /\ pendingEchoes < 2
  /\ dirtyWrites < 3
  /\ editorTextLen' = editorTextLen + 1
  /\ pendingEchoes' = pendingEchoes + 1
  /\ dirtyWrites' = dirtyWrites + 1
  /\ userEdited' = TRUE
  /\ UNCHANGED <<
       docKind, editorMode, noticeShown, cursorContext, mentionOpen,
       syncedTextLen, unsafeLinksInDoc, remoteImgRendered,
       readerPlainLen, readerDomTextLen
     >>

DeliverEcho ==
  /\ pendingEchoes > 0
  /\ syncedTextLen < editorTextLen
  /\ syncedTextLen' = syncedTextLen + 1
  /\ pendingEchoes' = pendingEchoes - 1
  /\ editorTextLen' = editorTextLen
  /\ UNCHANGED <<
       docKind, editorMode, noticeShown, dirtyWrites, userEdited,
       cursorContext, mentionOpen, unsafeLinksInDoc, remoteImgRendered,
       readerPlainLen, readerDomTextLen
     >>

ExternalSync(nextLen) ==
  /\ nextLen \in 0..2
  /\ pendingEchoes = 0
  /\ editorTextLen' = nextLen
  /\ syncedTextLen' = nextLen
  /\ mentionOpen' = FALSE
  /\ UNCHANGED <<
       docKind, editorMode, noticeShown, dirtyWrites, userEdited,
       cursorContext, pendingEchoes, unsafeLinksInDoc, remoteImgRendered,
       readerPlainLen, readerDomTextLen
     >>

MoveCursor(nextCtx) ==
  /\ nextCtx \in CursorContexts
  /\ cursorContext' = nextCtx
  /\ mentionOpen' = IF nextCtx = "prose" THEN mentionOpen ELSE FALSE
  /\ UNCHANGED <<
       docKind, editorMode, noticeShown, dirtyWrites, userEdited,
       pendingEchoes, editorTextLen, syncedTextLen, unsafeLinksInDoc,
       remoteImgRendered, readerPlainLen, readerDomTextLen
     >>

TriggerMention ==
  /\ cursorContext = "prose"
  /\ ~mentionOpen
  /\ mentionOpen' = TRUE
  /\ UNCHANGED <<
       docKind, editorMode, noticeShown, dirtyWrites, userEdited,
       cursorContext, pendingEchoes, editorTextLen, syncedTextLen,
       unsafeLinksInDoc, remoteImgRendered, readerPlainLen, readerDomTextLen
     >>

InsertMention ==
  /\ mentionOpen
  /\ cursorContext = "prose"
  /\ editorTextLen < 3
  /\ pendingEchoes < 2
  /\ dirtyWrites < 3
  /\ mentionOpen' = FALSE
  /\ editorTextLen' = editorTextLen + 1
  /\ pendingEchoes' = pendingEchoes + 1
  /\ dirtyWrites' = dirtyWrites + 1
  /\ userEdited' = TRUE
  /\ unsafeLinksInDoc' = FALSE
  /\ UNCHANGED <<
       docKind, editorMode, noticeShown, cursorContext, syncedTextLen,
       remoteImgRendered, readerPlainLen, readerDomTextLen
     >>

SanitizeUnsafeContent ==
  /\ unsafeLinksInDoc' = FALSE
  /\ remoteImgRendered' = FALSE
  /\ UNCHANGED <<
       docKind, editorMode, noticeShown, dirtyWrites, userEdited,
       cursorContext, mentionOpen, pendingEchoes, editorTextLen,
       syncedTextLen, readerPlainLen, readerDomTextLen
     >>

ToggleMode ==
  /\ editorMode' = IF editorMode = "raw" THEN "wysiwyg" ELSE "raw"
  /\ noticeShown' = (editorMode' = "raw" /\ docKind # "clean")
  /\ mentionOpen' = FALSE
  /\ UNCHANGED <<
       docKind, dirtyWrites, userEdited, cursorContext, pendingEchoes,
       editorTextLen, syncedTextLen, unsafeLinksInDoc, remoteImgRendered,
       readerPlainLen, readerDomTextLen
     >>

RenderReaderSpans ==
  /\ readerDomTextLen' = readerPlainLen
  /\ UNCHANGED <<
       docKind, editorMode, noticeShown, dirtyWrites, userEdited,
       cursorContext, mentionOpen, pendingEchoes, editorTextLen,
       syncedTextLen, unsafeLinksInDoc, remoteImgRendered, readerPlainLen
     >>

Next ==
  \/ TypeChar
  \/ DeliverEcho
  \/ \E len \in 0..2 : ExternalSync(len)
  \/ \E ctx \in CursorContexts : MoveCursor(ctx)
  \/ TriggerMention
  \/ InsertMention
  \/ SanitizeUnsafeContent
  \/ ToggleMode
  \/ RenderReaderSpans

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ docKind \in DocKinds
  /\ editorMode \in EditorModes
  /\ noticeShown \in BOOLEAN
  /\ dirtyWrites \in 0..3
  /\ userEdited \in BOOLEAN
  /\ cursorContext \in CursorContexts
  /\ mentionOpen \in BOOLEAN
  /\ pendingEchoes \in 0..2
  /\ editorTextLen \in 0..3
  /\ syncedTextLen \in 0..3
  /\ unsafeLinksInDoc \in BOOLEAN
  /\ remoteImgRendered \in BOOLEAN
  /\ readerPlainLen \in 1..2
  /\ readerDomTextLen \in 1..2

SafeUrlsAndNoRemoteImages ==
  /\ ~unsafeLinksInDoc
  /\ ~remoteImgRendered

NoOpMountLossyRawAndCodeSafeMention ==
  /\ (~userEdited => dirtyWrites = 0)
  /\ ((docKind # "clean" /\ editorMode = "raw") => noticeShown)
  /\ (mentionOpen => cursorContext = "prose")
  /\ (pendingEchoes > 0 => editorTextLen >= syncedTextLen)

ReaderOffsetParity ==
  readerDomTextLen = readerPlainLen

=============================================================================
