---- MODULE DailyQuote ----
EXTENDS Naturals

Spaces == {"space_a", "space_b"}
Days == {1, 2}
MaybeDay == {0, 1, 2}
Targets == {"h1", "n1", "h2"}
Highlights == {"h1", "h2"}
Notes == {"n1"}
MaybeHighlight == Highlights \cup {"none"}
MaybeNote == Notes \cup {"none"}
MaybeTarget == Targets \cup {"none"}
Actors == {"owner", "agent"}
Errors == {"none", "not_found", "forbidden_agent", "lapsed_402"}

TargetSpace(t) == IF t = "h2" THEN "space_b" ELSE "space_a"
TargetKind(t) == IF t = "n1" THEN "note" ELSE "highlight"

VARIABLES
  localDay,
  lapsed,
  deleted,
  pinnedHighlight,
  pinnedNote,
  pinnedDay,
  fsrsWrites,
  lastReadActor,
  lastReadSpace,
  lastRead,
  lastWriteActor,
  lastWriteLapsed,
  lastWriteSucceeded,
  lastError

vars == <<
  localDay,
  lapsed,
  deleted,
  pinnedHighlight,
  pinnedNote,
  pinnedDay,
  fsrsWrites,
  lastReadActor,
  lastReadSpace,
  lastRead,
  lastWriteActor,
  lastWriteLapsed,
  lastWriteSucceeded,
  lastError
>>

HasHighlight(s) == pinnedHighlight[s] /= "none"
HasNote(s) == pinnedNote[s] /= "none"
PinnedTarget(s) == IF HasHighlight(s) THEN pinnedHighlight[s] ELSE pinnedNote[s]
IsActive(s) ==
  /\ (HasHighlight(s) \/ HasNote(s))
  /\ pinnedDay[s] = localDay[s]
  /\ ~deleted[PinnedTarget(s)]

TypeOK ==
  /\ localDay \in [Spaces -> Days]
  /\ lapsed \in [Spaces -> BOOLEAN]
  /\ deleted \in [Targets -> BOOLEAN]
  /\ pinnedHighlight \in [Spaces -> MaybeHighlight]
  /\ pinnedNote \in [Spaces -> MaybeNote]
  /\ pinnedDay \in [Spaces -> MaybeDay]
  /\ fsrsWrites \in 0..1
  /\ lastReadActor \in Actors
  /\ lastReadSpace \in Spaces
  /\ lastRead \in MaybeTarget
  /\ lastWriteActor \in Actors
  /\ lastWriteLapsed \in BOOLEAN
  /\ lastWriteSucceeded \in BOOLEAN
  /\ lastError \in Errors

Init ==
  /\ localDay = [s \in Spaces |-> 1]
  /\ lapsed = [s \in Spaces |-> FALSE]
  /\ deleted = [t \in Targets |-> FALSE]
  /\ pinnedHighlight = [s \in Spaces |-> "none"]
  /\ pinnedNote = [s \in Spaces |-> "none"]
  /\ pinnedDay = [s \in Spaces |-> 0]
  /\ fsrsWrites = 0
  /\ lastReadActor = "owner"
  /\ lastReadSpace = "space_a"
  /\ lastRead = "none"
  /\ lastWriteActor = "owner"
  /\ lastWriteLapsed = FALSE
  /\ lastWriteSucceeded = FALSE
  /\ lastError = "none"

PinQuote(s, actor, target) ==
  /\ s \in Spaces
  /\ actor \in Actors
  /\ target \in Targets
  /\ lastWriteActor' = actor
  /\ lastWriteLapsed' = lapsed[s]
  /\ IF actor = "agent" THEN
       /\ lastWriteSucceeded' = FALSE
       /\ lastError' = "forbidden_agent"
       /\ UNCHANGED <<localDay, lapsed, deleted, pinnedHighlight, pinnedNote, pinnedDay, fsrsWrites, lastReadActor, lastReadSpace, lastRead>>
     ELSE IF lapsed[s] THEN
       /\ lastWriteSucceeded' = FALSE
       /\ lastError' = "lapsed_402"
       /\ UNCHANGED <<localDay, lapsed, deleted, pinnedHighlight, pinnedNote, pinnedDay, fsrsWrites, lastReadActor, lastReadSpace, lastRead>>
     ELSE IF TargetSpace(target) /= s \/ deleted[target] THEN
       /\ lastWriteSucceeded' = FALSE
       /\ lastError' = "not_found"
       /\ UNCHANGED <<localDay, lapsed, deleted, pinnedHighlight, pinnedNote, pinnedDay, fsrsWrites, lastReadActor, lastReadSpace, lastRead>>
     ELSE
       /\ pinnedHighlight' = [pinnedHighlight EXCEPT ![s] = IF TargetKind(target) = "highlight" THEN target ELSE "none"]
       /\ pinnedNote' = [pinnedNote EXCEPT ![s] = IF TargetKind(target) = "note" THEN target ELSE "none"]
       /\ pinnedDay' = [pinnedDay EXCEPT ![s] = localDay[s]]
       /\ fsrsWrites' = fsrsWrites
       /\ lastWriteSucceeded' = TRUE
       /\ lastError' = "none"
       /\ lastReadActor' = actor
       /\ lastReadSpace' = s
       /\ lastRead' = target
       /\ UNCHANGED <<localDay, lapsed, deleted>>

ClearQuote(s, actor) ==
  /\ s \in Spaces
  /\ actor \in Actors
  /\ lastWriteActor' = actor
  /\ lastWriteLapsed' = lapsed[s]
  /\ IF actor = "agent" THEN
       /\ lastWriteSucceeded' = FALSE
       /\ lastError' = "forbidden_agent"
       /\ UNCHANGED <<localDay, lapsed, deleted, pinnedHighlight, pinnedNote, pinnedDay, fsrsWrites, lastReadActor, lastReadSpace, lastRead>>
     ELSE IF lapsed[s] THEN
       /\ lastWriteSucceeded' = FALSE
       /\ lastError' = "lapsed_402"
       /\ UNCHANGED <<localDay, lapsed, deleted, pinnedHighlight, pinnedNote, pinnedDay, fsrsWrites, lastReadActor, lastReadSpace, lastRead>>
     ELSE
       /\ pinnedHighlight' = [pinnedHighlight EXCEPT ![s] = "none"]
       /\ pinnedNote' = [pinnedNote EXCEPT ![s] = "none"]
       /\ pinnedDay' = [pinnedDay EXCEPT ![s] = 0]
       /\ lastReadActor' = actor
       /\ lastReadSpace' = s
       /\ lastRead' = "none"
       /\ lastWriteSucceeded' = TRUE
       /\ lastError' = "none"
       /\ UNCHANGED <<localDay, lapsed, deleted, fsrsWrites>>

ReadActiveQuote(s, actor) ==
  /\ s \in Spaces
  /\ actor \in Actors
  /\ lastReadActor' = actor
  /\ lastReadSpace' = s
  /\ IF actor = "agent" THEN
       /\ lastRead' = "none"
       /\ lastError' = "forbidden_agent"
     ELSE
       /\ lastRead' = IF IsActive(s) THEN PinnedTarget(s) ELSE "none"
       /\ lastError' = "none"
  /\ lastWriteSucceeded' = FALSE
  /\ UNCHANGED <<localDay, lapsed, deleted, pinnedHighlight, pinnedNote, pinnedDay, fsrsWrites, lastWriteActor, lastWriteLapsed>>

SoftDeleteTarget(t) ==
  /\ t \in Targets
  /\ ~deleted[t]
  /\ LET s == TargetSpace(t) IN
     /\ deleted' = [deleted EXCEPT ![t] = TRUE]
     /\ IF PinnedTarget(s) = t THEN
          /\ pinnedHighlight' = [pinnedHighlight EXCEPT ![s] = "none"]
          /\ pinnedNote' = [pinnedNote EXCEPT ![s] = "none"]
          /\ pinnedDay' = [pinnedDay EXCEPT ![s] = 0]
        ELSE
          /\ UNCHANGED <<pinnedHighlight, pinnedNote, pinnedDay>>
     /\ lastRead' = IF lastRead = t THEN "none" ELSE lastRead
     /\ lastWriteSucceeded' = FALSE
     /\ lastError' = "none"
     /\ UNCHANGED <<localDay, lapsed, fsrsWrites, lastReadActor, lastReadSpace, lastWriteActor, lastWriteLapsed>>

ShiftLocalDay(s, d) ==
  /\ s \in Spaces
  /\ d \in Days
  /\ localDay[s] /= d
  /\ localDay' = [localDay EXCEPT ![s] = d]
  /\ lastRead' = IF lastReadSpace = s /\ pinnedDay[s] /= d THEN "none" ELSE lastRead
  /\ lastWriteSucceeded' = FALSE
  /\ lastError' = "none"
  /\ UNCHANGED <<lapsed, deleted, pinnedHighlight, pinnedNote, pinnedDay, fsrsWrites, lastReadActor, lastReadSpace, lastWriteActor, lastWriteLapsed>>

ToggleLapsed(s) ==
  /\ s \in Spaces
  /\ lapsed' = [lapsed EXCEPT ![s] = ~lapsed[s]]
  /\ lastWriteSucceeded' = FALSE
  /\ UNCHANGED <<localDay, deleted, pinnedHighlight, pinnedNote, pinnedDay, fsrsWrites, lastReadActor, lastReadSpace, lastRead, lastWriteActor, lastWriteLapsed, lastError>>

Next ==
  \/ \E s \in Spaces, a \in Actors, t \in Targets : PinQuote(s, a, t)
  \/ \E s \in Spaces, a \in Actors : ClearQuote(s, a)
  \/ \E s \in Spaces, a \in Actors : ReadActiveQuote(s, a)
  \/ \E t \in Targets : SoftDeleteTarget(t)
  \/ \E s \in Spaces, d \in Days : ShiftLocalDay(s, d)
  \/ \E s \in Spaces : ToggleLapsed(s)

Spec == Init /\ [][Next]_vars

SinglePinPerSpace ==
  /\ fsrsWrites = 0
  /\ \A s \in Spaces :
       /\ ~(HasHighlight(s) /\ HasNote(s))
       /\ (pinnedDay[s] = 0) <=> (~HasHighlight(s) /\ ~HasNote(s))

SameSpaceCompositeFk ==
  \A s \in Spaces :
    /\ (HasHighlight(s) => TargetSpace(pinnedHighlight[s]) = s)
    /\ (HasNote(s) => TargetSpace(pinnedNote[s]) = s)

SoftDeletedNeverPinned ==
  \A s \in Spaces :
    /\ (HasHighlight(s) => ~deleted[pinnedHighlight[s]])
    /\ (HasNote(s) => ~deleted[pinnedNote[s]])

ReadNeverReturnsStaleOrCrossSpaceOrDeleted ==
  (lastRead /= "none") =>
    /\ lastReadActor = "owner"
    /\ TargetSpace(lastRead) = lastReadSpace
    /\ ~deleted[lastRead]
    /\ PinnedTarget(lastReadSpace) = lastRead
    /\ pinnedDay[lastReadSpace] = localDay[lastReadSpace]

WritesRequireEntitledOwner ==
  lastWriteSucceeded => (lastWriteActor = "owner" /\ ~lastWriteLapsed)

====
