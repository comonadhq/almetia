---- MODULE B30Adapters ----
EXTENDS Naturals

VARIABLES
  dbVersion,
  walVersion,
  lastUploadedHash,
  fileMutated,
  unreadEvergreenCount,
  syncedCount,
  lastHttpStatus

vars == <<
  dbVersion,
  walVersion,
  lastUploadedHash,
  fileMutated,
  unreadEvergreenCount,
  syncedCount,
  lastHttpStatus
>>

CurrentHash == (dbVersion * 10) + walVersion

Init ==
  /\ dbVersion = 1
  /\ walVersion = 0
  /\ lastUploadedHash = 0
  /\ fileMutated = FALSE
  /\ unreadEvergreenCount = 0
  /\ syncedCount = 0
  /\ lastHttpStatus = 0

ReaderAppendsWal ==
  /\ walVersion < 2
  /\ walVersion' = walVersion + 1
  /\ UNCHANGED <<
       dbVersion, lastUploadedHash, fileMutated,
       unreadEvergreenCount, syncedCount, lastHttpStatus
     >>

ScanSkipUnchanged ==
  /\ lastUploadedHash = CurrentHash
  /\ lastHttpStatus' = 200
  /\ UNCHANGED <<
       dbVersion, walVersion, lastUploadedHash, fileMutated,
       unreadEvergreenCount, syncedCount
     >>

ScanUploadOk ==
  /\ lastUploadedHash # CurrentHash
  /\ syncedCount < 3
  /\ lastUploadedHash' = CurrentHash
  /\ syncedCount' = syncedCount + 1
  /\ lastHttpStatus' = 200
  /\ fileMutated' = FALSE
  /\ unreadEvergreenCount' = 0
  /\ UNCHANGED <<dbVersion, walVersion>>

ScanUploadUpstreamFail ==
  /\ lastUploadedHash # CurrentHash
  /\ lastHttpStatus' = 502
  /\ lastUploadedHash' = lastUploadedHash
  /\ UNCHANGED <<
       dbVersion, walVersion, fileMutated,
       unreadEvergreenCount, syncedCount
     >>

Done ==
  /\ syncedCount = 3
  /\ UNCHANGED vars

Next ==
  \/ ReaderAppendsWal
  \/ ScanSkipUnchanged
  \/ ScanUploadOk
  \/ ScanUploadUpstreamFail
  \/ Done

Spec ==
  /\ Init
  /\ [][Next]_vars

TypeOK ==
  /\ dbVersion \in 1..2
  /\ walVersion \in 0..2
  /\ lastUploadedHash \in 0..30
  /\ fileMutated \in BOOLEAN
  /\ unreadEvergreenCount \in 0..1
  /\ syncedCount \in 0..3
  /\ lastHttpStatus \in {0, 200, 502}

ReadOnlyNeverMutates ==
  fileMutated = FALSE

UnreadNeverEvergreen ==
  unreadEvergreenCount = 0

HashRetainedOnFailure ==
  (lastHttpStatus = 502) => (lastUploadedHash # CurrentHash)

====
