---- MODULE CiCaches ----
EXTENDS Naturals

CacheStates == {"cold", "seeded", "warm"}

VARIABLES
  cacheState,
  usesSecrets,
  proofFullBlobs,
  verified

vars == <<cacheState, usesSecrets, proofFullBlobs, verified>>

Init ==
  /\ cacheState = "cold"
  /\ usesSecrets = FALSE
  /\ proofFullBlobs = TRUE
  /\ verified = FALSE

SeedCache ==
  /\ cacheState = "cold"
  /\ usesSecrets = FALSE
  /\ cacheState' = "seeded"
  /\ UNCHANGED <<usesSecrets, proofFullBlobs, verified>>

RestoreCache ==
  /\ cacheState = "seeded"
  /\ usesSecrets = FALSE
  /\ cacheState' = "warm"
  /\ UNCHANGED <<usesSecrets, proofFullBlobs, verified>>

VerifyCachedRun ==
  /\ cacheState = "warm"
  /\ usesSecrets = FALSE
  /\ proofFullBlobs = TRUE
  /\ verified' = TRUE
  /\ UNCHANGED <<cacheState, usesSecrets, proofFullBlobs>>

Done ==
  /\ verified = TRUE
  /\ UNCHANGED vars

Next ==
  \/ SeedCache
  \/ RestoreCache
  \/ VerifyCachedRun
  \/ Done

ProgressAction ==
  \/ SeedCache
  \/ RestoreCache
  \/ VerifyCachedRun

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ cacheState \in CacheStates
  /\ usesSecrets \in BOOLEAN
  /\ proofFullBlobs \in BOOLEAN
  /\ verified \in BOOLEAN

CachedRunIsSecretFreeAndProofSafe ==
  verified => (cacheState = "warm" /\ ~usesSecrets /\ proofFullBlobs)

EventuallyVerified ==
  <>[] verified

====
