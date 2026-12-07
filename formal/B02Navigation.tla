---- MODULE B02Navigation ----
EXTENDS Naturals

VARIABLES
  claimTitle,
  lockedTitle,
  docFetching,
  userRenameOverwritten,
  reviewPlanDue,
  offlineQueued,
  todayDisplayedDue,
  lapsedTrial,
  todayAllowed,
  actorRole,
  activeFilterGen,
  inFlightGen,
  libraryHasDiscarded,
  staleResponseApplied

vars == <<
  claimTitle,
  lockedTitle,
  docFetching,
  userRenameOverwritten,
  reviewPlanDue,
  offlineQueued,
  todayDisplayedDue,
  lapsedTrial,
  todayAllowed,
  actorRole,
  activeFilterGen,
  inFlightGen,
  libraryHasDiscarded,
  staleResponseApplied
>>

ClaimTitles == {"fallback", "explicit"}
LockedTitles == {"fallback", "user_renamed", "explicit", "extracted"}
ActorRoles == {"owner", "agent"}

TypeOK ==
  /\ claimTitle \in ClaimTitles
  /\ lockedTitle \in LockedTitles
  /\ docFetching \in BOOLEAN
  /\ userRenameOverwritten \in BOOLEAN
  /\ reviewPlanDue \in 0..2
  /\ offlineQueued \in 0..2
  /\ offlineQueued <= reviewPlanDue
  /\ todayDisplayedDue \in 0..2
  /\ lapsedTrial \in BOOLEAN
  /\ todayAllowed \in BOOLEAN
  /\ actorRole \in ActorRoles
  /\ activeFilterGen \in 1..2
  /\ inFlightGen \in 0..2
  /\ libraryHasDiscarded \in BOOLEAN
  /\ staleResponseApplied \in BOOLEAN

Init ==
  /\ claimTitle = "fallback"
  /\ lockedTitle = "fallback"
  /\ docFetching = FALSE
  /\ userRenameOverwritten = FALSE
  /\ reviewPlanDue = 2
  /\ offlineQueued = 0
  /\ todayDisplayedDue = 2
  /\ lapsedTrial = FALSE
  /\ todayAllowed = TRUE
  /\ actorRole = "owner"
  /\ activeFilterGen = 1
  /\ inFlightGen = 0
  /\ libraryHasDiscarded = FALSE
  /\ staleResponseApplied = FALSE

StartExtractFallback ==
  /\ ~docFetching
  /\ claimTitle' = "fallback"
  /\ lockedTitle' = "fallback"
  /\ docFetching' = TRUE
  /\ UNCHANGED <<userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen, inFlightGen, libraryHasDiscarded, staleResponseApplied>>

StartExtractExplicit ==
  /\ ~docFetching
  /\ claimTitle' = "explicit"
  /\ lockedTitle' = "explicit"
  /\ docFetching' = TRUE
  /\ UNCHANGED <<userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen, inFlightGen, libraryHasDiscarded, staleResponseApplied>>

UserRenameInFlight ==
  /\ docFetching
  /\ lockedTitle = "fallback"
  /\ lockedTitle' = "user_renamed"
  /\ UNCHANGED <<claimTitle, docFetching, userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen, inFlightGen, libraryHasDiscarded, staleResponseApplied>>

FinishExtractWithRealTitle ==
  /\ docFetching
  /\ docFetching' = FALSE
  /\ IF lockedTitle = "fallback"
     THEN /\ lockedTitle' = "extracted"
          /\ userRenameOverwritten' = (userRenameOverwritten \/ lockedTitle /= "fallback")
     ELSE /\ lockedTitle' = lockedTitle
          /\ userRenameOverwritten' = userRenameOverwritten
  /\ UNCHANGED <<claimTitle, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen, inFlightGen, libraryHasDiscarded, staleResponseApplied>>

FinishExtractWithFallbackOnly ==
  /\ docFetching
  /\ docFetching' = FALSE
  /\ UNCHANGED <<claimTitle, lockedTitle, userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen, inFlightGen, libraryHasDiscarded, staleResponseApplied>>

ToggleLapsedTrial ==
  /\ lapsedTrial' = ~lapsedTrial
  /\ UNCHANGED <<claimTitle, lockedTitle, docFetching, userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, todayAllowed, actorRole, activeFilterGen, inFlightGen, libraryHasDiscarded, staleResponseApplied>>

LoadTodayAsOwner ==
  /\ actorRole' = "owner"
  /\ todayAllowed' = TRUE
  /\ todayDisplayedDue' = reviewPlanDue - offlineQueued
  /\ UNCHANGED <<claimTitle, lockedTitle, docFetching, userRenameOverwritten, reviewPlanDue, offlineQueued, lapsedTrial, activeFilterGen, inFlightGen, libraryHasDiscarded, staleResponseApplied>>

LoadTodayAsAgent ==
  /\ actorRole' = "agent"
  /\ todayAllowed' = FALSE
  /\ UNCHANGED <<claimTitle, lockedTitle, docFetching, userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, activeFilterGen, inFlightGen, libraryHasDiscarded, staleResponseApplied>>

EnqueueOfflineReview ==
  /\ offlineQueued < reviewPlanDue
  /\ offlineQueued' = offlineQueued + 1
  /\ todayDisplayedDue' = IF actorRole = "owner" THEN reviewPlanDue - offlineQueued' ELSE todayDisplayedDue
  /\ UNCHANGED <<claimTitle, lockedTitle, docFetching, userRenameOverwritten, reviewPlanDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen, inFlightGen, libraryHasDiscarded, staleResponseApplied>>

FlushOfflineReviews ==
  /\ offlineQueued > 0
  /\ reviewPlanDue' = reviewPlanDue - offlineQueued
  /\ offlineQueued' = 0
  /\ todayDisplayedDue' = IF actorRole = "owner" THEN reviewPlanDue' ELSE todayDisplayedDue
  /\ UNCHANGED <<claimTitle, lockedTitle, docFetching, userRenameOverwritten, lapsedTrial, todayAllowed, actorRole, activeFilterGen, inFlightGen, libraryHasDiscarded, staleResponseApplied>>

FetchLibraryPage ==
  /\ inFlightGen = 0
  /\ inFlightGen' = activeFilterGen
  /\ libraryHasDiscarded' = FALSE
  /\ UNCHANGED <<claimTitle, lockedTitle, docFetching, userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen, staleResponseApplied>>

ChangeLibraryFilter ==
  /\ activeFilterGen' = IF activeFilterGen = 1 THEN 2 ELSE 1
  /\ UNCHANGED <<claimTitle, lockedTitle, docFetching, userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, inFlightGen, libraryHasDiscarded, staleResponseApplied>>

ReceiveLibraryResponse ==
  /\ inFlightGen /= 0
  /\ inFlightGen' = 0
  /\ IF inFlightGen = activeFilterGen
     THEN /\ libraryHasDiscarded' = FALSE
          /\ staleResponseApplied' = staleResponseApplied
     ELSE /\ libraryHasDiscarded' = libraryHasDiscarded
          /\ staleResponseApplied' = staleResponseApplied
  /\ UNCHANGED <<claimTitle, lockedTitle, docFetching, userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen>>

Next ==
  \/ StartExtractFallback
  \/ StartExtractExplicit
  \/ UserRenameInFlight
  \/ FinishExtractWithRealTitle
  \/ FinishExtractWithFallbackOnly
  \/ ToggleLapsedTrial
  \/ LoadTodayAsOwner
  \/ LoadTodayAsAgent
  \/ EnqueueOfflineReview
  \/ FlushOfflineReviews
  \/ FetchLibraryPage
  \/ ChangeLibraryFilter
  \/ ReceiveLibraryResponse

Spec == Init /\ [][Next]_vars

LockedRowPreservesUserRename ==
  ~userRenameOverwritten

TodayMatchesReviewAndAllowsLapsed ==
  /\ (actorRole = "owner" => todayAllowed)
  /\ (actorRole = "agent" => ~todayAllowed)
  /\ (todayAllowed => todayDisplayedDue = reviewPlanDue - offlineQueued)

LibraryExcludesDiscardedAndDropsStale ==
  /\ ~libraryHasDiscarded
  /\ ~staleResponseApplied
====
