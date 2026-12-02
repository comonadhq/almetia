---- MODULE CiAffectedTests ----
EXTENDS Naturals

VARIABLES eventKind, sourceChanged, selectedCount, mode, verdict

vars == <<eventKind, sourceChanged, selectedCount, mode, verdict>>

TypeOK ==
  /\ eventKind \in {"pull_request", "merge_group", "main"}
  /\ sourceChanged \in BOOLEAN
  /\ selectedCount \in 0..2
  /\ mode \in {"pending", "full", "affected"}
  /\ verdict \in {"pending", "pass", "fail"}

Init ==
  /\ eventKind \in {"pull_request", "merge_group", "main"}
  /\ sourceChanged \in BOOLEAN
  /\ selectedCount = 0
  /\ mode = "pending"
  /\ verdict = "pending"

SelectFull ==
  /\ mode = "pending"
  /\ eventKind \in {"merge_group", "main"}
  /\ mode' = "full"
  /\ selectedCount' = 2
  /\ verdict' = "pass"
  /\ UNCHANGED <<eventKind, sourceChanged>>

SelectAffectedWithTests ==
  /\ mode = "pending"
  /\ eventKind = "pull_request"
  /\ mode' = "affected"
  /\ selectedCount' = 1
  /\ verdict' = "pass"
  /\ UNCHANGED <<eventKind, sourceChanged>>

SelectAffectedZeroDocs ==
  /\ mode = "pending"
  /\ eventKind = "pull_request"
  /\ sourceChanged = FALSE
  /\ mode' = "affected"
  /\ selectedCount' = 0
  /\ verdict' = "pass"
  /\ UNCHANGED <<eventKind, sourceChanged>>

RejectUnmatchedSource ==
  /\ mode = "pending"
  /\ eventKind = "pull_request"
  /\ sourceChanged = TRUE
  /\ mode' = "affected"
  /\ selectedCount' = 0
  /\ verdict' = "fail"
  /\ UNCHANGED <<eventKind, sourceChanged>>

Done ==
  /\ mode # "pending"
  /\ UNCHANGED vars

ProgressAction ==
  \/ SelectFull
  \/ SelectAffectedWithTests
  \/ SelectAffectedZeroDocs
  \/ RejectUnmatchedSource

Next ==
  \/ ProgressAction
  \/ Done

Spec == Init /\ [][Next]_vars /\ WF_vars(ProgressAction)

FailSafeSelection ==
  /\ (verdict = "pass" /\ eventKind \in {"merge_group", "main"}) => (mode = "full")
  /\ (verdict = "pass" /\ sourceChanged = TRUE) => (selectedCount > 0)

EventuallyDecided == <>(verdict # "pending")

====
