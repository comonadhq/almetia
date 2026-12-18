import Darwin
import ExpoModulesCore
import Foundation

public final class AlmetiaAppGroupModule: Module {
  private static let defaultAppGroupId = "group.com.almetia.shared"
  private static let projectsSnapshotFile = "projects-snapshot.json"
  private static let recentProjectsFile = "recent-projects.json"
  private static let pendingCapturesDir = "pending-captures"
  private static let pendingMediaDir = "pending-media"
  private static let quarantineDir = "quarantine"

  public func definition() -> ModuleDefinition {
    Name("AlmetiaAppGroup")

    AsyncFunction("getContainerPath") { (appGroupId: String?) -> String? in
      let resolvedId = Self.resolveAppGroupId(appGroupId)
      return FileManager.default.containerURL(
        forSecurityApplicationGroupIdentifier: resolvedId
      )?.path
    }

    AsyncFunction("writeFileAtomic") {
      (appGroupId: String?, relativePath: String, contents: String) -> Bool in
      guard let destinationUrl = Self.resolveSafeUrl(
        appGroupId: appGroupId,
        relativePath: relativePath
      ) else {
        return false
      }
      return AlmetiaAppGroupPath.writeAtomic(contents: contents, to: destinationUrl)
    }

    AsyncFunction("readFile") {
      (appGroupId: String?, relativePath: String) -> String? in
      guard let fileUrl = Self.resolveSafeUrl(
        appGroupId: appGroupId,
        relativePath: relativePath
      ) else {
        return nil
      }
      return try? String(contentsOf: fileUrl, encoding: .utf8)
    }

    AsyncFunction("readFileBase64") {
      (appGroupId: String?, relativePath: String) -> String? in
      guard let fileUrl = Self.resolveSafeUrl(
        appGroupId: appGroupId,
        relativePath: relativePath
      ) else {
        return nil
      }
      guard let data = try? Data(contentsOf: fileUrl) else {
        return nil
      }
      return data.base64EncodedString()
    }

    AsyncFunction("listFiles") {
      (appGroupId: String?, relativeDir: String) -> [String] in
      guard let dirUrl = Self.resolveSafeUrl(
        appGroupId: appGroupId,
        relativePath: relativeDir
      ) else {
        return []
      }
      guard let entries = try? FileManager.default.contentsOfDirectory(
        at: dirUrl,
        includingPropertiesForKeys: [.isRegularFileKey],
        options: [.skipsHiddenFiles]
      ) else {
        return []
      }
      return entries
        .filter { url in
          let values = try? url.resourceValues(forKeys: [.isRegularFileKey])
          return values?.isRegularFile == true
        }
        .map { $0.lastPathComponent }
        .sorted()
    }

    AsyncFunction("deleteFile") {
      (appGroupId: String?, relativePath: String) -> Bool in
      guard let fileUrl = Self.resolveSafeUrl(
        appGroupId: appGroupId,
        relativePath: relativePath
      ) else {
        return false
      }
      return AlmetiaAppGroupPath.removeIgnoringMissing(at: fileUrl)
    }

    AsyncFunction("moveFileAtomic") {
      (appGroupId: String?, fromRelativePath: String, toRelativePath: String) -> Bool in
      guard
        let fromUrl = Self.resolveSafeUrl(
          appGroupId: appGroupId,
          relativePath: fromRelativePath
        ),
        let toUrl = Self.resolveSafeUrl(
          appGroupId: appGroupId,
          relativePath: toRelativePath
        )
      else {
        return false
      }
      let fm = FileManager.default
      guard fm.fileExists(atPath: fromUrl.path) else {
        return false
      }
      let parentDir = toUrl.deletingLastPathComponent()
      do {
        try fm.createDirectory(
          at: parentDir,
          withIntermediateDirectories: true,
          attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        )
      } catch {
        return false
      }
      return Darwin.rename(fromUrl.path, toUrl.path) == 0
    }

    AsyncFunction("wipeQueue") { (appGroupId: String?) -> Bool in
      guard let rootUrl = Self.resolveContainerUrl(appGroupId: appGroupId) else {
        return true
      }
      let targets = [
        rootUrl.appendingPathComponent(Self.projectsSnapshotFile, isDirectory: false),
        rootUrl.appendingPathComponent(Self.recentProjectsFile, isDirectory: false),
        rootUrl.appendingPathComponent(Self.pendingCapturesDir, isDirectory: true),
        rootUrl.appendingPathComponent(Self.pendingMediaDir, isDirectory: true),
        rootUrl.appendingPathComponent(Self.quarantineDir, isDirectory: true),
      ]
      var allCleared = true
      for target in targets {
        if !AlmetiaAppGroupPath.removeIgnoringMissing(at: target) {
          allCleared = false
        }
      }
      return allCleared
    }
  }

  private static func resolveAppGroupId(_ appGroupId: String?) -> String {
    let trimmed = appGroupId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return trimmed.isEmpty ? defaultAppGroupId : trimmed
  }

  private static func resolveContainerUrl(appGroupId: String?) -> URL? {
    FileManager.default.containerURL(
      forSecurityApplicationGroupIdentifier: resolveAppGroupId(appGroupId)
    )
  }

  private static func resolveSafeUrl(appGroupId: String?, relativePath: String) -> URL? {
    guard let containerUrl = resolveContainerUrl(appGroupId: appGroupId) else {
      return nil
    }
    return AlmetiaAppGroupPath.resolveSafeUrl(
      containerUrl: containerUrl,
      relativePath: relativePath
    )
  }
}
