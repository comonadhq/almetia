---- MODULE B02Navigation ----
EXTENDS Naturals

VARIABLES
  claimTitle,
  lockedTitle,
  titleSource,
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
  inFlightHasDiscarded,
  libraryHasDiscarded,
  staleResponseApplied

vars == <<
  claimTitle,
  lockedTitle,
  titleSource,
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
  inFlightHasDiscarded,
  libraryHasDiscarded,
  staleResponseApplied
>>

ClaimTitles == {"fallback", "explicit"}
LockedTitles == {"fallback", "user_renamed", "explicit", "extracted"}
TitleSources == {"url_fallback", "user", "extracted"}
ActorRoles == {"owner", "agent"}

LapsedPolicy == "allow"
ExcludeDiscardedParam == TRUE

TypeOK ==
  /\ claimTitle \in ClaimTitles
  /\ lockedTitle \in LockedTitles
  /\ titleSource \in TitleSources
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
  /\ inFlightHasDiscarded \in BOOLEAN
  /\ libraryHasDiscarded \in BOOLEAN
  /\ staleResponseApplied \in BOOLEAN

Init ==
  /\ claimTitle = "fallback"
  /\ lockedTitle = "fallback"
  /\ titleSource = "url_fallback"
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
  /\ inFlightHasDiscarded = FALSE
  /\ libraryHasDiscarded = FALSE
  /\ staleResponseApplied = FALSE

StartExtractFallback ==
  /\ ~docFetching
  /\ claimTitle' = "fallback"
  /\ lockedTitle' = "fallback"
  /\ titleSource' = "url_fallback"
  /\ docFetching' = TRUE
  /\ UNCHANGED <<userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen, inFlightGen, inFlightHasDiscarded, libraryHasDiscarded, staleResponseApplied>>

StartExtractExplicitCollision ==
  /\ ~docFetching
  /\ claimTitle' = "fallback"
  /\ lockedTitle' = "fallback"
  /\ titleSource' = "user"
  /\ docFetching' = TRUE
  /\ UNCHANGED <<userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen, inFlightGen, inFlightHasDiscarded, libraryHasDiscarded, staleResponseApplied>>

UserRenameInFlight ==
  /\ docFetching
  /\ lockedTitle = "fallback"
  /\ titleSource = "url_fallback"
  /\ lockedTitle' = "user_renamed"
  /\ UNCHANGED <<claimTitle, titleSource, docFetching, userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen, inFlightGen, inFlightHasDiscarded, libraryHasDiscarded, staleResponseApplied>>

FinishExtractWithRealTitle ==
  /\ docFetching
  /\ docFetching' = FALSE
  /\ IF lockedTitle = "fallback" /\ titleSource = "url_fallback"
     THEN /\ lockedTitle' = "extracted"
          /\ titleSource' = "extracted"
          /\ userRenameOverwritten' = (userRenameOverwritten \/ lockedTitle /= "fallback" \/ titleSource = "user")
     ELSE /\ lockedTitle' = lockedTitle
          /\ titleSource' = titleSource
          /\ userRenameOverwritten' = userRenameOverwritten
  /\ UNCHANGED <<claimTitle, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen, inFlightGen, inFlightHasDiscarded, libraryHasDiscarded, staleResponseApplied>>

FinishExtractWithFallbackOnly ==
  /\ docFetching
  /\ docFetching' = FALSE
  /\ UNCHANGED <<claimTitle, lockedTitle, titleSource, userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen, inFlightGen, inFlightHasDiscarded, libraryHasDiscarded, staleResponseApplied>>

ToggleLapsedTrial ==
  /\ lapsedTrial' = ~lapsedTrial
  /\ UNCHANGED <<claimTitle, lockedTitle, titleSource, docFetching, userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, todayAllowed, actorRole, activeFilterGen, inFlightGen, inFlightHasDiscarded, libraryHasDiscarded, staleResponseApplied>>

LoadTodayAsOwner ==
  /\ actorRole' = "owner"
  /\ todayAllowed' = (~lapsedTrial \/ LapsedPolicy = "allow")
  /\ todayDisplayedDue' = reviewPlanDue - offlineQueued
  /\ UNCHANGED <<claimTitle, lockedTitle, titleSource, docFetching, userRenameOverwritten, reviewPlanDue, offlineQueued, lapsedTrial, activeFilterGen, inFlightGen, inFlightHasDiscarded, libraryHasDiscarded, staleResponseApplied>>

LoadTodayAsAgent ==
  /\ actorRole' = "agent"
  /\ todayAllowed' = FALSE
  /\ UNCHANGED <<claimTitle, lockedTitle, titleSource, docFetching, userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, activeFilterGen, inFlightGen, inFlightHasDiscarded, libraryHasDiscarded, staleResponseApplied>>

EnqueueOfflineReview ==
  /\ offlineQueued < reviewPlanDue
  /\ offlineQueued' = offlineQueued + 1
  /\ todayDisplayedDue' = IF actorRole = "owner" THEN reviewPlanDue - offlineQueued' ELSE todayDisplayedDue
  /\ UNCHANGED <<claimTitle, lockedTitle, titleSource, docFetching, userRenameOverwritten, reviewPlanDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen, inFlightGen, inFlightHasDiscarded, libraryHasDiscarded, staleResponseApplied>>

FlushOfflineReviews ==
  /\ offlineQueued > 0
  /\ reviewPlanDue' = reviewPlanDue - offlineQueued
  /\ offlineQueued' = 0
  /\ todayDisplayedDue' = IF actorRole = "owner" THEN reviewPlanDue' ELSE todayDisplayedDue
  /\ UNCHANGED <<claimTitle, lockedTitle, titleSource, docFetching, userRenameOverwritten, lapsedTrial, todayAllowed, actorRole, activeFilterGen, inFlightGen, inFlightHasDiscarded, libraryHasDiscarded, staleResponseApplied>>

FetchLibraryPage ==
  /\ inFlightGen = 0
  /\ inFlightGen' = activeFilterGen
  /\ inFlightHasDiscarded' = ~ExcludeDiscardedParam
  /\ UNCHANGED <<claimTitle, lockedTitle, titleSource, docFetching, userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen, libraryHasDiscarded, staleResponseApplied>>

ChangeLibraryFilter ==
  /\ activeFilterGen' = IF activeFilterGen = 1 THEN 2 ELSE 1
  /\ UNCHANGED <<claimTitle, lockedTitle, titleSource, docFetching, userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, inFlightGen, inFlightHasDiscarded, libraryHasDiscarded, staleResponseApplied>>

ReceiveLibraryResponse ==
  /\ inFlightGen /= 0
  /\ inFlightGen' = 0
  /\ inFlightHasDiscarded' = FALSE
  /\ IF inFlightGen = activeFilterGen
     THEN /\ libraryHasDiscarded' = (libraryHasDiscarded \/ inFlightHasDiscarded)
          /\ staleResponseApplied' = (staleResponseApplied \/ inFlightGen /= activeFilterGen)
     ELSE /\ libraryHasDiscarded' = libraryHasDiscarded
          /\ staleResponseApplied' = staleResponseApplied
  /\ UNCHANGED <<claimTitle, lockedTitle, titleSource, docFetching, userRenameOverwritten, reviewPlanDue, offlineQueued, todayDisplayedDue, lapsedTrial, todayAllowed, actorRole, activeFilterGen>>

Next ==
  \/ StartExtractFallback
  \/ StartExtractExplicitCollision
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
  /\ (actorRole = "owner" /\ lapsedTrial => todayAllowed)
  /\ (actorRole = "owner" => todayAllowed)
  /\ (actorRole = "agent" => ~todayAllowed)
  /\ (todayAllowed => todayDisplayedDue = reviewPlanDue - offlineQueued)

LibraryExcludesDiscardedAndDropsStale ==
  /\ ~libraryHasDiscarded
  /\ ~staleResponseApplied
====
