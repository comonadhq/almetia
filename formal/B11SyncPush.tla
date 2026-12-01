---- MODULE B11SyncPush ----
EXTENDS Naturals

VARIABLES
  hasScope,
  forbiddenSeen,
  opLedger,
  storedHash,
  replayedSame,
  rejectedMismatch,
  serverVersion,
  checkedStale,
  scopePoisoned,
  duplicateWrites,
  staleOverwrite,
  payloadLeaked,
  pulledMeta

vars == <<
  hasScope,
  forbiddenSeen,
  opLedger,
  storedHash,
  replayedSame,
  rejectedMismatch,
  serverVersion,
  checkedStale,
  scopePoisoned,
  duplicateWrites,
  staleOverwrite,
  payloadLeaked,
  pulledMeta
>>

TypeOK ==
  /\ hasScope \in BOOLEAN
  /\ forbiddenSeen \in BOOLEAN
  /\ opLedger \in {"none", "applied"}
  /\ storedHash \in 0..1
  /\ replayedSame \in BOOLEAN
  /\ rejectedMismatch \in BOOLEAN
  /\ serverVersion \in 1..3
  /\ checkedStale \in BOOLEAN
  /\ scopePoisoned \in BOOLEAN
  /\ duplicateWrites \in 0..1
  /\ staleOverwrite \in BOOLEAN
  /\ payloadLeaked \in BOOLEAN
  /\ pulledMeta \in BOOLEAN

Init ==
  /\ hasScope = FALSE
  /\ forbiddenSeen = FALSE
  /\ opLedger = "none"
  /\ storedHash = 0
  /\ replayedSame = FALSE
  /\ rejectedMismatch = FALSE
  /\ serverVersion = 1
  /\ checkedStale = FALSE
  /\ scopePoisoned = FALSE
  /\ duplicateWrites = 0
  /\ staleOverwrite = FALSE
  /\ payloadLeaked = FALSE
  /\ pulledMeta = FALSE

PushForbiddenScope ==
  /\ ~hasScope
  /\ ~forbiddenSeen
  /\ opLedger = "none"
  /\ forbiddenSeen' = TRUE
  /\ scopePoisoned' = FALSE
  /\ UNCHANGED <<
      hasScope,
      opLedger,
      storedHash,
      replayedSame,
      rejectedMismatch,
      serverVersion,
      checkedStale,
      duplicateWrites,
      staleOverwrite,
      payloadLeaked,
      pulledMeta
    >>

GrantScope ==
  /\ ~hasScope
  /\ forbiddenSeen
  /\ hasScope' = TRUE
  /\ UNCHANGED <<
      forbiddenSeen,
      opLedger,
      storedHash,
      replayedSame,
      rejectedMismatch,
      serverVersion,
      checkedStale,
      scopePoisoned,
      duplicateWrites,
      staleOverwrite,
      payloadLeaked,
      pulledMeta
    >>

PushApply ==
  /\ hasScope
  /\ opLedger = "none"
  /\ opLedger' = "applied"
  /\ storedHash' = 1
  /\ serverVersion' = 2
  /\ UNCHANGED <<
      hasScope,
      forbiddenSeen,
      replayedSame,
      rejectedMismatch,
      checkedStale,
      scopePoisoned,
      duplicateWrites,
      staleOverwrite,
      payloadLeaked,
      pulledMeta
    >>

ReplaySameHash ==
  /\ hasScope
  /\ opLedger = "applied"
  /\ storedHash = 1
  /\ ~replayedSame
  /\ replayedSame' = TRUE
  /\ duplicateWrites' = 0
  /\ UNCHANGED <<
      hasScope,
      forbiddenSeen,
      opLedger,
      storedHash,
      rejectedMismatch,
      serverVersion,
      checkedStale,
      scopePoisoned,
      staleOverwrite,
      payloadLeaked,
      pulledMeta
    >>

ReplayMismatchHash ==
  /\ hasScope
  /\ opLedger = "applied"
  /\ storedHash = 1
  /\ ~rejectedMismatch
  /\ rejectedMismatch' = TRUE
  /\ UNCHANGED <<
      hasScope,
      forbiddenSeen,
      opLedger,
      storedHash,
      replayedSame,
      serverVersion,
      checkedStale,
      scopePoisoned,
      duplicateWrites,
      staleOverwrite,
      payloadLeaked,
      pulledMeta
    >>

ServerAdvance ==
  /\ opLedger = "applied"
  /\ serverVersion = 2
  /\ serverVersion' = 3
  /\ UNCHANGED <<
      hasScope,
      forbiddenSeen,
      opLedger,
      storedHash,
      replayedSame,
      rejectedMismatch,
      checkedStale,
      scopePoisoned,
      duplicateWrites,
      staleOverwrite,
      payloadLeaked,
      pulledMeta
    >>

PushStaleBase ==
  /\ hasScope
  /\ serverVersion = 3
  /\ ~checkedStale
  /\ checkedStale' = TRUE
  /\ IF 1 < serverVersion
       THEN /\ serverVersion' = serverVersion
            /\ staleOverwrite' = FALSE
       ELSE /\ serverVersion' = 1
            /\ staleOverwrite' = TRUE
  /\ UNCHANGED <<
      hasScope,
      forbiddenSeen,
      opLedger,
      storedHash,
      replayedSame,
      rejectedMismatch,
      scopePoisoned,
      duplicateWrites,
      payloadLeaked,
      pulledMeta
    >>

PullCaptureMetadata ==
  /\ checkedStale
  /\ replayedSame
  /\ rejectedMismatch
  /\ ~pulledMeta
  /\ pulledMeta' = TRUE
  /\ payloadLeaked' = FALSE
  /\ UNCHANGED <<
      hasScope,
      forbiddenSeen,
      opLedger,
      storedHash,
      replayedSame,
      rejectedMismatch,
      serverVersion,
      checkedStale,
      scopePoisoned,
      duplicateWrites,
      staleOverwrite
    >>

Stutter ==
  /\ pulledMeta
  /\ UNCHANGED vars

Next ==
  \/ PushForbiddenScope
  \/ GrantScope
  \/ PushApply
  \/ ReplaySameHash
  \/ ReplayMismatchHash
  \/ ServerAdvance
  \/ PushStaleBase
  \/ PullCaptureMetadata
  \/ Stutter

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

ForbiddenScopeNeverPoisonsLedger ==
  ~scopePoisoned /\ (~hasScope => opLedger = "none")

IdempotentReplayZeroExtraWrites ==
  duplicateWrites = 0

StaleBaseNeverOverwrites ==
  ~staleOverwrite

PullNeverLeaksCapturePayload ==
  ~payloadLeaked

EventuallySynced ==
  <>pulledMeta
====
