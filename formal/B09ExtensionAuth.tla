--------------------------- MODULE B09ExtensionAuth ---------------------------
EXTENDS Naturals

Codes == {1, 2}
MaxClock == 3
Redirects == {"chrome_ok", "evil"}
AllowedRedirects == {"chrome_ok"}
Verifiers == {"good", "wrong"}

VARIABLES
  clock,
  spaceStatus,
  codeState,
  codeRedirect,
  codeExpiresAt,
  codePurgeAfter,
  codeMintedToken,
  codeMintCount,
  codeReplayed,
  codeMintedWhileLapsed,
  codeMintedWhileExpired,
  tokenState

vars == <<
  clock,
  spaceStatus,
  codeState,
  codeRedirect,
  codeExpiresAt,
  codePurgeAfter,
  codeMintedToken,
  codeMintCount,
  codeReplayed,
  codeMintedWhileLapsed,
  codeMintedWhileExpired,
  tokenState
>>

TypeOK ==
  /\ clock \in 0..MaxClock
  /\ spaceStatus \in {"entitled", "lapsed", "deleted"}
  /\ codeState \in [Codes -> {"unused", "active", "consumed", "burned", "purged"}]
  /\ codeRedirect \in [Codes -> Redirects \cup {"none"}]
  /\ codeExpiresAt \in [Codes -> 0..(MaxClock + 1)]
  /\ codePurgeAfter \in [Codes -> 0..(MaxClock + 2)]
  /\ codeMintedToken \in [Codes -> 0..2]
  /\ codeMintCount \in [Codes -> 0..2]
  /\ codeReplayed \in [Codes -> BOOLEAN]
  /\ codeMintedWhileLapsed \in [Codes -> BOOLEAN]
  /\ codeMintedWhileExpired \in [Codes -> BOOLEAN]
  /\ tokenState \in [Codes -> {"none", "active", "revoked", "deleted"}]

Init ==
  /\ clock = 0
  /\ spaceStatus = "entitled"
  /\ codeState = [c \in Codes |-> "unused"]
  /\ codeRedirect = [c \in Codes |-> "none"]
  /\ codeExpiresAt = [c \in Codes |-> 0]
  /\ codePurgeAfter = [c \in Codes |-> 0]
  /\ codeMintedToken = [c \in Codes |-> 0]
  /\ codeMintCount = [c \in Codes |-> 0]
  /\ codeReplayed = [c \in Codes |-> FALSE]
  /\ codeMintedWhileLapsed = [c \in Codes |-> FALSE]
  /\ codeMintedWhileExpired = [c \in Codes |-> FALSE]
  /\ tokenState = [c \in Codes |-> "none"]

Authorize(c, r) ==
  /\ spaceStatus = "entitled"
  /\ codeState[c] = "unused"
  /\ r \in AllowedRedirects
  /\ codeState' = [codeState EXCEPT ![c] = "active"]
  /\ codeRedirect' = [codeRedirect EXCEPT ![c] = r]
  /\ codeExpiresAt' = [codeExpiresAt EXCEPT ![c] = clock + 1]
  /\ codePurgeAfter' = [codePurgeAfter EXCEPT ![c] = clock + 2]
  /\ UNCHANGED <<clock, spaceStatus, codeMintedToken, codeMintCount, codeReplayed,
                 codeMintedWhileLapsed, codeMintedWhileExpired, tokenState>>

ExchangeSuccess(c, r, v) ==
  /\ codeState[c] = "active"
  /\ clock < codeExpiresAt[c]
  /\ r \in AllowedRedirects
  /\ r = codeRedirect[c]
  /\ v = "good"
  /\ spaceStatus = "entitled"
  /\ codeState' = [codeState EXCEPT ![c] = "consumed"]
  /\ codeMintedToken' = [codeMintedToken EXCEPT ![c] = c]
  /\ codeMintCount' = [codeMintCount EXCEPT ![c] = @ + 1]
  /\ codeMintedWhileLapsed' = [codeMintedWhileLapsed EXCEPT ![c] = (spaceStatus /= "entitled")]
  /\ codeMintedWhileExpired' = [codeMintedWhileExpired EXCEPT ![c] = (clock >= codeExpiresAt[c])]
  /\ tokenState' = [tokenState EXCEPT ![c] = "active"]
  /\ UNCHANGED <<clock, spaceStatus, codeRedirect, codeExpiresAt, codePurgeAfter,
                 codeReplayed>>

ExchangeMismatchOrExpired(c, r, v) ==
  /\ codeState[c] = "active"
  /\ (clock >= codeExpiresAt[c] \/ r \notin AllowedRedirects \/ r /= codeRedirect[c] \/ v /= "good")
  /\ codeState' = [codeState EXCEPT ![c] = "burned"]
  /\ UNCHANGED <<clock, spaceStatus, codeRedirect, codeExpiresAt, codePurgeAfter,
                 codeMintedToken, codeMintCount, codeReplayed,
                 codeMintedWhileLapsed, codeMintedWhileExpired, tokenState>>

ExchangeLapsedOrDeleted(c) ==
  /\ codeState[c] = "active"
  /\ spaceStatus \in {"lapsed", "deleted"}
  /\ codeState' = [codeState EXCEPT ![c] = "burned"]
  /\ UNCHANGED <<clock, spaceStatus, codeRedirect, codeExpiresAt, codePurgeAfter,
                 codeMintedToken, codeMintCount, codeReplayed,
                 codeMintedWhileLapsed, codeMintedWhileExpired, tokenState>>

ExchangeReplay(c) ==
  /\ codeState[c] = "consumed"
  /\ codeReplayed' = [codeReplayed EXCEPT ![c] = TRUE]
  /\ tokenState' =
       IF codeMintedToken[c] /= 0 /\ tokenState[codeMintedToken[c]] = "active"
       THEN [tokenState EXCEPT ![codeMintedToken[c]] = "revoked"]
       ELSE tokenState
  /\ UNCHANGED <<clock, spaceStatus, codeState, codeRedirect, codeExpiresAt,
                 codePurgeAfter, codeMintedToken, codeMintCount,
                 codeMintedWhileLapsed, codeMintedWhileExpired>>

RevokeToken(c) ==
  /\ tokenState[c] = "active"
  /\ tokenState' = [tokenState EXCEPT ![c] = "revoked"]
  /\ UNCHANGED <<clock, spaceStatus, codeState, codeRedirect, codeExpiresAt,
                 codePurgeAfter, codeMintedToken, codeMintCount, codeReplayed,
                 codeMintedWhileLapsed, codeMintedWhileExpired>>

LapseSpace ==
  /\ spaceStatus = "entitled"
  /\ spaceStatus' = "lapsed"
  /\ UNCHANGED <<clock, codeState, codeRedirect, codeExpiresAt, codePurgeAfter,
                 codeMintedToken, codeMintCount, codeReplayed,
                 codeMintedWhileLapsed, codeMintedWhileExpired, tokenState>>

RenewSpace ==
  /\ spaceStatus = "lapsed"
  /\ spaceStatus' = "entitled"
  /\ UNCHANGED <<clock, codeState, codeRedirect, codeExpiresAt, codePurgeAfter,
                 codeMintedToken, codeMintCount, codeReplayed,
                 codeMintedWhileLapsed, codeMintedWhileExpired, tokenState>>

DeleteSpace ==
  /\ spaceStatus /= "deleted"
  /\ spaceStatus' = "deleted"
  /\ codeState' = [c \in Codes |-> IF codeState[c] = "unused" THEN "unused" ELSE "purged"]
  /\ codeMintedToken' = [c \in Codes |-> 0]
  /\ tokenState' = [c \in Codes |-> IF tokenState[c] = "none" THEN "none" ELSE "deleted"]
  /\ UNCHANGED <<clock, codeRedirect, codeExpiresAt, codePurgeAfter, codeMintCount,
                 codeReplayed, codeMintedWhileLapsed, codeMintedWhileExpired>>

PurgeExpiredCode(c) ==
  /\ codeState[c] \in {"active", "consumed", "burned"}
  /\ clock >= codePurgeAfter[c]
  /\ codeState' = [codeState EXCEPT ![c] = "purged"]
  /\ codeMintedToken' = [codeMintedToken EXCEPT ![c] = 0]
  /\ UNCHANGED <<clock, spaceStatus, codeRedirect, codeExpiresAt, codePurgeAfter,
                 codeMintCount, codeReplayed, codeMintedWhileLapsed,
                 codeMintedWhileExpired, tokenState>>

Tick ==
  /\ clock < MaxClock
  /\ clock' = clock + 1
  /\ UNCHANGED <<spaceStatus, codeState, codeRedirect, codeExpiresAt,
                 codePurgeAfter, codeMintedToken, codeMintCount, codeReplayed,
                 codeMintedWhileLapsed, codeMintedWhileExpired, tokenState>>

TerminalIdle ==
  /\ clock = MaxClock
  /\ UNCHANGED vars

Next ==
  \/ \E c \in Codes, r \in Redirects : Authorize(c, r)
  \/ \E c \in Codes, r \in Redirects, v \in Verifiers : ExchangeSuccess(c, r, v)
  \/ \E c \in Codes, r \in Redirects, v \in Verifiers : ExchangeMismatchOrExpired(c, r, v)
  \/ \E c \in Codes : ExchangeLapsedOrDeleted(c)
  \/ \E c \in Codes : ExchangeReplay(c)
  \/ \E c \in Codes : RevokeToken(c)
  \/ LapseSpace
  \/ RenewSpace
  \/ DeleteSpace
  \/ \E c \in Codes : PurgeExpiredCode(c)
  \/ Tick
  \/ TerminalIdle

Spec == Init /\ [][Next]_vars

NoDoubleConsume ==
  \A c \in Codes : codeMintCount[c] <= 1

ReplayRevokesMintedPat ==
  \A c \in Codes :
    (codeReplayed[c] /\ codeMintedToken[c] /= 0) =>
      tokenState[codeMintedToken[c]] /= "active"

MismatchBurnsCode ==
  \A c \in Codes :
    codeState[c] = "burned" => codeMintCount[c] = 0

LapsedNeverMints ==
  \A c \in Codes : ~codeMintedWhileLapsed[c]

ExpiredNeverMints ==
  \A c \in Codes : ~codeMintedWhileExpired[c]

DeletedSpaceNoOrphan ==
  spaceStatus = "deleted" =>
    \A c \in Codes :
      /\ codeState[c] \in {"unused", "purged"}
      /\ tokenState[c] \in {"none", "deleted"}

AllowlistOnly ==
  \A c \in Codes :
    codeState[c] \in {"active", "consumed", "burned"} =>
      codeRedirect[c] \in AllowedRedirects

=============================================================================
