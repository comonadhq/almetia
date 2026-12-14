---- MODULE MobileDailyQuote ----
EXTENDS Naturals

Spaces == {"space_a", "space_b"}
MaybeSpace == Spaces \cup {"none"}
Targets == {"h1", "n1", "h2"}
MaybeTarget == Targets \cup {"none"}
Epochs == 0..2
Days == {1, 2}
MaybeDay == {0, 1, 2}

TargetSpace(t) == IF t = "h2" THEN "space_b" ELSE "space_a"

VARIABLES
  activeSpace,
  syncEpoch,
  serverDay,
  serverQuote,
  serverPinnedDay,
  serverObserved,
  clientQuote,
  clientQuoteSpace,
  clientPinnedDay,
  clientObserved,
  writeInFlight,
  writeEpoch,
  writeSpace,
  fsrsWrites

vars == <<
  activeSpace,
  syncEpoch,
  serverDay,
  serverQuote,
  serverPinnedDay,
  serverObserved,
  clientQuote,
  clientQuoteSpace,
  clientPinnedDay,
  clientObserved,
  writeInFlight,
  writeEpoch,
  writeSpace,
  fsrsWrites
>>

TypeOK ==
  /\ activeSpace \in MaybeSpace
  /\ syncEpoch \in Epochs
  /\ serverDay \in Days
  /\ serverQuote \in [Spaces -> MaybeTarget]
  /\ serverPinnedDay \in [Spaces -> MaybeDay]
  /\ serverObserved \in Epochs
  /\ clientQuote \in MaybeTarget
  /\ clientQuoteSpace \in MaybeSpace
  /\ clientPinnedDay \in MaybeDay
  /\ clientObserved \in Epochs
  /\ writeInFlight \in BOOLEAN
  /\ writeEpoch \in Epochs
  /\ writeSpace \in MaybeSpace
  /\ fsrsWrites \in 0..1

Init ==
  /\ activeSpace = "space_a"
  /\ syncEpoch = 0
  /\ serverDay = 1
  /\ serverQuote = [s \in Spaces |-> "none"]
  /\ serverPinnedDay = [s \in Spaces |-> 0]
  /\ serverObserved = 0
  /\ clientQuote = "none"
  /\ clientQuoteSpace = "none"
  /\ clientPinnedDay = 0
  /\ clientObserved = 0
  /\ writeInFlight = FALSE
  /\ writeEpoch = 0
  /\ writeSpace = "none"
  /\ fsrsWrites = 0

StartWrite ==
  /\ activeSpace /= "none"
  /\ ~writeInFlight
  /\ writeInFlight' = TRUE
  /\ writeEpoch' = syncEpoch
  /\ writeSpace' = activeSpace
  /\ UNCHANGED <<activeSpace, syncEpoch, serverDay, serverQuote, serverPinnedDay, serverObserved, clientQuote, clientQuoteSpace, clientPinnedDay, clientObserved, fsrsWrites>>

FinishPin(t) ==
  /\ writeInFlight
  /\ t \in Targets
  /\ TargetSpace(t) = writeSpace
  /\ activeSpace = writeSpace
  /\ syncEpoch = writeEpoch
  /\ serverObserved < 2
  /\ serverQuote' = [serverQuote EXCEPT ![writeSpace] = t]
  /\ serverPinnedDay' = [serverPinnedDay EXCEPT ![writeSpace] = serverDay]
  /\ serverObserved' = serverObserved + 1
  /\ clientQuote' = t
  /\ clientQuoteSpace' = writeSpace
  /\ clientPinnedDay' = serverDay
  /\ clientObserved' = serverObserved + 1
  /\ writeInFlight' = FALSE
  /\ writeSpace' = "none"
  /\ UNCHANGED <<activeSpace, syncEpoch, serverDay, writeEpoch, fsrsWrites>>

FinishClear ==
  /\ writeInFlight
  /\ activeSpace = writeSpace
  /\ syncEpoch = writeEpoch
  /\ serverObserved < 2
  /\ IF serverQuote[writeSpace] = clientQuote /\ serverPinnedDay[writeSpace] = clientPinnedDay THEN
       /\ serverQuote' = [serverQuote EXCEPT ![writeSpace] = "none"]
       /\ serverPinnedDay' = [serverPinnedDay EXCEPT ![writeSpace] = 0]
       /\ serverObserved' = serverObserved + 1
       /\ clientQuote' = "none"
       /\ clientQuoteSpace' = "none"
       /\ clientPinnedDay' = 0
       /\ clientObserved' = serverObserved + 1
     ELSE
       /\ UNCHANGED <<serverQuote, serverPinnedDay, serverObserved>>
       /\ IF serverQuote[writeSpace] /= "none" /\ serverPinnedDay[writeSpace] = serverDay THEN
            /\ clientQuote' = serverQuote[writeSpace]
            /\ clientQuoteSpace' = writeSpace
            /\ clientPinnedDay' = serverPinnedDay[writeSpace]
          ELSE
            /\ clientQuote' = "none"
            /\ clientQuoteSpace' = "none"
            /\ clientPinnedDay' = 0
       /\ clientObserved' = serverObserved
  /\ writeInFlight' = FALSE
  /\ writeSpace' = "none"
  /\ UNCHANGED <<activeSpace, syncEpoch, serverDay, writeEpoch, fsrsWrites>>

ApplyRead ==
  /\ activeSpace /= "none"
  /\ ~writeInFlight
  /\ serverObserved >= clientObserved
  /\ IF serverQuote[activeSpace] /= "none" /\ serverPinnedDay[activeSpace] = serverDay THEN
       /\ clientQuote' = serverQuote[activeSpace]
       /\ clientQuoteSpace' = activeSpace
       /\ clientPinnedDay' = serverPinnedDay[activeSpace]
     ELSE
       /\ clientQuote' = "none"
       /\ clientQuoteSpace' = "none"
       /\ clientPinnedDay' = 0
  /\ clientObserved' = serverObserved
  /\ UNCHANGED <<activeSpace, syncEpoch, serverDay, serverQuote, serverPinnedDay, serverObserved, writeInFlight, writeEpoch, writeSpace, fsrsWrites>>

ExpireAtMidnight ==
  /\ serverDay = 1
  /\ ~writeInFlight
  /\ serverDay' = 2
  /\ IF clientPinnedDay = 1 THEN
       /\ clientQuote' = "none"
       /\ clientQuoteSpace' = "none"
       /\ clientPinnedDay' = 0
     ELSE
       UNCHANGED <<clientQuote, clientQuoteSpace, clientPinnedDay>>
  /\ UNCHANGED <<activeSpace, syncEpoch, serverQuote, serverPinnedDay, serverObserved, clientObserved, writeInFlight, writeEpoch, writeSpace, fsrsWrites>>

SwitchOrSignOut(nextSpace) ==
  /\ nextSpace \in MaybeSpace
  /\ nextSpace /= activeSpace
  /\ syncEpoch < 2
  /\ activeSpace' = nextSpace
  /\ syncEpoch' = syncEpoch + 1
  /\ clientQuote' = "none"
  /\ clientQuoteSpace' = "none"
  /\ clientPinnedDay' = 0
  /\ clientObserved' = 0
  /\ writeInFlight' = FALSE
  /\ writeEpoch' = syncEpoch + 1
  /\ writeSpace' = "none"
  /\ UNCHANGED <<serverDay, serverQuote, serverPinnedDay, serverObserved, fsrsWrites>>

Stutter == UNCHANGED vars

Next ==
  \/ StartWrite
  \/ \E t \in Targets : FinishPin(t)
  \/ FinishClear
  \/ ApplyRead
  \/ ExpireAtMidnight
  \/ \E s \in MaybeSpace : SwitchOrSignOut(s)
  \/ Stutter

Spec == Init /\ [][Next]_vars

ZeroFsrsWrites == fsrsWrites = 0

NoCrossSpaceQuoteLeak ==
  clientQuote /= "none" =>
    /\ activeSpace /= "none"
    /\ clientQuoteSpace = activeSpace
    /\ TargetSpace(clientQuote) = activeSpace

SingleWriteLock ==
  writeInFlight =>
    /\ activeSpace /= "none"
    /\ writeSpace = activeSpace
    /\ writeEpoch = syncEpoch

MonotonicObservedAt == clientObserved <= serverObserved

====
