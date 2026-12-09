---- MODULE B11ExtensionPackaging ----
EXTENDS Naturals

BinaryTargets == {"chrome", "edge", "firefox"}
Targets == {"chrome", "edge", "firefox", "firefox_source"}

VARIABLES
  iconsReady,
  privacyDisclosed,
  manifestNarrow,
  built,
  packaged,
  verified,
  e2ePassed,
  prodManifestMutated,
  ciUploaded

vars == <<
  iconsReady,
  privacyDisclosed,
  manifestNarrow,
  built,
  packaged,
  verified,
  e2ePassed,
  prodManifestMutated,
  ciUploaded
>>

Init ==
  /\ iconsReady = FALSE
  /\ privacyDisclosed = FALSE
  /\ manifestNarrow = [t \in BinaryTargets |-> FALSE]
  /\ built = [t \in Targets |-> FALSE]
  /\ packaged = [t \in Targets |-> FALSE]
  /\ verified = [t \in Targets |-> FALSE]
  /\ e2ePassed = FALSE
  /\ prodManifestMutated = FALSE
  /\ ciUploaded = FALSE

GenerateIcons ==
  /\ ~iconsReady
  /\ iconsReady' = TRUE
  /\ UNCHANGED <<
       privacyDisclosed,
       manifestNarrow,
       built,
       packaged,
       verified,
       e2ePassed,
       prodManifestMutated,
       ciUploaded
     >>

PublishPrivacyDisclosures ==
  /\ ~privacyDisclosed
  /\ privacyDisclosed' = TRUE
  /\ UNCHANGED <<
       iconsReady,
       manifestNarrow,
       built,
       packaged,
       verified,
       e2ePassed,
       prodManifestMutated,
       ciUploaded
     >>

BuildBinaryTarget(t) ==
  /\ t \in BinaryTargets
  /\ iconsReady
  /\ ~built[t]
  /\ built' = [built EXCEPT ![t] = TRUE]
  /\ manifestNarrow' = [manifestNarrow EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<
       iconsReady,
       privacyDisclosed,
       packaged,
       verified,
       e2ePassed,
       prodManifestMutated,
       ciUploaded
     >>

PrepareFirefoxSource ==
  /\ ~built["firefox_source"]
  /\ built' = [built EXCEPT !["firefox_source"] = TRUE]
  /\ UNCHANGED <<
       iconsReady,
       privacyDisclosed,
       manifestNarrow,
       packaged,
       verified,
       e2ePassed,
       prodManifestMutated,
       ciUploaded
     >>

PackageTarget(t) ==
  /\ t \in Targets
  /\ built[t]
  /\ (t \in BinaryTargets => manifestNarrow[t])
  /\ ~packaged[t]
  /\ packaged' = [packaged EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<
       iconsReady,
       privacyDisclosed,
       manifestNarrow,
       built,
       verified,
       e2ePassed,
       prodManifestMutated,
       ciUploaded
     >>

VerifyArchive(t) ==
  /\ t \in Targets
  /\ packaged[t]
  /\ ~verified[t]
  /\ (t \in BinaryTargets => manifestNarrow[t])
  /\ verified' = [verified EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<
       iconsReady,
       privacyDisclosed,
       manifestNarrow,
       built,
       packaged,
       e2ePassed,
       prodManifestMutated,
       ciUploaded
     >>

RunLiveMv3E2E ==
  /\ built["chrome"]
  /\ manifestNarrow["chrome"]
  /\ ~prodManifestMutated
  /\ ~e2ePassed
  /\ e2ePassed' = TRUE
  /\ prodManifestMutated' = prodManifestMutated
  /\ UNCHANGED <<
       iconsReady,
       privacyDisclosed,
       manifestNarrow,
       built,
       packaged,
       verified,
       ciUploaded
     >>

UploadCiArtifacts ==
  /\ ~ciUploaded
  /\ \A t \in Targets : packaged[t] /\ verified[t]
  /\ ciUploaded' = TRUE
  /\ UNCHANGED <<
       iconsReady,
       privacyDisclosed,
       manifestNarrow,
       built,
       packaged,
       verified,
       e2ePassed,
       prodManifestMutated
     >>

Done ==
  /\ ciUploaded
  /\ e2ePassed
  /\ privacyDisclosed
  /\ UNCHANGED vars

Next ==
  \/ GenerateIcons
  \/ PublishPrivacyDisclosures
  \/ PrepareFirefoxSource
  \/ RunLiveMv3E2E
  \/ UploadCiArtifacts
  \/ Done
  \/ \E t \in BinaryTargets : BuildBinaryTarget(t)
  \/ \E t \in Targets :
       \/ PackageTarget(t)
       \/ VerifyArchive(t)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ iconsReady \in BOOLEAN
  /\ privacyDisclosed \in BOOLEAN
  /\ manifestNarrow \in [BinaryTargets -> BOOLEAN]
  /\ built \in [Targets -> BOOLEAN]
  /\ packaged \in [Targets -> BOOLEAN]
  /\ verified \in [Targets -> BOOLEAN]
  /\ e2ePassed \in BOOLEAN
  /\ prodManifestMutated \in BOOLEAN
  /\ ciUploaded \in BOOLEAN

ProductionManifestStaysNarrow ==
  /\ ~prodManifestMutated
  /\ \A t \in BinaryTargets : built[t] => manifestNarrow[t]

PackageRequiresBuiltIcons ==
  \A t \in BinaryTargets :
    packaged[t] => (built[t] /\ iconsReady /\ manifestNarrow[t])

VerifiedRequiresPackaged ==
  \A t \in Targets : verified[t] => packaged[t]

CiUploadRequiresAllVerified ==
  ciUploaded => (\A t \in Targets : packaged[t] /\ verified[t])

E2ERequiresNarrowProductionBuild ==
  e2ePassed => (built["chrome"] /\ manifestNarrow["chrome"] /\ ~prodManifestMutated)

====
