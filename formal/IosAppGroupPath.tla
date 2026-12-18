---- MODULE IosAppGroupPath ----

VARIABLES
  rootAlias,
  attemptedKind,
  resolved,
  snapshotOnDisk,
  syncStatus,
  recentsRead,
  shareExtensionAuth

vars == <<
  rootAlias,
  attemptedKind,
  resolved,
  snapshotOnDisk,
  syncStatus,
  recentsRead,
  shareExtensionAuth
>>

RootAliases == {"private_var", "var_symlink"}
ValidKinds == {"valid_missing", "valid_existing"}
UnsafeKinds == {"traversal", "symlink_file", "symlink_dir_missing_child"}
AllKinds == {"none"} \cup ValidKinds \cup UnsafeKinds

TypeOK ==
  /\ rootAlias \in RootAliases
  /\ attemptedKind \in AllKinds
  /\ resolved \in {"none", "canonical_inside"}
  /\ snapshotOnDisk \in BOOLEAN
  /\ syncStatus \in {"idle", "written", "cleared", "unavailable"}
  /\ recentsRead \in BOOLEAN
  /\ shareExtensionAuth \in {"signed_out", "signed_in"}

Init ==
  /\ rootAlias = "private_var"
  /\ attemptedKind = "none"
  /\ resolved = "none"
  /\ snapshotOnDisk = FALSE
  /\ syncStatus = "idle"
  /\ recentsRead = FALSE
  /\ shareExtensionAuth = "signed_out"

ResolveValidTarget(alias, kind) ==
  /\ alias \in RootAliases
  /\ kind \in ValidKinds
  /\ rootAlias' = alias
  /\ attemptedKind' = kind
  /\ resolved' = "canonical_inside"
  /\ UNCHANGED <<snapshotOnDisk, syncStatus, recentsRead, shareExtensionAuth>>

ResolveUnsafeTarget(alias, kind) ==
  /\ alias \in RootAliases
  /\ kind \in UnsafeKinds
  /\ rootAlias' = alias
  /\ attemptedKind' = kind
  /\ resolved' = "none"
  /\ UNCHANGED <<snapshotOnDisk, syncStatus, recentsRead, shareExtensionAuth>>

SyncSnapshotWriteOk ==
  /\ attemptedKind \in ValidKinds
  /\ resolved = "canonical_inside"
  /\ snapshotOnDisk' = TRUE
  /\ syncStatus' = "written"
  /\ recentsRead' = TRUE
  /\ shareExtensionAuth' = "signed_in"
  /\ UNCHANGED <<rootAlias, attemptedKind, resolved>>

SyncSnapshotWriteFailed ==
  /\ syncStatus' = "unavailable"
  /\ recentsRead' = FALSE
  /\ UNCHANGED <<rootAlias, attemptedKind, resolved, snapshotOnDisk, shareExtensionAuth>>

SyncSnapshotClearOk ==
  /\ snapshotOnDisk' = FALSE
  /\ syncStatus' = "cleared"
  /\ recentsRead' = FALSE
  /\ shareExtensionAuth' = "signed_out"
  /\ UNCHANGED <<rootAlias, attemptedKind, resolved>>

SyncSnapshotClearFailed ==
  /\ syncStatus' = "unavailable"
  /\ recentsRead' = FALSE
  /\ UNCHANGED <<rootAlias, attemptedKind, resolved, snapshotOnDisk, shareExtensionAuth>>

Next ==
  \/ \E alias \in RootAliases, kind \in ValidKinds : ResolveValidTarget(alias, kind)
  \/ \E alias \in RootAliases, kind \in UnsafeKinds : ResolveUnsafeTarget(alias, kind)
  \/ SyncSnapshotWriteOk
  \/ SyncSnapshotWriteFailed
  \/ SyncSnapshotClearOk
  \/ SyncSnapshotClearFailed

Spec == Init /\ [][Next]_vars

ValidPathsAlwaysResolve ==
  attemptedKind \in ValidKinds => resolved = "canonical_inside"

UnsafePathsNeverResolve ==
  attemptedKind \in UnsafeKinds => resolved = "none"

WrittenImpliesSnapshotOnDisk ==
  syncStatus = "written" => snapshotOnDisk

ClearedImpliesNoSnapshot ==
  syncStatus = "cleared" => ~snapshotOnDisk

UnavailableNeverReadsRecents ==
  syncStatus = "unavailable" => ~recentsRead

ShareExtensionReflectsDisk ==
  (shareExtensionAuth = "signed_in") <=> snapshotOnDisk

====
