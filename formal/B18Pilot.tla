---- MODULE B18Pilot ----
EXTENDS Naturals

VARIABLES
  plan,
  trialActive,
  webhookEventsRecorded,
  staleEventIgnored,
  duplicateCheckoutRejected,
  lapsedWriteBlocked,
  lapsedAllowlistOpen,
  sqliteOutboxQueuedOn402,
  resendIgnoredOnLapsed,
  hasCaptureOrRead,
  hasHighlight,
  hasRecallOrReflect,
  loopCompleted,
  stripeCancelledBeforeDelete,
  backupDrillVerified,
  verified

vars == <<
  plan,
  trialActive,
  webhookEventsRecorded,
  staleEventIgnored,
  duplicateCheckoutRejected,
  lapsedWriteBlocked,
  lapsedAllowlistOpen,
  sqliteOutboxQueuedOn402,
  resendIgnoredOnLapsed,
  hasCaptureOrRead,
  hasHighlight,
  hasRecallOrReflect,
  loopCompleted,
  stripeCancelledBeforeDelete,
  backupDrillVerified,
  verified
>>

Plans == {"trial", "pro", "past_due", "lapsed"}

TypeOK ==
  /\ plan \in Plans
  /\ trialActive \in BOOLEAN
  /\ webhookEventsRecorded \in 0..5
  /\ staleEventIgnored \in BOOLEAN
  /\ duplicateCheckoutRejected \in BOOLEAN
  /\ lapsedWriteBlocked \in BOOLEAN
  /\ lapsedAllowlistOpen \in BOOLEAN
  /\ sqliteOutboxQueuedOn402 \in BOOLEAN
  /\ resendIgnoredOnLapsed \in BOOLEAN
  /\ hasCaptureOrRead \in BOOLEAN
  /\ hasHighlight \in BOOLEAN
  /\ hasRecallOrReflect \in BOOLEAN
  /\ loopCompleted \in BOOLEAN
  /\ stripeCancelledBeforeDelete \in BOOLEAN
  /\ backupDrillVerified \in BOOLEAN
  /\ verified \in BOOLEAN

Init ==
  /\ plan = "trial"
  /\ trialActive = TRUE
  /\ webhookEventsRecorded = 0
  /\ staleEventIgnored = FALSE
  /\ duplicateCheckoutRejected = FALSE
  /\ lapsedWriteBlocked = FALSE
  /\ lapsedAllowlistOpen = FALSE
  /\ sqliteOutboxQueuedOn402 = FALSE
  /\ resendIgnoredOnLapsed = FALSE
  /\ hasCaptureOrRead = FALSE
  /\ hasHighlight = FALSE
  /\ hasRecallOrReflect = FALSE
  /\ loopCompleted = FALSE
  /\ stripeCancelledBeforeDelete = FALSE
  /\ backupDrillVerified = FALSE
  /\ verified = FALSE

CompleteWeeklySignals ==
  /\ plan = "trial"
  /\ trialActive
  /\ ~loopCompleted
  /\ hasCaptureOrRead' = TRUE
  /\ hasHighlight' = TRUE
  /\ hasRecallOrReflect' = TRUE
  /\ loopCompleted' = (hasCaptureOrRead' /\ hasHighlight' /\ hasRecallOrReflect')
  /\ UNCHANGED <<
       plan, trialActive, webhookEventsRecorded, staleEventIgnored,
       duplicateCheckoutRejected, lapsedWriteBlocked, lapsedAllowlistOpen,
       sqliteOutboxQueuedOn402, resendIgnoredOnLapsed,
       stripeCancelledBeforeDelete, backupDrillVerified, verified
     >>

UpgradeCheckoutWebhook ==
  /\ plan = "trial"
  /\ loopCompleted
  /\ webhookEventsRecorded = 0
  /\ plan' = "pro"
  /\ trialActive' = FALSE
  /\ webhookEventsRecorded' = 1
  /\ UNCHANGED <<
       staleEventIgnored, duplicateCheckoutRejected, lapsedWriteBlocked,
       lapsedAllowlistOpen, sqliteOutboxQueuedOn402, resendIgnoredOnLapsed,
       hasCaptureOrRead, hasHighlight, hasRecallOrReflect, loopCompleted,
       stripeCancelledBeforeDelete, backupDrillVerified, verified
     >>

RejectDuplicateCheckout ==
  /\ plan = "pro"
  /\ ~duplicateCheckoutRejected
  /\ duplicateCheckoutRejected' = TRUE
  /\ UNCHANGED <<
       plan, trialActive, webhookEventsRecorded, staleEventIgnored,
       lapsedWriteBlocked, lapsedAllowlistOpen, sqliteOutboxQueuedOn402,
       resendIgnoredOnLapsed, hasCaptureOrRead, hasHighlight,
       hasRecallOrReflect, loopCompleted, stripeCancelledBeforeDelete,
       backupDrillVerified, verified
     >>

EnterPastDueAndIgnoreStale ==
  /\ plan = "pro"
  /\ duplicateCheckoutRejected
  /\ ~staleEventIgnored
  /\ webhookEventsRecorded = 1
  /\ plan' = "past_due"
  /\ webhookEventsRecorded' = 2
  /\ staleEventIgnored' = TRUE
  /\ UNCHANGED <<
       trialActive, duplicateCheckoutRejected, lapsedWriteBlocked,
       lapsedAllowlistOpen, sqliteOutboxQueuedOn402, resendIgnoredOnLapsed,
       hasCaptureOrRead, hasHighlight, hasRecallOrReflect, loopCompleted,
       stripeCancelledBeforeDelete, backupDrillVerified, verified
     >>

LapseOnSubscriptionDeleted ==
  /\ plan = "past_due"
  /\ staleEventIgnored
  /\ webhookEventsRecorded = 2
  /\ plan' = "lapsed"
  /\ webhookEventsRecorded' = 3
  /\ lapsedWriteBlocked' = TRUE
  /\ lapsedAllowlistOpen' = TRUE
  /\ sqliteOutboxQueuedOn402' = TRUE
  /\ resendIgnoredOnLapsed' = TRUE
  /\ UNCHANGED <<
       trialActive, staleEventIgnored, duplicateCheckoutRejected,
       hasCaptureOrRead, hasHighlight, hasRecallOrReflect, loopCompleted,
       stripeCancelledBeforeDelete, backupDrillVerified, verified
     >>

RenewAndDeleteWithStripeCancel ==
  /\ plan = "lapsed"
  /\ lapsedWriteBlocked
  /\ webhookEventsRecorded = 3
  /\ ~stripeCancelledBeforeDelete
  /\ plan' = "pro"
  /\ webhookEventsRecorded' = 4
  /\ stripeCancelledBeforeDelete' = TRUE
  /\ backupDrillVerified' = TRUE
  /\ UNCHANGED <<
       trialActive, staleEventIgnored, duplicateCheckoutRejected,
       lapsedWriteBlocked, lapsedAllowlistOpen, sqliteOutboxQueuedOn402,
       resendIgnoredOnLapsed, hasCaptureOrRead, hasHighlight,
       hasRecallOrReflect, loopCompleted, verified
     >>

VerifyB18 ==
  /\ ~verified
  /\ plan = "pro"
  /\ webhookEventsRecorded = 4
  /\ staleEventIgnored
  /\ duplicateCheckoutRejected
  /\ lapsedWriteBlocked
  /\ lapsedAllowlistOpen
  /\ sqliteOutboxQueuedOn402
  /\ resendIgnoredOnLapsed
  /\ loopCompleted
  /\ stripeCancelledBeforeDelete
  /\ backupDrillVerified
  /\ verified' = TRUE
  /\ UNCHANGED <<
       plan, trialActive, webhookEventsRecorded, staleEventIgnored,
       duplicateCheckoutRejected, lapsedWriteBlocked, lapsedAllowlistOpen,
       sqliteOutboxQueuedOn402, resendIgnoredOnLapsed, hasCaptureOrRead,
       hasHighlight, hasRecallOrReflect, loopCompleted,
       stripeCancelledBeforeDelete, backupDrillVerified
     >>

Stutter ==
  /\ verified
  /\ UNCHANGED vars

Next ==
  \/ CompleteWeeklySignals
  \/ UpgradeCheckoutWebhook
  \/ RejectDuplicateCheckout
  \/ EnterPastDueAndIgnoreStale
  \/ LapseOnSubscriptionDeleted
  \/ RenewAndDeleteWithStripeCancel
  \/ VerifyB18
  \/ Stutter

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

WeeklyLoopRequiresAllThreeSignals ==
  loopCompleted => (hasCaptureOrRead /\ hasHighlight /\ hasRecallOrReflect)

LapsedGateEnforcedAcrossSurfaces ==
  (plan = "lapsed") => (
    lapsedWriteBlocked
    /\ lapsedAllowlistOpen
    /\ sqliteOutboxQueuedOn402
    /\ resendIgnoredOnLapsed
  )

PastDueKeepsPlanActive ==
  (plan = "past_due") => ~lapsedWriteBlocked

WebhookDedupeMonotonic ==
  webhookEventsRecorded <= 4

DeleteRequiresStripeCancel ==
  verified => stripeCancelledBeforeDelete

VerifiedRequiresCleanGates ==
  verified => (
    loopCompleted
    /\ staleEventIgnored
    /\ duplicateCheckoutRejected
    /\ lapsedWriteBlocked
    /\ lapsedAllowlistOpen
    /\ sqliteOutboxQueuedOn402
    /\ resendIgnoredOnLapsed
    /\ stripeCancelledBeforeDelete
    /\ backupDrillVerified
  )

EventuallyVerified == <>(verified)
====
