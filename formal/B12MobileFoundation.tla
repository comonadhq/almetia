---- MODULE B12MobileFoundation ----
EXTENDS Naturals

Outputs == {"css", "reactNative", "swift"}

VARIABLES
  tokensGenerated,
  tokensHashMatched,
  swiftUiIsolated,
  androidBundled,
  appleNonceHashed,
  appleSignedIn,
  releaseReady

vars == <<
  tokensGenerated,
  tokensHashMatched,
  swiftUiIsolated,
  androidBundled,
  appleNonceHashed,
  appleSignedIn,
  releaseReady
>>

Init ==
  /\ tokensGenerated = [o \in Outputs |-> FALSE]
  /\ tokensHashMatched = [o \in Outputs |-> FALSE]
  /\ swiftUiIsolated = FALSE
  /\ androidBundled = FALSE
  /\ appleNonceHashed = FALSE
  /\ appleSignedIn = FALSE
  /\ releaseReady = FALSE

GenerateTokenOutput(o) ==
  /\ o \in Outputs
  /\ ~tokensGenerated[o]
  /\ tokensGenerated' = [tokensGenerated EXCEPT ![o] = TRUE]
  /\ tokensHashMatched' = [tokensHashMatched EXCEPT ![o] = TRUE]
  /\ UNCHANGED <<
       swiftUiIsolated,
       androidBundled,
       appleNonceHashed,
       appleSignedIn,
       releaseReady
     >>

IsolateSwiftUiToIos ==
  /\ ~swiftUiIsolated
  /\ swiftUiIsolated' = TRUE
  /\ UNCHANGED <<
       tokensGenerated,
       tokensHashMatched,
       androidBundled,
       appleNonceHashed,
       appleSignedIn,
       releaseReady
     >>

BundleAndroid ==
  /\ tokensGenerated["reactNative"]
  /\ swiftUiIsolated
  /\ ~androidBundled
  /\ androidBundled' = TRUE
  /\ UNCHANGED <<
       tokensGenerated,
       tokensHashMatched,
       swiftUiIsolated,
       appleNonceHashed,
       appleSignedIn,
       releaseReady
     >>

PrepareAppleNonce ==
  /\ ~appleNonceHashed
  /\ appleNonceHashed' = TRUE
  /\ UNCHANGED <<
       tokensGenerated,
       tokensHashMatched,
       swiftUiIsolated,
       androidBundled,
       appleSignedIn,
       releaseReady
     >>

CompleteAppleSignIn ==
  /\ appleNonceHashed
  /\ ~appleSignedIn
  /\ appleSignedIn' = TRUE
  /\ UNCHANGED <<
       tokensGenerated,
       tokensHashMatched,
       swiftUiIsolated,
       androidBundled,
       appleNonceHashed,
       releaseReady
     >>

MarkReleaseReady ==
  /\ ~releaseReady
  /\ \A o \in Outputs : tokensGenerated[o] /\ tokensHashMatched[o]
  /\ swiftUiIsolated
  /\ androidBundled
  /\ appleSignedIn
  /\ releaseReady' = TRUE
  /\ UNCHANGED <<
       tokensGenerated,
       tokensHashMatched,
       swiftUiIsolated,
       androidBundled,
       appleNonceHashed,
       appleSignedIn
     >>

Done ==
  /\ releaseReady
  /\ UNCHANGED vars

Next ==
  \/ IsolateSwiftUiToIos
  \/ BundleAndroid
  \/ PrepareAppleNonce
  \/ CompleteAppleSignIn
  \/ MarkReleaseReady
  \/ Done
  \/ \E o \in Outputs : GenerateTokenOutput(o)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ tokensGenerated \in [Outputs -> BOOLEAN]
  /\ tokensHashMatched \in [Outputs -> BOOLEAN]
  /\ swiftUiIsolated \in BOOLEAN
  /\ androidBundled \in BOOLEAN
  /\ appleNonceHashed \in BOOLEAN
  /\ appleSignedIn \in BOOLEAN
  /\ releaseReady \in BOOLEAN

AndroidBundleRequiresSwiftUiIsolation ==
  androidBundled => swiftUiIsolated

AppleSignInRequiresHashedNonce ==
  appleSignedIn => appleNonceHashed

ReleaseRequiresMatchedTokens ==
  releaseReady => (\A o \in Outputs : tokensGenerated[o] /\ tokensHashMatched[o])

====
