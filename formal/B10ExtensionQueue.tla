---- MODULE B10ExtensionQueue ----
EXTENDS Naturals

Entries == {1, 2}
AuthStates == {"disconnected", "valid", "expired", "lapsed"}
EntryStatuses == {
  "empty",
  "pending",
  "polling",
  "paused_auth",
  "paused_lapsed",
  "completed",
  "discarded"
}

VARIABLES
  authState,
  hasToken,
  status,
  idempKey,
  hasBlob,
  hasChainedHighlight,
  captureEventId,
  resultDocId,
  highlightAttached,
  submittedKeys

vars == <<
  authState,
  hasToken,
  status,
  idempKey,
  hasBlob,
  hasChainedHighlight,
  captureEventId,
  resultDocId,
  highlightAttached,
  submittedKeys
>>

Init ==
  /\ authState = "disconnected"
  /\ hasToken = FALSE
  /\ status = [e \in Entries |-> "empty"]
  /\ idempKey = [e \in Entries |-> 0]
  /\ hasBlob = [e \in Entries |-> FALSE]
  /\ hasChainedHighlight = [e \in Entries |-> FALSE]
  /\ captureEventId = [e \in Entries |-> 0]
  /\ resultDocId = [e \in Entries |-> 0]
  /\ highlightAttached = [e \in Entries |-> FALSE]
  /\ submittedKeys = {}

Authenticate ==
  /\ authState = "disconnected"
  /\ authState' = "valid"
  /\ hasToken' = TRUE
  /\ UNCHANGED <<
       status,
       idempKey,
       hasBlob,
       hasChainedHighlight,
       captureEventId,
       resultDocId,
       highlightAttached,
       submittedKeys
     >>

Enqueue(e, withHighlight) ==
  /\ hasToken
  /\ status[e] = "empty"
  /\ status' = [status EXCEPT ![e] = "pending"]
  /\ idempKey' = [idempKey EXCEPT ![e] = e]
  /\ hasBlob' = [hasBlob EXCEPT ![e] = TRUE]
  /\ hasChainedHighlight' = [hasChainedHighlight EXCEPT ![e] = withHighlight]
  /\ UNCHANGED <<
       authState,
       hasToken,
       captureEventId,
       resultDocId,
       highlightAttached,
       submittedKeys
     >>

FlushAcceptPage(e) ==
  /\ authState = "valid"
  /\ hasToken
  /\ status[e] = "pending"
  /\ submittedKeys' = submittedKeys \cup {idempKey[e]}
  /\ captureEventId' = [captureEventId EXCEPT ![e] = e]
  /\ hasBlob' = [hasBlob EXCEPT ![e] = FALSE]
  /\ status' = [
       status EXCEPT ![e] =
         IF hasChainedHighlight[e] THEN "polling" ELSE "completed"
     ]
  /\ UNCHANGED <<
       authState,
       hasToken,
       idempKey,
       hasChainedHighlight,
       resultDocId,
       highlightAttached
     >>

PollCaptureReady(e) ==
  /\ authState = "valid"
  /\ hasToken
  /\ status[e] = "polling"
  /\ captureEventId[e] /= 0
  /\ resultDocId[e] = 0
  /\ resultDocId' = [resultDocId EXCEPT ![e] = e]
  /\ UNCHANGED <<
       authState,
       hasToken,
       status,
       idempKey,
       hasBlob,
       hasChainedHighlight,
       captureEventId,
       highlightAttached,
       submittedKeys
     >>

AttachChainedHighlight(e) ==
  /\ authState = "valid"
  /\ hasToken
  /\ status[e] = "polling"
  /\ resultDocId[e] /= 0
  /\ ~highlightAttached[e]
  /\ highlightAttached' = [highlightAttached EXCEPT ![e] = TRUE]
  /\ status' = [status EXCEPT ![e] = "completed"]
  /\ UNCHANGED <<
       authState,
       hasToken,
       idempKey,
       hasBlob,
       hasChainedHighlight,
       captureEventId,
       resultDocId,
       submittedKeys
     >>

FlushAuthExpired(e) ==
  /\ hasToken
  /\ authState = "valid"
  /\ status[e] \in {"pending", "polling"}
  /\ authState' = "expired"
  /\ status' = [
       k \in Entries |->
         IF status[k] \in {"pending", "polling"}
         THEN "paused_auth"
         ELSE status[k]
     ]
  /\ hasBlob' = hasBlob
  /\ UNCHANGED <<
       hasToken,
       idempKey,
       hasChainedHighlight,
       captureEventId,
       resultDocId,
       highlightAttached,
       submittedKeys
     >>

Reconnect ==
  /\ authState = "expired"
  /\ authState' = "valid"
  /\ hasToken' = TRUE
  /\ status' = [
       k \in Entries |->
         IF status[k] = "paused_auth"
         THEN (IF captureEventId[k] = 0 THEN "pending" ELSE "polling")
         ELSE status[k]
     ]
  /\ UNCHANGED <<
       idempKey,
       hasBlob,
       hasChainedHighlight,
       captureEventId,
       resultDocId,
       highlightAttached,
       submittedKeys
     >>

FlushSpaceLapsed(e) ==
  /\ hasToken
  /\ authState = "valid"
  /\ status[e] \in {"pending", "polling"}
  /\ authState' = "lapsed"
  /\ status' = [
       k \in Entries |->
         IF status[k] \in {"pending", "polling"}
         THEN "paused_lapsed"
         ELSE status[k]
     ]
  /\ UNCHANGED <<
       hasToken,
       idempKey,
       hasBlob,
       hasChainedHighlight,
       captureEventId,
       resultDocId,
       highlightAttached,
       submittedKeys
     >>

RenewBilling ==
  /\ authState = "lapsed"
  /\ hasToken
  /\ authState' = "valid"
  /\ status' = [
       k \in Entries |->
         IF status[k] = "paused_lapsed"
         THEN (IF captureEventId[k] = 0 THEN "pending" ELSE "polling")
         ELSE status[k]
     ]
  /\ UNCHANGED <<
       hasToken,
       idempKey,
       hasBlob,
       hasChainedHighlight,
       captureEventId,
       resultDocId,
       highlightAttached,
       submittedKeys
     >>

DiscardEntry(e) ==
  /\ status[e] \in {"pending", "polling", "paused_auth", "paused_lapsed"}
  /\ status' = [status EXCEPT ![e] = "discarded"]
  /\ hasBlob' = [hasBlob EXCEPT ![e] = FALSE]
  /\ UNCHANGED <<
       authState,
       hasToken,
       idempKey,
       hasChainedHighlight,
       captureEventId,
       resultDocId,
       highlightAttached,
       submittedKeys
     >>

Done ==
  /\ \A e \in Entries : status[e] \in {"completed", "discarded"}
  /\ UNCHANGED vars

Next ==
  \/ Authenticate
  \/ Reconnect
  \/ RenewBilling
  \/ Done
  \/ \E e \in Entries : \E h \in BOOLEAN : Enqueue(e, h)
  \/ \E e \in Entries :
       \/ FlushAcceptPage(e)
       \/ PollCaptureReady(e)
       \/ AttachChainedHighlight(e)
       \/ FlushAuthExpired(e)
       \/ FlushSpaceLapsed(e)
       \/ DiscardEntry(e)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ authState \in AuthStates
  /\ hasToken \in BOOLEAN
  /\ status \in [Entries -> EntryStatuses]
  /\ idempKey \in [Entries -> {0, 1, 2}]
  /\ hasBlob \in [Entries -> BOOLEAN]
  /\ hasChainedHighlight \in [Entries -> BOOLEAN]
  /\ captureEventId \in [Entries -> {0, 1, 2}]
  /\ resultDocId \in [Entries -> {0, 1, 2}]
  /\ highlightAttached \in [Entries -> BOOLEAN]
  /\ submittedKeys \subseteq Entries

AuthPausedPreservesBlob ==
  \A e \in Entries :
    (status[e] \in {"paused_auth", "paused_lapsed"} /\ captureEventId[e] = 0)
      => hasBlob[e]

LapsedPreservesToken ==
  authState = "lapsed" => hasToken

StableIdempotencyKey ==
  \A e \in Entries :
    status[e] /= "empty" => idempKey[e] = e

ChainedHighlightRequiresDocument ==
  \A e \in Entries :
    /\ (highlightAttached[e] => resultDocId[e] /= 0)
    /\ ((status[e] = "completed" /\ hasChainedHighlight[e]) => highlightAttached[e])

CompletedCleansBlob ==
  \A e \in Entries :
    status[e] \in {"completed", "discarded"} => ~hasBlob[e]

====
