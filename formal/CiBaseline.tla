---- MODULE CiBaseline ----
EXTENDS Naturals

Phases == {"uncollected", "collected", "summarized", "sanitized", "verified"}

VARIABLES
  phase,
  excludedCancelled,
  secretFree

vars == <<phase, excludedCancelled, secretFree>>

Init ==
  /\ phase = "uncollected"
  /\ excludedCancelled = FALSE
  /\ secretFree = FALSE

CollectRuns ==
  /\ phase = "uncollected"
  /\ phase' = "collected"
  /\ UNCHANGED <<excludedCancelled, secretFree>>

SummarizeWithoutCancelled ==
  /\ phase = "collected"
  /\ phase' = "summarized"
  /\ excludedCancelled' = TRUE
  /\ UNCHANGED secretFree

SanitizeOutput ==
  /\ phase = "summarized"
  /\ excludedCancelled = TRUE
  /\ phase' = "sanitized"
  /\ secretFree' = TRUE
  /\ UNCHANGED excludedCancelled

VerifyBaseline ==
  /\ phase \in {"summarized", "sanitized"}
  /\ excludedCancelled = TRUE
  /\ secretFree = TRUE
  /\ phase' = "verified"
  /\ UNCHANGED <<excludedCancelled, secretFree>>

Done ==
  /\ phase = "verified"
  /\ UNCHANGED vars

Next ==
  \/ CollectRuns
  \/ SummarizeWithoutCancelled
  \/ SanitizeOutput
  \/ VerifyBaseline
  \/ Done

ProgressAction ==
  \/ CollectRuns
  \/ SummarizeWithoutCancelled
  \/ SanitizeOutput
  \/ VerifyBaseline

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ phase \in Phases
  /\ excludedCancelled \in BOOLEAN
  /\ secretFree \in BOOLEAN

VerifiedExcludesCancelledAndSecrets ==
  (phase = "verified") => (excludedCancelled /\ secretFree)

EventuallyVerified ==
  <>[] (phase = "verified")

====
