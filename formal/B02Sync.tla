---- MODULE B02Sync ----
EXTENDS Naturals

CONSTANTS Tx

VARIABLES txState, cursor, delivered, deliverCount, outboxStatus, outboxReply, activeSpace

vars == <<txState, cursor, delivered, deliverCount, outboxStatus, outboxReply, activeSpace>>

Replies == {"none", "ok", "400", "401", "408", "429", "503"}
HttpReplies == {"ok", "400", "401", "408", "429", "503"}
Statuses == {"queued", "failed", "flushed"}
Spaces == {"spaceA", "spaceB"}

Xmin ==
  IF txState[1] = "open" THEN 1
  ELSE IF txState[2] = "open" THEN 2
  ELSE 3

Init ==
  /\ txState = [t \in Tx |-> "open"]
  /\ cursor = 0
  /\ delivered = {}
  /\ deliverCount = [t \in Tx |-> 0]
  /\ outboxStatus = "queued"
  /\ outboxReply = "none"
  /\ activeSpace = "spaceA"

CommitTx(t) ==
  /\ txState[t] = "open"
  /\ txState' = [txState EXCEPT ![t] = "committed"]
  /\ UNCHANGED <<cursor, delivered, deliverCount, outboxStatus, outboxReply, activeSpace>>

PullPage ==
  /\ activeSpace = "spaceA"
  /\ \E t \in Tx :
       LET visible == {u \in Tx : txState[u] = "committed" /\ u > cursor /\ u < Xmin} IN
       /\ t \in visible
       /\ \A u \in visible : t <= u
       /\ cursor' = t
       /\ delivered' = delivered \union {t}
       /\ deliverCount' = [deliverCount EXCEPT ![t] = @ + 1]
  /\ UNCHANGED <<txState, outboxStatus, outboxReply, activeSpace>>

ApplyOutboxReply(r) ==
  /\ activeSpace = "spaceA"
  /\ outboxStatus = "queued"
  /\ outboxReply' = r
  /\ outboxStatus' =
       IF r = "ok" THEN "flushed"
       ELSE IF r = "400" THEN "failed"
       ELSE "queued"
  /\ UNCHANGED <<txState, cursor, delivered, deliverCount, activeSpace>>

RetryFailed ==
  /\ activeSpace = "spaceA"
  /\ outboxStatus = "failed"
  /\ outboxStatus' = "queued"
  /\ outboxReply' = "none"
  /\ UNCHANGED <<txState, cursor, delivered, deliverCount, activeSpace>>

WipeOnSwitch ==
  /\ activeSpace = "spaceA"
  /\ delivered = Tx
  /\ activeSpace' = "spaceB"
  /\ cursor' = 0
  /\ delivered' = {}
  /\ outboxStatus' = "flushed"
  /\ outboxReply' = "none"
  /\ UNCHANGED <<txState, deliverCount>>

Done ==
  /\ activeSpace = "spaceB"
  /\ UNCHANGED vars

Next ==
  \/ \E t \in Tx : CommitTx(t)
  \/ PullPage
  \/ \E r \in HttpReplies : ApplyOutboxReply(r)
  \/ RetryFailed
  \/ WipeOnSwitch
  \/ Done

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(CommitTx(1))
  /\ WF_vars(CommitTx(2))
  /\ WF_vars(PullPage)

TypeOK ==
  /\ txState \in [Tx -> {"open", "committed"}]
  /\ cursor \in 0..2
  /\ delivered \subseteq Tx
  /\ deliverCount \in [Tx -> 0..2]
  /\ outboxStatus \in Statuses
  /\ outboxReply \in Replies
  /\ activeSpace \in Spaces

NoSkippedCommit ==
  \A t \in Tx : (txState[t] = "committed" /\ t <= cursor) => t \in delivered

DeliverOnce ==
  \A t \in Tx : deliverCount[t] <= 1

OutboxClassificationValid ==
  /\ (outboxReply = "400" => outboxStatus = "failed")
  /\ (outboxReply \in {"401", "408", "429", "503"} => outboxStatus = "queued")
  /\ (outboxReply = "ok" => outboxStatus = "flushed")

WipeLeavesEmpty ==
  activeSpace = "spaceB" => (delivered = {} /\ cursor = 0)

EventuallyDelivered ==
  <>(delivered = Tx)
====
