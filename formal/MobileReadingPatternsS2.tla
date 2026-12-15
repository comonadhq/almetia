---- MODULE MobileReadingPatternsS2 ----
EXTENDS Naturals, FiniteSets

Documents == {"doc_a", "doc_b"}
ProgressValues == {0, 1, 2, 3}
Nonces == {"nonce_1", "nonce_2"}
GestureActions == {"none", "retry_media", "highlight_tap", "background_tap"}
AnchorStates == {"exact", "reanchored", "unanchored"}

VARIABLES
  activeDoc,
  savedProgress,
  currentProgress,
  pendingDoc,
  pendingTarget,
  inFlightDoc,
  inFlightTarget,
  reflowActive,
  reflowAnchor,
  progressWritesDuringReflow,
  prefsStored,
  signedIn,
  webViewNonce,
  webViewDoc,
  lastGestureActions,
  snapshotImmutable,
  lastOpenedSchemeValid,
  reanchorAmbiguous,
  reanchorStatus

vars == <<
  activeDoc,
  savedProgress,
  currentProgress,
  pendingDoc,
  pendingTarget,
  inFlightDoc,
  inFlightTarget,
  reflowActive,
  reflowAnchor,
  progressWritesDuringReflow,
  prefsStored,
  signedIn,
  webViewNonce,
  webViewDoc,
  lastGestureActions,
  snapshotImmutable,
  lastOpenedSchemeValid,
  reanchorAmbiguous,
  reanchorStatus
>>

TypeOK ==
  /\ activeDoc \in Documents
  /\ savedProgress \in [Documents -> ProgressValues]
  /\ currentProgress \in ProgressValues
  /\ pendingDoc \in Documents \cup {"none"}
  /\ pendingTarget \in ProgressValues \cup {99}
  /\ inFlightDoc \in Documents \cup {"none"}
  /\ inFlightTarget \in ProgressValues \cup {99}
  /\ reflowActive \in BOOLEAN
  /\ reflowAnchor \in ProgressValues
  /\ progressWritesDuringReflow \in {0, 1}
  /\ prefsStored \in BOOLEAN
  /\ signedIn \in BOOLEAN
  /\ webViewNonce \in Nonces
  /\ webViewDoc \in Documents
  /\ lastGestureActions \in SUBSET GestureActions
  /\ snapshotImmutable \in BOOLEAN
  /\ lastOpenedSchemeValid \in BOOLEAN
  /\ reanchorAmbiguous \in BOOLEAN
  /\ reanchorStatus \in AnchorStates

Init ==
  /\ activeDoc = "doc_a"
  /\ savedProgress = [d \in Documents |-> IF d = "doc_a" THEN 2 ELSE 1]
  /\ currentProgress = 2
  /\ pendingDoc = "none"
  /\ pendingTarget = 99
  /\ inFlightDoc = "none"
  /\ inFlightTarget = 99
  /\ reflowActive = FALSE
  /\ reflowAnchor = 2
  /\ progressWritesDuringReflow = 0
  /\ prefsStored = TRUE
  /\ signedIn = TRUE
  /\ webViewNonce = "nonce_1"
  /\ webViewDoc = "doc_a"
  /\ lastGestureActions = {}
  /\ snapshotImmutable = TRUE
  /\ lastOpenedSchemeValid = TRUE
  /\ reanchorAmbiguous = FALSE
  /\ reanchorStatus = "exact"

PassiveScroll(p) ==
  /\ signedIn
  /\ ~reflowActive
  /\ p \in ProgressValues
  /\ currentProgress' = p
  /\ IF p > savedProgress[activeDoc] THEN
       /\ pendingDoc' = activeDoc
       /\ pendingTarget' = p
     ELSE
       UNCHANGED <<pendingDoc, pendingTarget>>
  /\ UNCHANGED <<
       activeDoc, savedProgress, inFlightDoc, inFlightTarget, reflowActive,
       reflowAnchor, progressWritesDuringReflow, prefsStored, signedIn,
       webViewNonce, webViewDoc, lastGestureActions, snapshotImmutable,
       lastOpenedSchemeValid, reanchorAmbiguous, reanchorStatus
     >>

ProgrammaticJump(p) ==
  /\ signedIn
  /\ p \in ProgressValues
  /\ currentProgress' = p
  /\ UNCHANGED <<
       activeDoc, savedProgress, pendingDoc, pendingTarget, inFlightDoc,
       inFlightTarget, reflowActive, reflowAnchor, progressWritesDuringReflow,
       prefsStored, signedIn, webViewNonce, webViewDoc, lastGestureActions,
       snapshotImmutable, lastOpenedSchemeValid, reanchorAmbiguous,
       reanchorStatus
     >>

ExplicitSetHere ==
  /\ signedIn
  /\ ~reflowActive
  /\ inFlightDoc = "none"
  /\ inFlightDoc' = activeDoc
  /\ inFlightTarget' = currentProgress
  /\ pendingDoc' = "none"
  /\ pendingTarget' = 99
  /\ UNCHANGED <<
       activeDoc, savedProgress, currentProgress, reflowActive, reflowAnchor,
       progressWritesDuringReflow, prefsStored, signedIn, webViewNonce,
       webViewDoc, lastGestureActions, snapshotImmutable,
       lastOpenedSchemeValid, reanchorAmbiguous, reanchorStatus
     >>

FlushPendingToSourceDoc ==
  /\ pendingDoc /= "none"
  /\ pendingTarget \in ProgressValues
  /\ inFlightDoc = "none"
  /\ inFlightDoc' = pendingDoc
  /\ inFlightTarget' = pendingTarget
  /\ pendingDoc' = "none"
  /\ pendingTarget' = 99
  /\ UNCHANGED <<
       activeDoc, savedProgress, currentProgress, reflowActive, reflowAnchor,
       progressWritesDuringReflow, prefsStored, signedIn, webViewNonce,
       webViewDoc, lastGestureActions, snapshotImmutable,
       lastOpenedSchemeValid, reanchorAmbiguous, reanchorStatus
     >>

CommitInFlightSuccess ==
  /\ inFlightDoc /= "none"
  /\ inFlightTarget \in ProgressValues
  /\ savedProgress' = [savedProgress EXCEPT ![inFlightDoc] = inFlightTarget]
  /\ inFlightDoc' = "none"
  /\ inFlightTarget' = 99
  /\ UNCHANGED <<
       activeDoc, currentProgress, pendingDoc, pendingTarget, reflowActive,
       reflowAnchor, progressWritesDuringReflow, prefsStored, signedIn,
       webViewNonce, webViewDoc, lastGestureActions, snapshotImmutable,
       lastOpenedSchemeValid, reanchorAmbiguous, reanchorStatus
     >>

CommitInFlightFail ==
  /\ inFlightDoc /= "none"
  /\ inFlightDoc' = "none"
  /\ inFlightTarget' = 99
  /\ UNCHANGED <<
       activeDoc, savedProgress, currentProgress, pendingDoc, pendingTarget,
       reflowActive, reflowAnchor, progressWritesDuringReflow, prefsStored,
       signedIn, webViewNonce, webViewDoc, lastGestureActions,
       snapshotImmutable, lastOpenedSchemeValid, reanchorAmbiguous,
       reanchorStatus
     >>

SwitchDocument(nextDoc, nextNonce) ==
  /\ signedIn
  /\ nextDoc \in Documents
  /\ nextDoc /= activeDoc
  /\ nextNonce \in Nonces
  /\ nextNonce /= webViewNonce
  /\ IF pendingDoc /= "none" /\ inFlightDoc = "none" THEN
       /\ inFlightDoc' = pendingDoc
       /\ inFlightTarget' = pendingTarget
     ELSE
       UNCHANGED <<inFlightDoc, inFlightTarget>>
  /\ pendingDoc' = "none"
  /\ pendingTarget' = 99
  /\ activeDoc' = nextDoc
  /\ currentProgress' = savedProgress[nextDoc]
  /\ webViewDoc' = nextDoc
  /\ webViewNonce' = nextNonce
  /\ reflowActive' = FALSE
  /\ reflowAnchor' = savedProgress[nextDoc]
  /\ UNCHANGED <<
       savedProgress, progressWritesDuringReflow, prefsStored, signedIn,
       lastGestureActions, snapshotImmutable, lastOpenedSchemeValid,
       reanchorAmbiguous, reanchorStatus
     >>

BeginReflow ==
  /\ signedIn
  /\ ~reflowActive
  /\ reflowActive' = TRUE
  /\ reflowAnchor' = currentProgress
  /\ UNCHANGED <<
       activeDoc, savedProgress, currentProgress, pendingDoc, pendingTarget,
       inFlightDoc, inFlightTarget, progressWritesDuringReflow, prefsStored,
       signedIn, webViewNonce, webViewDoc, lastGestureActions,
       snapshotImmutable, lastOpenedSchemeValid, reanchorAmbiguous,
       reanchorStatus
     >>

ScrollDuringReflowIgnored ==
  /\ reflowActive
  /\ progressWritesDuringReflow' = progressWritesDuringReflow
  /\ UNCHANGED <<
       activeDoc, savedProgress, currentProgress, pendingDoc, pendingTarget,
       inFlightDoc, inFlightTarget, reflowActive, reflowAnchor, prefsStored,
       signedIn, webViewNonce, webViewDoc, lastGestureActions,
       snapshotImmutable, lastOpenedSchemeValid, reanchorAmbiguous,
       reanchorStatus
     >>

FinishReflow ==
  /\ reflowActive
  /\ reflowActive' = FALSE
  /\ currentProgress' = reflowAnchor
  /\ UNCHANGED <<
       activeDoc, savedProgress, pendingDoc, pendingTarget, inFlightDoc,
       inFlightTarget, reflowAnchor, progressWritesDuringReflow, prefsStored,
       signedIn, webViewNonce, webViewDoc, lastGestureActions,
       snapshotImmutable, lastOpenedSchemeValid, reanchorAmbiguous,
       reanchorStatus
     >>

UpdatePreferences ==
  /\ signedIn
  /\ prefsStored' = TRUE
  /\ UNCHANGED <<
       activeDoc, savedProgress, currentProgress, pendingDoc, pendingTarget,
       inFlightDoc, inFlightTarget, reflowActive, reflowAnchor,
       progressWritesDuringReflow, signedIn, webViewNonce, webViewDoc,
       lastGestureActions, snapshotImmutable, lastOpenedSchemeValid,
       reanchorAmbiguous, reanchorStatus
     >>

WipeLocalSpace ==
  /\ signedIn' = FALSE
  /\ prefsStored' = FALSE
  /\ pendingDoc' = "none"
  /\ pendingTarget' = 99
  /\ inFlightDoc' = "none"
  /\ inFlightTarget' = 99
  /\ reflowActive' = FALSE
  /\ UNCHANGED <<
       activeDoc, savedProgress, currentProgress, reflowAnchor,
       progressWritesDuringReflow, webViewNonce, webViewDoc,
       lastGestureActions, snapshotImmutable, lastOpenedSchemeValid,
       reanchorAmbiguous, reanchorStatus
     >>

HandleGesture(hasSel, isScroll, hasRetry, hasHl) ==
  /\ signedIn
  /\ hasSel \in BOOLEAN
  /\ isScroll \in BOOLEAN
  /\ hasRetry \in BOOLEAN
  /\ hasHl \in BOOLEAN
  /\ lastGestureActions' =
       IF hasSel \/ isScroll THEN {}
       ELSE IF hasRetry THEN {"retry_media"}
       ELSE IF hasHl THEN {"highlight_tap"}
       ELSE {"background_tap"}
  /\ UNCHANGED <<
       activeDoc, savedProgress, currentProgress, pendingDoc, pendingTarget,
       inFlightDoc, inFlightTarget, reflowActive, reflowAnchor,
       progressWritesDuringReflow, prefsStored, signedIn, webViewNonce,
       webViewDoc, snapshotImmutable, lastOpenedSchemeValid,
       reanchorAmbiguous, reanchorStatus
     >>

OpenSourceUrl(validHttp) ==
  /\ signedIn
  /\ validHttp \in BOOLEAN
  /\ IF validHttp THEN
       /\ lastOpenedSchemeValid' = TRUE
       /\ snapshotImmutable' = TRUE
     ELSE
       UNCHANGED <<lastOpenedSchemeValid, snapshotImmutable>>
  /\ UNCHANGED <<
       activeDoc, savedProgress, currentProgress, pendingDoc, pendingTarget,
       inFlightDoc, inFlightTarget, reflowActive, reflowAnchor,
       progressWritesDuringReflow, prefsStored, signedIn, webViewNonce,
       webViewDoc, lastGestureActions, reanchorAmbiguous, reanchorStatus
     >>

ReanchorCrossSnapshot(ambiguous) ==
  /\ signedIn
  /\ ambiguous \in BOOLEAN
  /\ reanchorAmbiguous' = ambiguous
  /\ reanchorStatus' = IF ambiguous THEN "unanchored" ELSE "reanchored"
  /\ UNCHANGED <<
       activeDoc, savedProgress, currentProgress, pendingDoc, pendingTarget,
       inFlightDoc, inFlightTarget, reflowActive, reflowAnchor,
       progressWritesDuringReflow, prefsStored, signedIn, webViewNonce,
       webViewDoc, lastGestureActions, snapshotImmutable, lastOpenedSchemeValid
     >>

Next ==
  \/ \E p \in ProgressValues : PassiveScroll(p)
  \/ \E p \in ProgressValues : ProgrammaticJump(p)
  \/ ExplicitSetHere
  \/ FlushPendingToSourceDoc
  \/ CommitInFlightSuccess
  \/ CommitInFlightFail
  \/ \E d \in Documents, n \in Nonces : SwitchDocument(d, n)
  \/ BeginReflow
  \/ ScrollDuringReflowIgnored
  \/ FinishReflow
  \/ UpdatePreferences
  \/ WipeLocalSpace
  \/ \E a, b, c, d \in BOOLEAN : HandleGesture(a, b, c, d)
  \/ \E v \in BOOLEAN : OpenSourceUrl(v)
  \/ \E m \in BOOLEAN : ReanchorCrossSnapshot(m)

Spec == Init /\ [][Next]_vars

DocBoundProgressSafety ==
  /\ (pendingDoc /= "none") => (pendingDoc = activeDoc)
  /\ (inFlightDoc /= "none") => (inFlightTarget \in ProgressValues)

ReflowZeroWrites ==
  progressWritesDuringReflow = 0

PrefsWipeAtomicity ==
  (~signedIn) => (~prefsStored /\ pendingDoc = "none" /\ inFlightDoc = "none")

SandboxedWebViewSafety ==
  /\ webViewDoc = activeDoc
  /\ Cardinality(lastGestureActions) <= 1

ArchivedSnapshotImmutability ==
  /\ snapshotImmutable
  /\ lastOpenedSchemeValid
  /\ reanchorAmbiguous => (reanchorStatus = "unanchored")

====
