---- MODULE Issue96PublicRelease ----
EXTENDS Naturals

VARIABLES
  hasAgplLicense,
  secretsVerifiedClean,
  repoOwnerUpdated,
  published

vars == <<hasAgplLicense, secretsVerifiedClean, repoOwnerUpdated, published>>

Init ==
  /\ hasAgplLicense \in BOOLEAN
  /\ secretsVerifiedClean \in BOOLEAN
  /\ repoOwnerUpdated \in BOOLEAN
  /\ published = FALSE

PrepareLicense ==
  /\ hasAgplLicense = FALSE
  /\ hasAgplLicense' = TRUE
  /\ UNCHANGED <<secretsVerifiedClean, repoOwnerUpdated, published>>

VerifySecrets ==
  /\ secretsVerifiedClean = FALSE
  /\ secretsVerifiedClean' = TRUE
  /\ UNCHANGED <<hasAgplLicense, repoOwnerUpdated, published>>

UpdateRepoOwner ==
  /\ repoOwnerUpdated = FALSE
  /\ repoOwnerUpdated' = TRUE
  /\ UNCHANGED <<hasAgplLicense, secretsVerifiedClean, published>>

PublishRepo ==
  /\ published = FALSE
  /\ hasAgplLicense = TRUE
  /\ secretsVerifiedClean = TRUE
  /\ repoOwnerUpdated = TRUE
  /\ published' = TRUE
  /\ UNCHANGED <<hasAgplLicense, secretsVerifiedClean, repoOwnerUpdated>>

Done ==
  /\ published = TRUE
  /\ UNCHANGED vars

Next ==
  \/ PrepareLicense
  \/ VerifySecrets
  \/ UpdateRepoOwner
  \/ PublishRepo
  \/ Done

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(PrepareLicense)
  /\ WF_vars(VerifySecrets)
  /\ WF_vars(UpdateRepoOwner)
  /\ WF_vars(PublishRepo)

TypeOK ==
  /\ hasAgplLicense \in BOOLEAN
  /\ secretsVerifiedClean \in BOOLEAN
  /\ repoOwnerUpdated \in BOOLEAN
  /\ published \in BOOLEAN

NoPublicWithoutLicenseAndAudit ==
  published => (hasAgplLicense /\ secretsVerifiedClean /\ repoOwnerUpdated)

EventuallyPublished ==
  <>[] published

====
