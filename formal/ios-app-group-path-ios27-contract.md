# iOS App Group Path Canonicalization and iOS 27.0 Target

## Criteria

- [criterion:AG-PATH-1] `AlmetiaAppGroupPath.resolveSafeUrl` canonicalizes the App Group container root with `Darwin.realpath`, rejects invalid path segments and symlink segments with `Darwin.lstat`, and resolves both non-existent and existing targets identically across `/private/var` and `/var` container roots.
- [criterion:AG-PATH-2] `syncProjectsSnapshot` returns `{ status: "unavailable" }` and skips reading `recent-projects.json` when `writeFileAtomic` returns `false`, and returns `{ status: "unavailable" }` when `deleteFile` returns `false` on clear.
- [criterion:IOS-TARGET-1] `apps/mobile/app.json`, `with-almetia-share-extension.cjs`, `AlmetiaAppGroup.podspec`, and `AlmetiaReaderText.podspec` set and propagate iOS deployment target `27.0` across `Almetia`, `ShareExtension`, `ExpoWidgetsTarget`, and `Podfile.properties.json`.
