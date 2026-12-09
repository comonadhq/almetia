import Foundation

enum SharedTextClassification: Equatable {
  case empty
  case url(url: String, title: String?)
  case passage(text: String, sourceUrl: String?)
}

private let maxTitleLineUtf16Count = 140

private func isSharedWhitespaceScalar(_ cp: UInt32) -> Bool {
  if cp >= 0x0009 && cp <= 0x000D { return true }
  if cp == 0x0020 || cp == 0x0085 || cp == 0x00A0 || cp == 0x1680 { return true }
  if cp >= 0x2000 && cp <= 0x200B { return true }
  return cp == 0x2028
    || cp == 0x2029
    || cp == 0x202F
    || cp == 0x205F
    || cp == 0x3000
    || cp == 0xFEFF
}

private func isAsciiDigit(_ cp: UInt32) -> Bool {
  cp >= 0x30 && cp <= 0x39
}

private func isAsciiHex(_ cp: UInt32) -> Bool {
  isAsciiDigit(cp) || (cp >= 0x41 && cp <= 0x46) || (cp >= 0x61 && cp <= 0x66)
}

private func isTokenStopScalar(_ cp: UInt32) -> Bool {
  isSharedWhitespaceScalar(cp)
    || cp <= 0x1F
    || cp == 0x7F
    || cp == 0x3C
    || cp == 0x3E
    || cp == 0x22
}

private func isForbiddenUrlScalar(_ cp: UInt32) -> Bool {
  isTokenStopScalar(cp) || cp == 0x5C
}

private func isTrailingUrlPunctuationScalar(_ cp: UInt32) -> Bool {
  cp == 0x2E
    || cp == 0x2C
    || cp == 0x3B
    || cp == 0x3A
    || cp == 0x21
    || cp == 0x3F
    || cp == 0x27
    || cp == 0x22
}

private func isSentenceTerminatorScalar(_ cp: UInt32) -> Bool {
  cp == 0x2E || cp == 0x21 || cp == 0x3F
}

private func trimSharedWhitespace(_ value: String) -> String {
  let scalars = value.unicodeScalars
  var start = scalars.startIndex
  var end = scalars.endIndex
  while start < end && isSharedWhitespaceScalar(scalars[start].value) {
    start = scalars.index(after: start)
  }
  while end > start {
    let prev = scalars.index(before: end)
    if isSharedWhitespaceScalar(scalars[prev].value) {
      end = prev
    } else {
      break
    }
  }
  return String(scalars[start..<end])
}

private func asciiLower(_ value: String) -> String {
  var result = String.UnicodeScalarView()
  result.reserveCapacity(value.unicodeScalars.count)
  for scalar in value.unicodeScalars {
    if scalar.value >= 0x41 && scalar.value <= 0x5A,
       let lowered = UnicodeScalar(scalar.value + 0x20) {
      result.append(lowered)
    } else {
      result.append(scalar)
    }
  }
  return String(result)
}

private func matchHttpSchemePrefixLength(_ scalars: [UnicodeScalar], at offset: Int) -> Int {
  let remaining = scalars.count - offset
  if remaining < 7 { return 0 }
  let c0 = scalars[offset].value | 0x20
  let c1 = scalars[offset + 1].value | 0x20
  let c2 = scalars[offset + 2].value | 0x20
  let c3 = scalars[offset + 3].value | 0x20
  if c0 != 0x68 || c1 != 0x74 || c2 != 0x74 || c3 != 0x70 {
    return 0
  }
  if remaining >= 8,
     (scalars[offset + 4].value | 0x20) == 0x73,
     scalars[offset + 5].value == 0x3A,
     scalars[offset + 6].value == 0x2F,
     scalars[offset + 7].value == 0x2F {
    return 8
  }
  if scalars[offset + 4].value == 0x3A,
     scalars[offset + 5].value == 0x2F,
     scalars[offset + 6].value == 0x2F {
    return 7
  }
  return 0
}

private func isAllAsciiDigits(_ value: String) -> Bool {
  if value.isEmpty { return false }
  return value.unicodeScalars.allSatisfy { isAsciiDigit($0.value) }
}

private func isValidPort(_ portText: String?) -> Bool {
  guard let rawPort = portText, !rawPort.isEmpty else {
    return true
  }
  guard isAllAsciiDigits(rawPort) else {
    return false
  }
  let stripped = String(rawPort.unicodeScalars.drop(while: { $0.value == 0x30 }))
  guard !stripped.isEmpty, stripped.count <= 5,
        let port = Int(stripped),
        port >= 1 && port <= 65_535 else {
    return false
  }
  return true
}

private func isValidIpv4(_ host: String) -> Bool {
  let parts = host.components(separatedBy: ".")
  guard parts.count == 4 else { return false }
  for part in parts {
    if part.isEmpty || part.count > 3 || !isAllAsciiDigits(part) {
      return false
    }
    if part.count > 1 && part.unicodeScalars.first?.value == 0x30 {
      return false
    }
    guard let octet = Int(part), octet >= 0 && octet <= 255 else {
      return false
    }
  }
  return true
}

private func countIpv6SideGroups(_ side: String, allowTrailingIpv4: Bool) -> Int? {
  if side.isEmpty { return 0 }
  let segments = side.components(separatedBy: ":")
  var groups = 0
  for (index, segment) in segments.enumerated() {
    if segment.isEmpty { return nil }
    if allowTrailingIpv4 && index == segments.count - 1 && segment.contains(".") {
      guard isValidIpv4(segment) else { return nil }
      groups += 2
      continue
    }
    if segment.unicodeScalars.count > 4 { return nil }
    guard segment.unicodeScalars.allSatisfy({ isAsciiHex($0.value) }) else {
      return nil
    }
    groups += 1
  }
  return groups
}

private func isValidIpv6(_ inner: String) -> Bool {
  if inner.isEmpty { return false }
  let parts = inner.components(separatedBy: "::")
  if parts.count > 2 { return false }
  if parts.count == 2 {
    guard let left = countIpv6SideGroups(parts[0], allowTrailingIpv4: false),
          let right = countIpv6SideGroups(parts[1], allowTrailingIpv4: true) else {
      return false
    }
    return left + right <= 7
  }
  return countIpv6SideGroups(parts[0], allowTrailingIpv4: true) == 8
}

private func isValidDomainOrIpv4Host(_ host: String) -> Bool {
  if host.isEmpty { return false }
  let lower = asciiLower(host)
  if lower == "localhost" { return true }
  if lower.hasPrefix(".") || lower.hasSuffix(".") { return false }
  let labels = lower.components(separatedBy: ".")
  if labels.count < 2 { return false }
  for label in labels {
    if label.isEmpty { return false }
  }
  if let lastLabel = labels.last, isAllAsciiDigits(lastLabel) {
    return isValidIpv4(lower)
  }
  for label in labels {
    if label.hasPrefix("-") || label.hasSuffix("-") {
      return false
    }
    for scalar in label.unicodeScalars {
      let cp = scalar.value
      let allowed =
        (cp >= 0x61 && cp <= 0x7A)
        || isAsciiDigit(cp)
        || cp == 0x2D
        || cp == 0x5F
        || (cp >= 0xA0 && !isSharedWhitespaceScalar(cp))
      if !allowed { return false }
    }
  }
  return true
}

func parseBareHttpUrl(_ rawCandidate: String) -> String? {
  var candidate = trimSharedWhitespace(rawCandidate)
  if candidate.unicodeScalars.count >= 2,
     candidate.unicodeScalars.first?.value == 0x3C,
     candidate.unicodeScalars.last?.value == 0x3E {
    let inner = candidate.unicodeScalars.dropFirst().dropLast()
    candidate = trimSharedWhitespace(String(inner))
  }
  if candidate.isEmpty {
    return nil
  }
  let scalars = Array(candidate.unicodeScalars)
  for scalar in scalars {
    if isForbiddenUrlScalar(scalar.value) {
      return nil
    }
  }
  let schemeLen = matchHttpSchemePrefixLength(scalars, at: 0)
  guard schemeLen > 0 else {
    return nil
  }
  let rest = String(String.UnicodeScalarView(scalars[schemeLen...]))
  let normalized = (schemeLen == 8 ? "https://" : "http://") + rest

  let authority: String
  if let endIdx = rest.unicodeScalars.firstIndex(where: {
    $0.value == 0x2F || $0.value == 0x3F || $0.value == 0x23
  }) {
    authority = String(rest.unicodeScalars[..<endIdx])
  } else {
    authority = rest
  }
  if authority.isEmpty {
    return nil
  }

  let hostPort: String
  if let atIdx = authority.unicodeScalars.lastIndex(of: UnicodeScalar(0x40)) {
    let userinfo = String(authority.unicodeScalars[..<atIdx])
    if userinfo.unicodeScalars.contains(where: {
      $0.value == 0x40 || $0.value == 0x5B || $0.value == 0x5D
    }) {
      return nil
    }
    hostPort = String(authority.unicodeScalars[authority.unicodeScalars.index(after: atIdx)...])
  } else {
    hostPort = authority
  }
  if hostPort.isEmpty {
    return nil
  }

  if hostPort.unicodeScalars.first?.value == 0x5B {
    guard let closeIdx = hostPort.unicodeScalars.firstIndex(of: UnicodeScalar(0x5D)) else {
      return nil
    }
    let startInner = hostPort.unicodeScalars.index(after: hostPort.unicodeScalars.startIndex)
    let ipv6Inner = String(hostPort.unicodeScalars[startInner..<closeIdx])
    guard isValidIpv6(ipv6Inner) else {
      return nil
    }
    let afterBracket = hostPort.unicodeScalars.index(after: closeIdx)
    if afterBracket < hostPort.unicodeScalars.endIndex {
      guard hostPort.unicodeScalars[afterBracket].value == 0x3A else {
        return nil
      }
      let portText = String(hostPort.unicodeScalars[hostPort.unicodeScalars.index(after: afterBracket)...])
      guard isValidPort(portText) else {
        return nil
      }
    }
    return normalized
  }

  if hostPort.unicodeScalars.contains(where: { $0.value == 0x5B || $0.value == 0x5D }) {
    return nil
  }
  let host: String
  let portText: String?
  if let colonIdx = hostPort.unicodeScalars.firstIndex(of: UnicodeScalar(0x3A)) {
    host = String(hostPort.unicodeScalars[..<colonIdx])
    portText = String(hostPort.unicodeScalars[hostPort.unicodeScalars.index(after: colonIdx)...])
  } else {
    host = hostPort
    portText = nil
  }
  guard isValidPort(portText), isValidDomainOrIpv4Host(host) else {
    return nil
  }
  return normalized
}

private func countScalar(_ scalars: [UnicodeScalar], target: UInt32) -> Int {
  var count = 0
  for scalar in scalars where scalar.value == target {
    count += 1
  }
  return count
}

private func stripTrailingUrlPunctuation(_ token: String) -> String {
  var scalars = Array(token.unicodeScalars)
  while let last = scalars.last {
    let v = last.value
    if isTrailingUrlPunctuationScalar(v) {
      scalars.removeLast()
      continue
    }
    if v == 0x29 && countScalar(scalars, target: 0x29) > countScalar(scalars, target: 0x28) {
      scalars.removeLast()
      continue
    }
    if v == 0x5D && countScalar(scalars, target: 0x5D) > countScalar(scalars, target: 0x5B) {
      scalars.removeLast()
      continue
    }
    break
  }
  return String(String.UnicodeScalarView(scalars))
}

func extractFirstHttpUrl(from text: String) -> String? {
  let scalars = Array(text.unicodeScalars)
  var i = 0
  while i < scalars.count {
    let schemeLen = matchHttpSchemePrefixLength(scalars, at: i)
    if schemeLen == 0 {
      i += 1
      continue
    }
    var end = i + schemeLen
    while end < scalars.count && !isTokenStopScalar(scalars[end].value) {
      end += 1
    }
    let token = String(String.UnicodeScalarView(scalars[i..<end]))
    let cleaned = stripTrailingUrlPunctuation(token)
    if let valid = parseBareHttpUrl(cleaned) {
      return valid
    }
    i = end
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
       let lastScalar = firstLine.unicodeScalars.last,
       !isSentenceTerminatorScalar(lastScalar.value),
       extractFirstHttpUrl(from: firstLine) == nil {
      return .url(url: secondUrl, title: firstLine)
    }
  }

  return .passage(text: trimmed, sourceUrl: extractFirstHttpUrl(from: trimmed))
}
