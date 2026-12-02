---- MODULE B23Feeds ----
EXTENDS Naturals

MaxFeeds == 2
MaxSubBackfill == 2
MaxOpmlBackfill == 1

VARIABLES
  spaceEntitled,
  activeFeeds,
  ingestedDocs,
  duplicateDocs,
  nonInboxDocs,
  ssrfBlockedCount,
  lapsedWrites,
  notModifiedHits,
  pollFinished

vars == <<
  spaceEntitled,
  activeFeeds,
  ingestedDocs,
  duplicateDocs,
  nonInboxDocs,
  ssrfBlockedCount,
  lapsedWrites,
  notModifiedHits,
  pollFinished
>>

Init ==
  /\ spaceEntitled \in BOOLEAN
  /\ activeFeeds = 0
  /\ ingestedDocs = 0
  /\ duplicateDocs = 0
  /\ nonInboxDocs = 0
  /\ ssrfBlockedCount = 0
  /\ lapsedWrites = 0
  /\ notModifiedHits = 0
  /\ pollFinished = FALSE

SubscribeFeed ==
  /\ spaceEntitled = TRUE
  /\ activeFeeds < MaxFeeds
  /\ activeFeeds' = activeFeeds + 1
  /\ ingestedDocs' = ingestedDocs + MaxSubBackfill
  /\ UNCHANGED <<
       spaceEntitled,
       duplicateDocs,
       nonInboxDocs,
       ssrfBlockedCount,
       lapsedWrites,
       notModifiedHits,
       pollFinished
     >>

ImportOpmlFeed ==
  /\ spaceEntitled = TRUE
  /\ activeFeeds < MaxFeeds
  /\ activeFeeds' = activeFeeds + 1
  /\ ingestedDocs' = ingestedDocs + MaxOpmlBackfill
  /\ UNCHANGED <<
       spaceEntitled,
       duplicateDocs,
       nonInboxDocs,
       ssrfBlockedCount,
       lapsedWrites,
       notModifiedHits,
       pollFinished
     >>

RejectSsrfTarget ==
  /\ ssrfBlockedCount < 1
  /\ ssrfBlockedCount' = ssrfBlockedCount + 1
  /\ UNCHANGED <<
       spaceEntitled,
       activeFeeds,
       ingestedDocs,
       duplicateDocs,
       nonInboxDocs,
       lapsedWrites,
       notModifiedHits,
       pollFinished
     >>

PollNotModified ==
  /\ spaceEntitled = TRUE
  /\ activeFeeds > 0
  /\ notModifiedHits < 1
  /\ notModifiedHits' = notModifiedHits + 1
  /\ pollFinished' = TRUE
  /\ UNCHANGED <<
       spaceEntitled,
       activeFeeds,
       ingestedDocs,
       duplicateDocs,
       nonInboxDocs,
       ssrfBlockedCount,
       lapsedWrites
     >>

SkipLapsedSpace ==
  /\ spaceEntitled = FALSE
  /\ pollFinished = FALSE
  /\ pollFinished' = TRUE
  /\ UNCHANGED <<
       spaceEntitled,
       activeFeeds,
       ingestedDocs,
       duplicateDocs,
       nonInboxDocs,
       ssrfBlockedCount,
       lapsedWrites,
       notModifiedHits
     >>

FinishIdle ==
  /\ pollFinished = FALSE
  /\ pollFinished' = TRUE
  /\ UNCHANGED <<
       spaceEntitled,
       activeFeeds,
       ingestedDocs,
       duplicateDocs,
       nonInboxDocs,
       ssrfBlockedCount,
       lapsedWrites,
       notModifiedHits
     >>

StayFinished ==
  /\ pollFinished = TRUE
  /\ UNCHANGED vars

Next ==
  \/ SubscribeFeed
  \/ ImportOpmlFeed
  \/ RejectSsrfTarget
  \/ PollNotModified
  \/ SkipLapsedSpace
  \/ FinishIdle
  \/ StayFinished

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(FinishIdle)

TypeOK ==
  /\ spaceEntitled \in BOOLEAN
  /\ activeFeeds \in 0..(MaxFeeds + 1)
  /\ ingestedDocs \in 0..6
  /\ duplicateDocs \in 0..1
  /\ nonInboxDocs \in 0..1
  /\ ssrfBlockedCount \in 0..1
  /\ lapsedWrites \in 0..1
  /\ notModifiedHits \in 0..1
  /\ pollFinished \in BOOLEAN

FeedCapHolds ==
  activeFeeds <= MaxFeeds

NoDuplicatesOrNonInbox ==
  /\ duplicateDocs = 0
  /\ nonInboxDocs = 0

LapsedSpaceNeverWrites ==
  spaceEntitled = FALSE => (activeFeeds = 0 /\ ingestedDocs = 0 /\ lapsedWrites = 0)

EventuallyFinished ==
  <>(pollFinished = TRUE)

====
