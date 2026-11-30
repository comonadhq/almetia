---- MODULE B08Captures ----
EXTENDS Naturals

VARIABLES state, clientStateWrites, activeClaim, workerClaim, retryCount, payloadPresent, purged, staleOverwrite

vars == <<state, clientStateWrites, activeClaim, workerClaim, retryCount, payloadPresent, purged, staleOverwrite>>

MaxRetries == 2

TypeOK ==
  /\ state \in {"none", "received", "processing", "completed", "failed", "discarded"}
  /\ clientStateWrites \in 0..1
  /\ activeClaim \in 0..3
  /\ workerClaim \in 0..3
  /\ retryCount \in 0..MaxRetries
  /\ payloadPresent \in BOOLEAN
  /\ purged \in BOOLEAN
  /\ staleOverwrite \in BOOLEAN

Init ==
  /\ state = "none"
  /\ clientStateWrites = 0
  /\ activeClaim = 0
  /\ workerClaim = 0
  /\ retryCount = 0
  /\ payloadPresent = FALSE
  /\ purged = FALSE
  /\ staleOverwrite = FALSE

RecordCapture ==
  /\ state = "none"
  /\ state' = "received"
  /\ payloadPresent' = TRUE
  /\ UNCHANGED <<clientStateWrites, activeClaim, workerClaim, retryCount, purged, staleOverwrite>>

BeginProcessing ==
  /\ state = "received"
  /\ state' = "processing"
  /\ activeClaim' = 1
  /\ workerClaim' = 1
  /\ UNCHANGED <<clientStateWrites, retryCount, payloadPresent, purged, staleOverwrite>>

FailCapture ==
  /\ state = "processing"
  /\ workerClaim = activeClaim
  /\ state' = "failed"
  /\ activeClaim' = 0
  /\ UNCHANGED <<clientStateWrites, workerClaim, retryCount, payloadPresent, purged, staleOverwrite>>

RetryCapture ==
  /\ state = "failed"
  /\ retryCount < MaxRetries
  /\ state' = "processing"
  /\ retryCount' = retryCount + 1
  /\ activeClaim' = retryCount + 2
  /\ workerClaim' = retryCount + 2
  /\ UNCHANGED <<clientStateWrites, payloadPresent, purged, staleOverwrite>>

DiscardCapture ==
  /\ state \in {"received", "processing", "failed"}
  /\ state' = "discarded"
  /\ activeClaim' = 0
  /\ UNCHANGED <<clientStateWrites, workerClaim, retryCount, payloadPresent, purged, staleOverwrite>>

WorkerComplete ==
  /\ workerClaim > 0
  /\ state \in {"processing", "discarded"}
  /\ workerClaim = activeClaim
  /\ state' = "completed"
  /\ activeClaim' = 0
  /\ staleOverwrite' = (state = "discarded")
  /\ UNCHANGED <<clientStateWrites, workerClaim, retryCount, payloadPresent, purged>>

PurgeCompletedPayload ==
  /\ state = "completed"
  /\ payloadPresent
  /\ payloadPresent' = FALSE
  /\ purged' = TRUE
  /\ UNCHANGED <<state, clientStateWrites, activeClaim, workerClaim, retryCount, staleOverwrite>>

Stutter ==
  /\ (state = "completed" /\ purged) \/ state = "discarded"
  /\ UNCHANGED vars

Next ==
  \/ RecordCapture
  \/ BeginProcessing
  \/ FailCapture
  \/ RetryCapture
  \/ DiscardCapture
  \/ WorkerComplete
  \/ PurgeCompletedPayload
  \/ Stutter

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

ClientNeverMutatesState ==
  clientStateWrites = 0

PurgeOnlyCompleted ==
  purged => (state = "completed" /\ ~payloadPresent)

FencedWorkerNeverOverwrites ==
  ~staleOverwrite

RetryWithinBound ==
  retryCount <= MaxRetries

EventuallyTerminal ==
  <>((state = "completed" /\ purged) \/ state = "discarded")
====
