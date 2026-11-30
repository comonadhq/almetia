------------------------------ MODULE B03Review ------------------------------
EXTENDS Integers, FiniteSets

CONSTANTS Cards, Events, Ratings, Times, MaxSteps

VARIABLES reps, lastReviewAt, logs, logWrites, monotonicOk, localQueue, stepCount

vars == <<reps, lastReviewAt, logs, logWrites, monotonicOk, localQueue, stepCount>>

EmptyLog == [present |-> FALSE, card |-> "none", rating |-> 0, clampedAt |-> 0]

Clamp(c, t) ==
  LET floor == IF lastReviewAt[c] > 1 THEN lastReviewAt[c] ELSE 1
  IN IF t < floor THEN floor ELSE IF t > 2 THEN 2 ELSE t

Init ==
  /\ reps = [c \in Cards |-> 0]
  /\ lastReviewAt = [c \in Cards |-> 0]
  /\ logs = [e \in Events |-> EmptyLog]
  /\ logWrites = [e \in Events |-> 0]
  /\ monotonicOk = TRUE
  /\ localQueue = Cards
  /\ stepCount = 0

SubmitNew(e, c, r, t) ==
  /\ stepCount < MaxSteps
  /\ ~logs[e].present
  /\ LET clamped == Clamp(c, t)
     IN /\ monotonicOk' = (monotonicOk /\ clamped >= lastReviewAt[c] /\ clamped >= 1 /\ clamped <= 2)
        /\ reps' = [reps EXCEPT ![c] = @ + 1]
        /\ lastReviewAt' = [lastReviewAt EXCEPT ![c] = clamped]
        /\ logs' = [logs EXCEPT ![e] = [present |-> TRUE, card |-> c, rating |-> r, clampedAt |-> clamped]]
        /\ logWrites' = [logWrites EXCEPT ![e] = @ + 1]
        /\ stepCount' = stepCount + 1
        /\ UNCHANGED localQueue

ReplaySame(e, c, r) ==
  /\ stepCount < MaxSteps
  /\ logs[e].present
  /\ logs[e].card = c
  /\ logs[e].rating = r
  /\ stepCount' = stepCount + 1
  /\ UNCHANGED <<reps, lastReviewAt, logs, logWrites, monotonicOk, localQueue>>

RejectConflict(e, c, r) ==
  /\ stepCount < MaxSteps
  /\ logs[e].present
  /\ (logs[e].card # c \/ logs[e].rating # r)
  /\ stepCount' = stepCount + 1
  /\ UNCHANGED <<reps, lastReviewAt, logs, logWrites, monotonicOk, localQueue>>

RecordLocalReview(c) ==
  /\ stepCount < MaxSteps
  /\ c \in localQueue
  /\ localQueue' = localQueue \ {c}
  /\ stepCount' = stepCount + 1
  /\ UNCHANGED <<reps, lastReviewAt, logs, logWrites, monotonicOk>>

Finish ==
  /\ stepCount = MaxSteps
  /\ UNCHANGED vars

Next ==
  \/ \E e \in Events, c \in Cards, r \in Ratings, t \in Times : SubmitNew(e, c, r, t)
  \/ \E e \in Events, c \in Cards, r \in Ratings : ReplaySame(e, c, r)
  \/ \E e \in Events, c \in Cards, r \in Ratings : RejectConflict(e, c, r)
  \/ \E c \in Cards : RecordLocalReview(c)
  \/ Finish

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK ==
  /\ reps \in [Cards -> 0..MaxSteps]
  /\ lastReviewAt \in [Cards -> 0..2]
  /\ logWrites \in [Events -> 0..MaxSteps]
  /\ monotonicOk \in BOOLEAN
  /\ localQueue \subseteq Cards
  /\ stepCount \in 0..MaxSteps

ReplayIdempotent ==
  /\ \A e \in Events : logWrites[e] <= 1
  /\ \A c \in Cards : reps[c] = Cardinality({e \in Events : logs[e].present /\ logs[e].card = c})

MonotonicReviewTime == monotonicOk

Ends == <>(stepCount = MaxSteps)
=============================================================================
