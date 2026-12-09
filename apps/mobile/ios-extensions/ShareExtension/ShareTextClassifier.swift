import Foundation

enum SharedTextClassification: Equatable {
  case empty
  case url(url: String, title: String?)
  case passage(text: String, sourceUrl: String?)
}

private let maxTitleLineUtf16Count = 140
private let sharedWhitespaceSet = CharacterSet.whitespacesAndNewlines.union(
  CharacterSet(charactersIn: "\u{FEFF}")
)
private let trailingUrlPunctuation: Set<Character> = [".", ",", ";", ":", "!", "?", "'", "\""]
private let sentenceTerminators: Set<Character> = [".", "!", "?"]

private func trimSharedWhitespace(_ value: String) -> String {
  value.trimmingCharacters(in: sharedWhitespaceSet)
}

private func hasValidAuthorityPort(_ normalizedUrl: String) -> Bool {
  let afterScheme = normalizedUrl.hasPrefix("https://")
    ? String(normalizedUrl.dropFirst(8))
    : String(normalizedUrl.dropFirst(7))
  let authority: String
  if let endIdx = afterScheme.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) {
    authority = String(afterScheme[..<endIdx])
  } else {
    authority = afterScheme
  }
  let hostPort: String
  if let atIdx = authority.lastIndex(of: "@") {
    hostPort = String(authority[authority.index(after: atIdx)...])
  } else {
    hostPort = authority
  }
  var portText: String? = nil
  if hostPort.hasPrefix("[") {
    guard let closeIdx = hostPort.firstIndex(of: "]") else {
      return false
    }
    let afterBracket = hostPort.index(after: closeIdx)
    if afterBracket < hostPort.endIndex {
      guard hostPort[afterBracket] == ":" else {
        return false
      }
      portText = String(hostPort[hostPort.index(after: afterBracket)...])
    }
  } else if let colonIdx = hostPort.firstIndex(of: ":") {
    portText = String(hostPort[hostPort.index(after: colonIdx)...])
  }
  guard let rawPort = portText, !rawPort.isEmpty else {
    return true
  }
  guard rawPort.count <= 5,
        rawPort.unicodeScalars.allSatisfy({ $0.value >= 48 && $0.value <= 57 }),
        let port = Int(rawPort),
        port >= 1 && port <= 65_535 else {
    return false
  }
  return true
}

private func normalizeHttpSchemePrefix(_ raw: String) -> String {
  let lower = raw.lowercased()
  if lower.hasPrefix("https://") {
    return "https://" + String(raw.dropFirst(8))
  }
  if lower.hasPrefix("http://") {
    return "http://" + String(raw.dropFirst(7))
  }
  return raw
}

private func isValidHttpHost(_ host: String) -> Bool {
  if host.isEmpty {
    return false
  }
  if host.lowercased() == "localhost" {
    return true
  }
  if host.hasPrefix("[") && host.hasSuffix("]") {
    return host.count > 2
  }
  return host.contains(".") && !host.hasPrefix(".") && !host.hasSuffix(".")
}

func parseBareHttpUrl(_ rawCandidate: String) -> String? {
  var candidate = trimSharedWhitespace(rawCandidate)
  if candidate.hasPrefix("<") && candidate.hasSuffix(">") && candidate.count >= 2 {
    candidate = trimSharedWhitespace(String(candidate.dropFirst().dropLast()))
  }
  if candidate.isEmpty || candidate.rangeOfCharacter(from: sharedWhitespaceSet) != nil {
    return nil
  }
  let lower = candidate.lowercased()
  guard lower.hasPrefix("http://") || lower.hasPrefix("https://") else {
    return nil
  }
  let normalized = normalizeHttpSchemePrefix(candidate)
  guard hasValidAuthorityPort(normalized) else {
    return nil
  }
  guard let components = URLComponents(string: normalized),
        let scheme = components.scheme?.lowercased(),
        scheme == "http" || scheme == "https",
        let host = components.host,
        isValidHttpHost(host) else {
    return nil
  }
  return normalized
}

private func countOccurrences(of target: Character, in text: String) -> Int {
  var count = 0
  for ch in text where ch == target {
    count += 1
  }
  return count
}

private func stripTrailingUrlPunctuation(_ token: String) -> String {
  var current = token
  while let last = current.last {
    if trailingUrlPunctuation.contains(last) {
      current.removeLast()
      continue
    }
    if last == ")" && countOccurrences(of: ")", in: current) > countOccurrences(of: "(", in: current) {
      current.removeLast()
      continue
    }
    if last == "]" && countOccurrences(of: "]", in: current) > countOccurrences(of: "[", in: current) {
      current.removeLast()
      continue
    }
    break
  }
  return current
}

func extractFirstHttpUrl(from text: String) -> String? {
  guard let regex = try? NSRegularExpression(
    pattern: "https?://[^\\s\\u0085\\uFEFF<>\"]+",
    options: [.caseInsensitive]
  ) else {
    return nil
  }
  let nsText = text as NSString
  let matches = regex.matches(in: text, range: NSRange(location: 0, length: nsText.length))
  for match in matches {
    let token = nsText.substring(with: match.range)
    let cleaned = stripTrailingUrlPunctuation(token)
    if let valid = parseBareHttpUrl(cleaned) {
      return valid
    }
  }
  return nil
}

func classifySharedText(_ rawText: String) -> SharedTextClassification {
  let trimmed = trimSharedWhitespace(rawText)
  if trimmed.isEmpty {
    return .empty
  }

  if let directUrl = parseBareHttpUrl(trimmed) {
    return .url(url: directUrl, title: nil)
  }

  let normalizedLines = trimmed
    .replacingOccurrences(of: "\r\n", with: "\n")
    .components(separatedBy: "\n")
    .map { trimSharedWhitespace($0) }
    .filter { !$0.isEmpty }

  if normalizedLines.count == 2 {
    let firstLine = normalizedLines[0]
    let secondLine = normalizedLines[1]
    if let secondUrl = parseBareHttpUrl(secondLine),
       firstLine.utf16.count <= maxTitleLineUtf16Count,
       let lastChar = firstLine.last,
       !sentenceTerminators.contains(lastChar),
       extractFirstHttpUrl(from: firstLine) == nil {
      return .url(url: secondUrl, title: firstLine)
    }
  }

  return .passage(text: trimmed, sourceUrl: extractFirstHttpUrl(from: trimmed))
}
