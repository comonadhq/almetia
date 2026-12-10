---- MODULE MarketingPlausible ----
EXTENDS Naturals

VARIABLES domainSet, scriptOn, page

vars == << domainSet, scriptOn, page >>

Pages == {"home", "privacy"}

Init ==
  /\ domainSet = FALSE
  /\ scriptOn = FALSE
  /\ page = "home"

TypeOK ==
  /\ domainSet \in BOOLEAN
  /\ scriptOn \in BOOLEAN
  /\ page \in Pages

ScriptFollowsDomain == scriptOn = domainSet

EnableDomain ==
  /\ domainSet = FALSE
  /\ domainSet' = TRUE
  /\ scriptOn' = TRUE
  /\ UNCHANGED page

Navigate ==
  /\ scriptOn
  /\ page = "home"
  /\ page' = "privacy"
  /\ UNCHANGED << domainSet, scriptOn >>

Stay == UNCHANGED vars

Next == EnableDomain \/ Navigate \/ Stay

Spec == Init /\ [][Next]_vars

====
