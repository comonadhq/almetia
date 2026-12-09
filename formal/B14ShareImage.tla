---- MODULE B14ShareImage ----
EXTENDS Naturals

Spaces == {"none", "spaceA", "spaceB"}
AndroidStates == {"idle", "hydrated", "in_flight", "committed"}

VARIABLES
  activeSpace,
  stagedImageSpace,
  stagedImageAcked,
  offlineDrained,
  androidIntentState,
  androidCapturesCreated,
  xcodeTargetUuidBound,
  xcodeUndefinedAttrWritten,
  imageCaptureEventRecorded,
  imageDocumentCreated

vars == <<
  activeSpace,
  stagedImageSpace,
  stagedImageAcked,
  offlineDrained,
  androidIntentState,
  androidCapturesCreated,
  xcodeTargetUuidBound,
  xcodeUndefinedAttrWritten,
  imageCaptureEventRecorded,
  imageDocumentCreated
>>

Init ==
  /\ activeSpace = "none"
  /\ stagedImageSpace = "none"
  /\ stagedImageAcked = FALSE
  /\ offlineDrained = FALSE
  /\ androidIntentState = "idle"
  /\ androidCapturesCreated = 0
  /\ xcodeTargetUuidBound = FALSE
  /\ xcodeUndefinedAttrWritten = FALSE
  /\ imageCaptureEventRecorded = FALSE
  /\ imageDocumentCreated = FALSE

SignIn(s) ==
  /\ s \in {"spaceA", "spaceB"}
  /\ activeSpace = "none"
  /\ stagedImageSpace = "none"
  /\ activeSpace' = s
  /\ UNCHANGED <<
       stagedImageSpace,
       stagedImageAcked,
       offlineDrained,
       androidIntentState,
       androidCapturesCreated,
       xcodeTargetUuidBound,
       xcodeUndefinedAttrWritten,
       imageCaptureEventRecorded,
       imageDocumentCreated
     >>

StageSharedImage ==
  /\ activeSpace \in {"spaceA", "spaceB"}
  /\ stagedImageSpace = "none"
  /\ stagedImageSpace' = activeSpace
  /\ stagedImageAcked' = FALSE
  /\ offlineDrained' = FALSE
  /\ UNCHANGED <<
       activeSpace,
       androidIntentState,
       androidCapturesCreated,
       xcodeTargetUuidBound,
       xcodeUndefinedAttrWritten,
       imageCaptureEventRecorded,
       imageDocumentCreated
     >>

DrainOfflineQueue ==
  /\ activeSpace \in {"spaceA", "spaceB"}
  /\ stagedImageSpace = activeSpace
  /\ ~offlineDrained
  /\ offlineDrained' = TRUE
  /\ UNCHANGED <<
       activeSpace,
       stagedImageSpace,
       stagedImageAcked,
       androidIntentState,
       androidCapturesCreated,
       xcodeTargetUuidBound,
       xcodeUndefinedAttrWritten,
       imageCaptureEventRecorded,
       imageDocumentCreated
     >>

UploadAndAckSharedImage ==
  /\ activeSpace \in {"spaceA", "spaceB"}
  /\ stagedImageSpace = activeSpace
  /\ stagedImageSpace' = "none"
  /\ stagedImageAcked' = TRUE
  /\ imageCaptureEventRecorded' = TRUE
  /\ imageDocumentCreated' = TRUE
  /\ UNCHANGED <<
       activeSpace,
       offlineDrained,
       androidIntentState,
       androidCapturesCreated,
       xcodeTargetUuidBound,
       xcodeUndefinedAttrWritten
     >>

SwitchSpace(nextSpace) ==
  /\ activeSpace \in {"spaceA", "spaceB"}
  /\ nextSpace \in {"spaceA", "spaceB"}
  /\ nextSpace /= activeSpace
  /\ activeSpace' = nextSpace
  /\ stagedImageSpace' = "none"
  /\ stagedImageAcked' = FALSE
  /\ offlineDrained' = FALSE
  /\ UNCHANGED <<
       androidIntentState,
       androidCapturesCreated,
       xcodeTargetUuidBound,
       xcodeUndefinedAttrWritten,
       imageCaptureEventRecorded,
       imageDocumentCreated
     >>

SignOut ==
  /\ activeSpace /= "none"
  /\ activeSpace' = "none"
  /\ stagedImageSpace' = "none"
  /\ stagedImageAcked' = FALSE
  /\ offlineDrained' = FALSE
  /\ UNCHANGED <<
       androidIntentState,
       androidCapturesCreated,
       xcodeTargetUuidBound,
       xcodeUndefinedAttrWritten,
       imageCaptureEventRecorded,
       imageDocumentCreated
     >>

HydrateAndroidIntent ==
  /\ androidIntentState = "idle"
  /\ androidCapturesCreated = 0
  /\ androidIntentState' = "hydrated"
  /\ UNCHANGED <<
       activeSpace,
       stagedImageSpace,
       stagedImageAcked,
       offlineDrained,
       androidCapturesCreated,
       xcodeTargetUuidBound,
       xcodeUndefinedAttrWritten,
       imageCaptureEventRecorded,
       imageDocumentCreated
     >>

BeginAndroidSubmit ==
  /\ androidIntentState = "hydrated"
  /\ androidIntentState' = "in_flight"
  /\ UNCHANGED <<
       activeSpace,
       stagedImageSpace,
       stagedImageAcked,
       offlineDrained,
       androidCapturesCreated,
       xcodeTargetUuidBound,
       xcodeUndefinedAttrWritten,
       imageCaptureEventRecorded,
       imageDocumentCreated
     >>

RetryableAndroidFailure ==
  /\ androidIntentState = "in_flight"
  /\ androidIntentState' = "hydrated"
  /\ UNCHANGED <<
       activeSpace,
       stagedImageSpace,
       stagedImageAcked,
       offlineDrained,
       androidCapturesCreated,
       xcodeTargetUuidBound,
       xcodeUndefinedAttrWritten,
       imageCaptureEventRecorded,
       imageDocumentCreated
     >>

CommitAndroidSubmit ==
  /\ androidIntentState = "in_flight"
  /\ androidCapturesCreated = 0
  /\ androidIntentState' = "committed"
  /\ androidCapturesCreated' = 1
  /\ UNCHANGED <<
       activeSpace,
       stagedImageSpace,
       stagedImageAcked,
       offlineDrained,
       xcodeTargetUuidBound,
       xcodeUndefinedAttrWritten,
       imageCaptureEventRecorded,
       imageDocumentCreated
     >>

BindXcodeTargetAttribute ==
  /\ ~xcodeTargetUuidBound
  /\ xcodeTargetUuidBound' = TRUE
  /\ xcodeUndefinedAttrWritten' = FALSE
  /\ UNCHANGED <<
       activeSpace,
       stagedImageSpace,
       stagedImageAcked,
       offlineDrained,
       androidIntentState,
       androidCapturesCreated,
       imageCaptureEventRecorded,
       imageDocumentCreated
     >>

Next ==
  \/ (\E s \in {"spaceA", "spaceB"} : SignIn(s))
  \/ StageSharedImage
  \/ DrainOfflineQueue
  \/ UploadAndAckSharedImage
  \/ (\E nextSpace \in {"spaceA", "spaceB"} : SwitchSpace(nextSpace))
  \/ SignOut
  \/ HydrateAndroidIntent
  \/ BeginAndroidSubmit
  \/ RetryableAndroidFailure
  \/ CommitAndroidSubmit
  \/ BindXcodeTargetAttribute

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ activeSpace \in Spaces
  /\ stagedImageSpace \in Spaces
  /\ stagedImageAcked \in BOOLEAN
  /\ offlineDrained \in BOOLEAN
  /\ androidIntentState \in AndroidStates
  /\ androidCapturesCreated \in 0..2
  /\ xcodeTargetUuidBound \in BOOLEAN
  /\ xcodeUndefinedAttrWritten \in BOOLEAN
  /\ imageCaptureEventRecorded \in BOOLEAN
  /\ imageDocumentCreated \in BOOLEAN

TenantShareImageIsolation ==
  (stagedImageSpace /= "none") => (stagedImageSpace = activeSpace)

StagedImageSurvivesOfflineUntilAck ==
  (offlineDrained /\ ~stagedImageAcked /\ activeSpace /= "none") =>
    (stagedImageSpace = activeSpace)

NoDuplicateAndroidCapture ==
  androidCapturesCreated <= 1

TargetAttributesUuidBound ==
  ~xcodeUndefinedAttrWritten

ImageDocumentRequiresCaptureEvent ==
  imageDocumentCreated => imageCaptureEventRecorded

====
