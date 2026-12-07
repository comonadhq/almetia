---------------------------- MODULE B06DocumentMedia ----------------------------
EXTENDS Naturals, FiniteSets

Docs == {1, 2}
Slots == {1, 2}
Hashes == {1, 2}
PendingTargets == {0, 1, 2}
SlotStatuses == {"unused", "pending", "ready", "retired"}
PurgeStates == {"none", "pending", "processing", "done"}

VARIABLES
  spaceAlive,
  docAlive,
  slotStatus,
  slotHash,
  slotPendingDoc,
  slotUploaded,
  slotInStorage,
  uploadWindowOpen,
  links,
  purgeQueue

vars == <<
  spaceAlive,
  docAlive,
  slotStatus,
  slotHash,
  slotPendingDoc,
  slotUploaded,
  slotInStorage,
  uploadWindowOpen,
  links,
  purgeQueue
>>

TypeOK ==
  /\ spaceAlive \in BOOLEAN
  /\ docAlive \in [Docs -> BOOLEAN]
  /\ slotStatus \in [Slots -> SlotStatuses]
  /\ slotHash \in [Slots -> 0..2]
  /\ slotPendingDoc \in [Slots -> PendingTargets]
  /\ slotUploaded \in [Slots -> BOOLEAN]
  /\ slotInStorage \in [Slots -> BOOLEAN]
  /\ uploadWindowOpen \in [Slots -> BOOLEAN]
  /\ links \in SUBSET (Docs \X Slots)
  /\ purgeQueue \in [Slots -> PurgeStates]

Init ==
  /\ spaceAlive = TRUE
  /\ docAlive = [d \in Docs |-> TRUE]
  /\ slotStatus = [s \in Slots |-> "unused"]
  /\ slotHash = [s \in Slots |-> 0]
  /\ slotPendingDoc = [s \in Slots |-> 0]
  /\ slotUploaded = [s \in Slots |-> FALSE]
  /\ slotInStorage = [s \in Slots |-> FALSE]
  /\ uploadWindowOpen = [s \in Slots |-> FALSE]
  /\ links = {}
  /\ purgeQueue = [s \in Slots |-> "none"]

Reserve(s, d) ==
  /\ spaceAlive
  /\ slotStatus[s] = "unused"
  /\ (IF d = 0 THEN TRUE ELSE docAlive[d])
  /\ slotStatus' = [slotStatus EXCEPT ![s] = "pending"]
  /\ slotPendingDoc' = [slotPendingDoc EXCEPT ![s] = d]
  /\ uploadWindowOpen' = [uploadWindowOpen EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<spaceAlive, docAlive, slotHash, slotUploaded, slotInStorage, links, purgeQueue>>

UploadBytes(s) ==
  /\ uploadWindowOpen[s]
  /\ ~slotUploaded[s]
  /\ slotUploaded' = [slotUploaded EXCEPT ![s] = TRUE]
  /\ slotInStorage' = [slotInStorage EXCEPT ![s] = TRUE]
  /\ uploadWindowOpen' = [uploadWindowOpen EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<spaceAlive, docAlive, slotStatus, slotHash, slotPendingDoc, links, purgeQueue>>

CloseUploadWindow(s) ==
  /\ uploadWindowOpen[s]
  /\ uploadWindowOpen' = [uploadWindowOpen EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<spaceAlive, docAlive, slotStatus, slotHash, slotPendingDoc, slotUploaded, slotInStorage, links, purgeQueue>>

HasReadyWinner(h) ==
  \E w \in Slots : slotStatus[w] = "ready" /\ slotHash[w] = h

ReadyWinner(h) ==
  CHOOSE w \in Slots : slotStatus[w] = "ready" /\ slotHash[w] = h

FinalizePublish(s, h) ==
  /\ slotStatus[s] = "pending"
  /\ slotUploaded[s]
  /\ IF ~spaceAlive
     THEN
       /\ slotStatus' = [slotStatus EXCEPT ![s] = "retired"]
       /\ slotPendingDoc' = [slotPendingDoc EXCEPT ![s] = 0]
       /\ purgeQueue' = [purgeQueue EXCEPT ![s] = IF @ = "processing" THEN "processing" ELSE "pending"]
       /\ UNCHANGED <<spaceAlive, docAlive, slotHash, slotUploaded, slotInStorage, uploadWindowOpen, links>>
     ELSE IF (IF slotPendingDoc[s] = 0 THEN FALSE ELSE ~docAlive[slotPendingDoc[s]])
     THEN
       /\ slotStatus' = [slotStatus EXCEPT ![s] = "retired"]
       /\ slotPendingDoc' = [slotPendingDoc EXCEPT ![s] = 0]
       /\ purgeQueue' = [purgeQueue EXCEPT ![s] = IF @ = "processing" THEN "processing" ELSE "pending"]
       /\ UNCHANGED <<spaceAlive, docAlive, slotHash, slotUploaded, slotInStorage, uploadWindowOpen, links>>
     ELSE IF HasReadyWinner(h)
     THEN
       LET w == ReadyWinner(h)
       IN
         /\ slotStatus' = [slotStatus EXCEPT ![s] = "retired"]
         /\ slotPendingDoc' = [slotPendingDoc EXCEPT ![s] = 0]
         /\ links' = IF slotPendingDoc[s] = 0 THEN links ELSE links \cup {<<slotPendingDoc[s], w>>}
         /\ purgeQueue' = [purgeQueue EXCEPT ![s] = IF @ = "processing" THEN "processing" ELSE "pending"]
         /\ UNCHANGED <<spaceAlive, docAlive, slotHash, slotUploaded, slotInStorage, uploadWindowOpen>>
     ELSE
       /\ slotStatus' = [slotStatus EXCEPT ![s] = "ready"]
       /\ slotHash' = [slotHash EXCEPT ![s] = h]
       /\ slotPendingDoc' = [slotPendingDoc EXCEPT ![s] = 0]
       /\ links' = IF slotPendingDoc[s] = 0 THEN links ELSE links \cup {<<slotPendingDoc[s], s>>}
       /\ UNCHANGED <<spaceAlive, docAlive, slotUploaded, slotInStorage, uploadWindowOpen, purgeQueue>>

RejectBadUpload(s) ==
  /\ slotStatus[s] = "pending"
  /\ slotUploaded[s]
  /\ slotStatus' = [slotStatus EXCEPT ![s] = "retired"]
  /\ slotPendingDoc' = [slotPendingDoc EXCEPT ![s] = 0]
  /\ purgeQueue' = [purgeQueue EXCEPT ![s] = IF @ = "processing" THEN "processing" ELSE "pending"]
  /\ UNCHANGED <<spaceAlive, docAlive, slotHash, slotUploaded, slotInStorage, uploadWindowOpen, links>>

ExpireSlot(s) ==
  /\ ~uploadWindowOpen[s]
  /\ (
       slotStatus[s] = "pending"
       \/ (slotStatus[s] = "ready" /\ ~(\E d \in Docs : <<d, s>> \in links))
     )
  /\ slotStatus' = [slotStatus EXCEPT ![s] = "retired"]
  /\ slotPendingDoc' = [slotPendingDoc EXCEPT ![s] = 0]
  /\ purgeQueue' = [purgeQueue EXCEPT ![s] = IF @ = "processing" THEN "processing" ELSE "pending"]
  /\ UNCHANGED <<spaceAlive, docAlive, slotHash, slotUploaded, slotInStorage, uploadWindowOpen, links>>

SoftDeleteDoc(d) ==
  /\ spaceAlive
  /\ docAlive[d]
  /\ LET remainingLinks == {p \in links : p[1] /= d}
         newlyUnlinked == {
           s \in Slots :
             slotStatus[s] = "ready"
             /\ <<d, s>> \in links
             /\ ~(\E d2 \in Docs : <<d2, s>> \in remainingLinks)
         }
     IN
       /\ docAlive' = [docAlive EXCEPT ![d] = FALSE]
       /\ links' = remainingLinks
       /\ slotStatus' = [s \in Slots |-> IF s \in newlyUnlinked THEN "retired" ELSE slotStatus[s]]
       /\ purgeQueue' = [s \in Slots |->
            IF s \in newlyUnlinked /\ purgeQueue[s] /= "processing"
            THEN "pending"
            ELSE purgeQueue[s]
          ]
       /\ UNCHANGED <<spaceAlive, slotHash, slotPendingDoc, slotUploaded, slotInStorage, uploadWindowOpen>>

DeleteSpace ==
  /\ spaceAlive
  /\ spaceAlive' = FALSE
  /\ docAlive' = [d \in Docs |-> FALSE]
  /\ links' = {}
  /\ slotStatus' = [s \in Slots |-> IF slotStatus[s] = "unused" THEN "unused" ELSE "retired"]
  /\ slotPendingDoc' = [s \in Slots |-> 0]
  /\ purgeQueue' = [s \in Slots |->
       IF slotStatus[s] /= "unused" /\ purgeQueue[s] \notin {"pending", "processing"}
       THEN "pending"
       ELSE purgeQueue[s]
     ]
  /\ UNCHANGED <<slotHash, slotUploaded, slotInStorage, uploadWindowOpen>>

ClaimPurge(s) ==
  /\ purgeQueue[s] = "pending"
  /\ ~uploadWindowOpen[s]
  /\ purgeQueue' = [purgeQueue EXCEPT ![s] = "processing"]
  /\ UNCHANGED <<spaceAlive, docAlive, slotStatus, slotHash, slotPendingDoc, slotUploaded, slotInStorage, uploadWindowOpen, links>>

CompletePurge(s) ==
  /\ purgeQueue[s] = "processing"
  /\ slotInStorage' = [slotInStorage EXCEPT ![s] = FALSE]
  /\ purgeQueue' = [purgeQueue EXCEPT ![s] = "done"]
  /\ UNCHANGED <<spaceAlive, docAlive, slotStatus, slotHash, slotPendingDoc, slotUploaded, uploadWindowOpen, links>>

RetryPurge(s) ==
  /\ purgeQueue[s] = "processing"
  /\ purgeQueue' = [purgeQueue EXCEPT ![s] = "pending"]
  /\ UNCHANGED <<spaceAlive, docAlive, slotStatus, slotHash, slotPendingDoc, slotUploaded, slotInStorage, uploadWindowOpen, links>>

Quiescent ==
  /\ ~spaceAlive
  /\ \A s \in Slots : ~uploadWindowOpen[s] /\ purgeQueue[s] \notin {"pending", "processing"}
  /\ UNCHANGED vars

Next ==
  \/ \E s \in Slots, d \in PendingTargets : Reserve(s, d)
  \/ \E s \in Slots : UploadBytes(s)
  \/ \E s \in Slots : CloseUploadWindow(s)
  \/ \E s \in Slots, h \in Hashes : FinalizePublish(s, h)
  \/ \E s \in Slots : RejectBadUpload(s)
  \/ \E s \in Slots : ExpireSlot(s)
  \/ \E d \in Docs : SoftDeleteDoc(d)
  \/ DeleteSpace
  \/ \E s \in Slots : ClaimPurge(s)
  \/ \E s \in Slots : CompletePurge(s)
  \/ \E s \in Slots : RetryPurge(s)
  \/ Quiescent

Spec == Init /\ [][Next]_vars

UniqueReadyHashPerSpace ==
  \A s1, s2 \in Slots :
    (slotStatus[s1] = "ready" /\ slotStatus[s2] = "ready" /\ slotHash[s1] = slotHash[s2])
      => s1 = s2

NoDanglingLinks ==
  \A p \in links :
    spaceAlive /\ docAlive[p[1]] /\ slotStatus[p[2]] = "ready"

NoOrphanedStorageObject ==
  \A s \in Slots :
    (slotInStorage[s] /\ slotStatus[s] = "retired")
      => (purgeQueue[s] \in {"pending", "processing"})

SpaceDeletePurgesAllLiveObjects ==
  (~spaceAlive) =>
    \A s \in Slots :
      slotStatus[s] /= "ready"
      /\ (~slotInStorage[s] \/ purgeQueue[s] \in {"pending", "processing"})

=============================================================================
