---- MODULE LegalPublishGate ----
EXTENDS Naturals

Pages == {"privacy", "terms"}

VARIABLES
  ownerApproved,
  draftBannerRemoved,
  disclosuresVerified,
  published

vars == <<
  ownerApproved,
  draftBannerRemoved,
  disclosuresVerified,
  published
>>

Init ==
  /\ ownerApproved = FALSE
  /\ draftBannerRemoved = [p \in Pages |-> FALSE]
  /\ disclosuresVerified = [p \in Pages |-> FALSE]
  /\ published = [p \in Pages |-> FALSE]

ApproveRelease ==
  /\ ~ownerApproved
  /\ ownerApproved' = TRUE
  /\ UNCHANGED <<draftBannerRemoved, disclosuresVerified, published>>

RemoveDraftBanner(p) ==
  /\ p \in Pages
  /\ ownerApproved
  /\ ~draftBannerRemoved[p]
  /\ draftBannerRemoved' = [draftBannerRemoved EXCEPT ![p] = TRUE]
  /\ UNCHANGED <<ownerApproved, disclosuresVerified, published>>

VerifyDisclosures(p) ==
  /\ p \in Pages
  /\ ~disclosuresVerified[p]
  /\ disclosuresVerified' = [disclosuresVerified EXCEPT ![p] = TRUE]
  /\ UNCHANGED <<ownerApproved, draftBannerRemoved, published>>

PublishPage(p) ==
  /\ p \in Pages
  /\ ownerApproved
  /\ draftBannerRemoved[p]
  /\ disclosuresVerified[p]
  /\ ~published[p]
  /\ published' = [published EXCEPT ![p] = TRUE]
  /\ UNCHANGED <<ownerApproved, draftBannerRemoved, disclosuresVerified>>

Done ==
  /\ \A p \in Pages : published[p]
  /\ UNCHANGED vars

Next ==
  \/ ApproveRelease
  \/ Done
  \/ \E p \in Pages :
       \/ RemoveDraftBanner(p)
       \/ VerifyDisclosures(p)
       \/ PublishPage(p)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ ownerApproved \in BOOLEAN
  /\ draftBannerRemoved \in [Pages -> BOOLEAN]
  /\ disclosuresVerified \in [Pages -> BOOLEAN]
  /\ published \in [Pages -> BOOLEAN]

DraftRemovalRequiresOwnerApproval ==
  \A p \in Pages : draftBannerRemoved[p] => ownerApproved

PublishRequiresNoDraftBanner ==
  \A p \in Pages : published[p] => (ownerApproved /\ draftBannerRemoved[p])

PublishRequiresVerifiedDisclosures ==
  \A p \in Pages : published[p] => disclosuresVerified[p]

====
