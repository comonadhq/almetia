import Darwin
import Foundation

internal enum AlmetiaAppGroupPath {
  internal static func resolveSafeUrl(
    containerUrl: URL,
    relativePath: String
  ) -> URL? {
    let normalized = relativePath.trimmingCharacters(in: .whitespacesAndNewlines)
    guard
      !normalized.isEmpty,
      !normalized.hasPrefix("/"),
      !normalized.hasSuffix("/"),
      !normalized.contains("\\"),
      !normalized.contains("\0")
    else {
      return nil
    }

    let segments = normalized.split(separator: "/", omittingEmptySubsequences: false)
    guard !segments.isEmpty else {
      return nil
    }
    for segment in segments {
      if segment.isEmpty || segment == "." || segment == ".." {
        return nil
      }
    }

    guard let rawRealRoot = Darwin.realpath(containerUrl.path, nil) else {
      return nil
    }
    defer { Darwin.free(rawRealRoot) }
    let canonicalRootPath = String(cString: rawRealRoot)
    guard !canonicalRootPath.isEmpty else {
      return nil
    }

    var candidate = URL(fileURLWithPath: canonicalRootPath, isDirectory: true)
    var stopLstat = false
    for (index, segment) in segments.enumerated() {
      let isLast = index == segments.count - 1
      candidate = candidate.appendingPathComponent(String(segment), isDirectory: !isLast)
      if !stopLstat {
        var st = Darwin.stat()
        if Darwin.lstat(candidate.path, &st) == 0 {
          if (st.st_mode & Darwin.S_IFMT) == Darwin.S_IFLNK {
            return nil
          }
        } else if errno == ENOENT {
          stopLstat = true
        } else {
          return nil
        }
      }
    }

    let prefix = canonicalRootPath.hasSuffix("/") ? canonicalRootPath : canonicalRootPath + "/"
    guard candidate.path.hasPrefix(prefix) else {
      return nil
    }
    return candidate
  }

  internal static func writeAtomic(contents: String, to destinationUrl: URL) -> Bool {
    let fm = FileManager.default
    let parentDir = destinationUrl.deletingLastPathComponent()
    do {
      try fm.createDirectory(
        at: parentDir,
        withIntermediateDirectories: true,
        attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
      )
    } catch {
      return false
    }

    let tmpName = "\(destinationUrl.lastPathComponent).\(UUID().uuidString).tmp"
    let tmpUrl = parentDir.appendingPathComponent(tmpName, isDirectory: false)
    guard let data = contents.data(using: .utf8) else {
      return false
    }

    do {
      try data.write(to: tmpUrl, options: [.completeFileProtectionUntilFirstUserAuthentication])
    } catch {
      _ = removeIgnoringMissing(at: tmpUrl)
      return false
    }

    if Darwin.rename(tmpUrl.path, destinationUrl.path) != 0 {
      _ = removeIgnoringMissing(at: tmpUrl)
      return false
    }
    return true
  }

  internal static func removeIgnoringMissing(at url: URL) -> Bool {
    let fm = FileManager.default
    do {
      try fm.removeItem(at: url)
      return true
    } catch let error as NSError {
      if error.domain == NSCocoaErrorDomain && error.code == NSFileNoSuchFileError {
        return true
      }
      if error.domain == NSPOSIXErrorDomain && error.code == Int(ENOENT) {
        return true
      }
      return false
    }
  }
}
