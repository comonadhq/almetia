---------------------------- MODULE B07MediaRehost ----------------------------
EXTENDS Naturals, FiniteSets

Workers == {1, 2}
Slots == {1, 2}
MaxToken == 2
SnapVersions == {1, 2}
SlotStatuses == {"unused", "pending", "ready", "retired"}
PurgeStates == {"none", "pending", "done"}

VARIABLES
  spaceAlive,
  spaceEntitled,
  snapVersion,
  snapRehostedBy,
  activeToken,
  dispatchConfirmed,
  rehostDone,
  workerToken,
  workerExpectedVer,
  workerSlot,
  slotStatus,
  slotInStorage,
  uploadWindowOpen,
  linkedSlots,
  purgeQueue

vars == <<
  spaceAlive,
  spaceEntitled,
  snapVersion,
  snapRehostedBy,
  activeToken,
  dispatchConfirmed,
  rehostDone,
  workerToken,
  workerExpectedVer,
  workerSlot,
  slotStatus,
  slotInStorage,
  uploadWindowOpen,
  linkedSlots,
  purgeQueue
>>

TypeOK ==
  /\ spaceAlive \in BOOLEAN
  /\ spaceEntitled \in BOOLEAN
  /\ snapVersion \in SnapVersions
  /\ snapRehostedBy \in {0, 1, 2}
  /\ activeToken \in 0..MaxToken
  /\ dispatchConfirmed \in BOOLEAN
  /\ rehostDone \in BOOLEAN
  /\ workerToken \in [Workers -> 0..MaxToken]
  /\ workerExpectedVer \in [Workers -> 0..2]
  /\ workerSlot \in [Workers -> 0..2]
  /\ slotStatus \in [Slots -> SlotStatuses]
  /\ slotInStorage \in [Slots -> BOOLEAN]
  /\ uploadWindowOpen \in [Slots -> BOOLEAN]
  /\ linkedSlots \in SUBSET Slots
  /\ purgeQueue \in [Slots -> PurgeStates]

Init ==
  /\ spaceAlive = TRUE
  /\ spaceEntitled = TRUE
  /\ snapVersion = 1
  /\ snapRehostedBy = 0
  /\ activeToken = 0
  /\ dispatchConfirmed = FALSE
  /\ rehostDone = FALSE
  /\ workerToken = [w \in Workers |-> 0]
  /\ workerExpectedVer = [w \in Workers |-> 0]
  /\ workerSlot = [w \in Workers |-> 0]
  /\ slotStatus = [s \in Slots |-> "unused"]
  /\ slotInStorage = [s \in Slots |-> FALSE]
  /\ uploadWindowOpen = [s \in Slots |-> FALSE]
  /\ linkedSlots = {}
  /\ purgeQueue = [s \in Slots |-> "none"]

ClaimRehost(w) ==
  /\ spaceAlive
  /\ spaceEntitled
  /\ ~rehostDone
  /\ workerToken[w] = 0
  /\ IF activeToken > 0 /\ ~dispatchConfirmed
     THEN
       /\ workerToken' = [workerToken EXCEPT ![w] = activeToken]
       /\ UNCHANGED <<spaceAlive, spaceEntitled, snapVersion, snapRehostedBy, activeToken, dispatchConfirmed, rehostDone, workerExpectedVer, workerSlot, slotStatus, slotInStorage, uploadWindowOpen, linkedSlots, purgeQueue>>
     ELSE
       /\ activeToken < MaxToken
       /\ activeToken' = activeToken + 1
       /\ dispatchConfirmed' = FALSE
       /\ workerToken' = [workerToken EXCEPT ![w] = activeToken + 1]
       /\ UNCHANGED <<spaceAlive, spaceEntitled, snapVersion, snapRehostedBy, rehostDone, workerExpectedVer, workerSlot, slotStatus, slotInStorage, uploadWindowOpen, linkedSlots, purgeQueue>>

ConfirmDispatch ==
  /\ spaceAlive
  /\ activeToken > 0
  /\ ~dispatchConfirmed
  /\ dispatchConfirmed' = TRUE
  /\ UNCHANGED <<spaceAlive, spaceEntitled, snapVersion, snapRehostedBy, activeToken, rehostDone, workerToken, workerExpectedVer, workerSlot, slotStatus, slotInStorage, uploadWindowOpen, linkedSlots, purgeQueue>>

LoadAndReserve(w, s) ==
  /\ spaceAlive
  /\ spaceEntitled
  /\ workerToken[w] > 0
  /\ workerToken[w] = activeToken
  /\ workerSlot[w] = 0
  /\ slotStatus[s] = "unused"
  /\ workerExpectedVer' = [workerExpectedVer EXCEPT ![w] = snapVersion]
  /\ workerSlot' = [workerSlot EXCEPT ![w] = s]
  /\ slotStatus' = [slotStatus EXCEPT ![s] = "pending"]
  /\ uploadWindowOpen' = [uploadWindowOpen EXCEPT ![s] = TRUE]
  /\ UNCHANGED <<spaceAlive, spaceEntitled, snapVersion, snapRehostedBy, activeToken, dispatchConfirmed, rehostDone, workerToken, slotInStorage, linkedSlots, purgeQueue>>

UploadObject(w) ==
  /\ workerSlot[w] /= 0
  /\ LET s == workerSlot[w]
     IN
       /\ uploadWindowOpen[s]
       /\ ~slotInStorage[s]
       /\ slotInStorage' = [slotInStorage EXCEPT ![s] = TRUE]
       /\ uploadWindowOpen' = [uploadWindowOpen EXCEPT ![s] = FALSE]
       /\ UNCHANGED <<spaceAlive, spaceEntitled, snapVersion, snapRehostedBy, activeToken, dispatchConfirmed, rehostDone, workerToken, workerExpectedVer, workerSlot, slotStatus, linkedSlots, purgeQueue>>

CloseUploadWindow(s) ==
  /\ uploadWindowOpen[s]
  /\ uploadWindowOpen' = [uploadWindowOpen EXCEPT ![s] = FALSE]
  /\ UNCHANGED <<spaceAlive, spaceEntitled, snapVersion, snapRehostedBy, activeToken, dispatchConfirmed, rehostDone, workerToken, workerExpectedVer, workerSlot, slotStatus, slotInStorage, linkedSlots, purgeQueue>>

ConcurrentSnapMutate ==
  /\ spaceAlive
  /\ snapVersion = 1
  /\ snapVersion' = 2
  /\ UNCHANGED <<spaceAlive, spaceEntitled, snapRehostedBy, activeToken, dispatchConfirmed, rehostDone, workerToken, workerExpectedVer, workerSlot, slotStatus, slotInStorage, uploadWindowOpen, linkedSlots, purgeQueue>>

SpaceLapse ==
  /\ spaceAlive
  /\ spaceEntitled
  /\ spaceEntitled' = FALSE
  /\ UNCHANGED <<spaceAlive, snapVersion, snapRehostedBy, activeToken, dispatchConfirmed, rehostDone, workerToken, workerExpectedVer, workerSlot, slotStatus, slotInStorage, uploadWindowOpen, linkedSlots, purgeQueue>>

HasReadySlot ==
  \E r \in Slots : slotStatus[r] = "ready"

ReadyWinner ==
  CHOOSE r \in Slots : slotStatus[r] = "ready"

PublishAtomic(w) ==
  /\ workerSlot[w] /= 0
  /\ LET s == workerSlot[w]
     IN
       /\ slotStatus[s] = "pending"
       /\ slotInStorage[s]
       /\ IF ~spaceAlive
          THEN
            /\ slotStatus' = [slotStatus EXCEPT ![s] = "retired"]
            /\ purgeQueue' = [purgeQueue EXCEPT ![s] = "pending"]
            /\ workerSlot' = [workerSlot EXCEPT ![w] = 0]
            /\ UNCHANGED <<spaceAlive, spaceEntitled, snapVersion, snapRehostedBy, activeToken, dispatchConfirmed, rehostDone, workerToken, workerExpectedVer, slotInStorage, uploadWindowOpen, linkedSlots>>
          ELSE IF (~spaceEntitled \/ workerToken[w] /= activeToken \/ workerExpectedVer[w] /= snapVersion)
          THEN
            /\ slotStatus' = [slotStatus EXCEPT ![s] = "retired"]
            /\ purgeQueue' = [purgeQueue EXCEPT ![s] = "pending"]
            /\ workerSlot' = [workerSlot EXCEPT ![w] = 0]
            /\ UNCHANGED <<spaceAlive, spaceEntitled, snapVersion, snapRehostedBy, activeToken, dispatchConfirmed, rehostDone, workerToken, workerExpectedVer, slotInStorage, uploadWindowOpen, linkedSlots>>
          ELSE IF HasReadySlot
          THEN
            LET r == ReadyWinner
            IN
              /\ slotStatus' = [slotStatus EXCEPT ![s] = "retired"]
              /\ purgeQueue' = [purgeQueue EXCEPT ![s] = "pending"]
              /\ linkedSlots' = linkedSlots \cup {r}
              /\ snapRehostedBy' = r
              /\ rehostDone' = TRUE
              /\ workerSlot' = [workerSlot EXCEPT ![w] = 0]
              /\ UNCHANGED <<spaceAlive, spaceEntitled, snapVersion, activeToken, dispatchConfirmed, workerToken, workerExpectedVer, slotInStorage, uploadWindowOpen>>
          ELSE
            /\ slotStatus' = [slotStatus EXCEPT ![s] = "ready"]
            /\ linkedSlots' = linkedSlots \cup {s}
            /\ snapRehostedBy' = s
            /\ rehostDone' = TRUE
            /\ workerSlot' = [workerSlot EXCEPT ![w] = 0]
            /\ UNCHANGED <<spaceAlive, spaceEntitled, snapVersion, activeToken, dispatchConfirmed, workerToken, workerExpectedVer, slotInStorage, uploadWindowOpen, purgeQueue>>

ExpirePending(s) ==
  /\ slotStatus[s] = "pending"
  /\ ~uploadWindowOpen[s]
  /\ slotStatus' = [slotStatus EXCEPT ![s] = "retired"]
  /\ purgeQueue' = [purgeQueue EXCEPT ![s] = IF slotInStorage[s] THEN "pending" ELSE purgeQueue[s]]
  /\ UNCHANGED <<spaceAlive, spaceEntitled, snapVersion, snapRehostedBy, activeToken, dispatchConfirmed, rehostDone, workerToken, workerExpectedVer, workerSlot, slotInStorage, uploadWindowOpen, linkedSlots>>

DeleteSpace ==
  /\ spaceAlive
  /\ spaceAlive' = FALSE
  /\ linkedSlots' = {}
  /\ snapRehostedBy' = 0
  /\ slotStatus' = [s \in Slots |-> IF slotStatus[s] = "unused" THEN "unused" ELSE "retired"]
  /\ purgeQueue' = [s \in Slots |->
       IF slotStatus[s] /= "unused" /\ purgeQueue[s] /= "done"
       THEN "pending"
       ELSE purgeQueue[s]
     ]
  /\ UNCHANGED <<spaceEntitled, snapVersion, activeToken, dispatchConfirmed, rehostDone, workerToken, workerExpectedVer, workerSlot, slotInStorage, uploadWindowOpen>>

PurgeObject(s) ==
  /\ purgeQueue[s] = "pending"
  /\ ~uploadWindowOpen[s]
  /\ slotInStorage' = [slotInStorage EXCEPT ![s] = FALSE]
  /\ purgeQueue' = [purgeQueue EXCEPT ![s] = "done"]
  /\ UNCHANGED <<spaceAlive, spaceEntitled, snapVersion, snapRehostedBy, activeToken, dispatchConfirmed, rehostDone, workerToken, workerExpectedVer, workerSlot, slotStatus, uploadWindowOpen, linkedSlots>>

Quiescent ==
  /\ ~spaceAlive
  /\ \A s \in Slots : ~uploadWindowOpen[s] /\ purgeQueue[s] /= "pending"
  /\ UNCHANGED vars

Next ==
  \/ \E w \in Workers : ClaimRehost(w)
  \/ ConfirmDispatch
  \/ \E w \in Workers, s \in Slots : LoadAndReserve(w, s)
  \/ \E w \in Workers : UploadObject(w)
  \/ \E s \in Slots : CloseUploadWindow(s)
  \/ ConcurrentSnapMutate
  \/ SpaceLapse
  \/ \E w \in Workers : PublishAtomic(w)
  \/ \E s \in Slots : ExpirePending(s)
  \/ DeleteSpace
  \/ \E s \in Slots : PurgeObject(s)
  \/ Quiescent

Spec == Init /\ [][Next]_vars

SnapshotRefMatchesReadyLinkedSlot ==
  snapRehostedBy /= 0 =>
    (spaceAlive /\ snapRehostedBy \in linkedSlots /\ slotStatus[snapRehostedBy] = "ready")

UniqueReadySlot ==
  \A s1, s2 \in Slots :
    (slotStatus[s1] = "ready" /\ slotStatus[s2] = "ready") => s1 = s2

NoOrphanedStorageObject ==
  \A s \in Slots :
    (slotInStorage[s] /\ slotStatus[s] = "retired") => purgeQueue[s] = "pending"

SpaceDeleteLeavesNoReadyOrOrphan ==
  (~spaceAlive) =>
    (linkedSlots = {} /\ snapRehostedBy = 0 /\
      \A s \in Slots :
        slotStatus[s] /= "ready" /\ (~slotInStorage[s] \/ purgeQueue[s] = "pending"))

=============================================================================
