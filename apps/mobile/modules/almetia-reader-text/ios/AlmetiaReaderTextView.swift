import ExpoModulesCore
import UIKit

private struct ReaderBlockStyle {
  let kind: String
  let level: Int
  let startOffset: Int
  let endOffset: Int
}

private struct ReaderHighlightSpan {
  let startOffset: Int
  let endOffset: Int
  let color: String
}

private struct ReaderMatchSpan {
  let startOffset: Int
  let endOffset: Int
  let active: Bool
}

public final class AlmetiaReaderTextView: ExpoView, UITextViewDelegate {
  let onSelectionChange = EventDispatcher()
  let onHighlightAction = EventDispatcher()
  let onScrollProgress = EventDispatcher()

  private let textView: UITextView = {
    let view = UITextView(frame: .zero)
    view.isEditable = false
    view.isSelectable = true
    view.isScrollEnabled = true
    view.alwaysBounceVertical = true
    view.backgroundColor = .clear
    view.adjustsFontForContentSizeCategory = true
    view.textContainer.lineFragmentPadding = 0
    view.textContainerInset = UIEdgeInsets(top: 16, left: 20, bottom: 120, right: 20)
    view.accessibilityIdentifier = "almetia-reader-native-text"
    return view
  }()

  private var plainText: String = ""
  private var blocks: [ReaderBlockStyle] = []
  private var highlights: [ReaderHighlightSpan] = []
  private var matches: [ReaderMatchSpan] = []
  private var fontSize: CGFloat = 17.0
  private var lineHeightMultiple: CGFloat = 1.65
  private var fontFamily: String = "serif"
  private var textColor: UIColor = UIColor(red: 0.09, green: 0.09, blue: 0.09, alpha: 1.0)
  private var mutedColor: UIColor = UIColor(red: 0.40, green: 0.40, blue: 0.40, alpha: 1.0)
  private var surfaceBackgroundColor: UIColor = .clear
  private var initialProgress: Double = 0.0
  private var pendingInitialProgressRestore: Bool = false
  private var lastScrollRequestId: Int = -1
  private var lastReportedProgress: Double = -1.0
  private var isRenderingText: Bool = false

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    textView.delegate = self
    addSubview(textView)
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    textView.frame = bounds
    applyPendingInitialProgressIfReady()
  }

  func setPlainText(_ value: String) {
    if plainText == value { return }
    plainText = value
    pendingInitialProgressRestore = true
    lastScrollRequestId = -1
    lastReportedProgress = initialProgress
    renderAttributedText(resetScroll: true)
    applyPendingInitialProgressIfReady()
  }

  func setInitialProgress(_ value: Double?) {
    let clamped = max(0.0, min(1.0, value ?? 0.0))
    if abs(clamped - initialProgress) < 0.0005 { return }
    initialProgress = clamped
    if pendingInitialProgressRestore {
      lastReportedProgress = clamped
      applyPendingInitialProgressIfReady()
    }
  }

  private func applyPendingInitialProgressIfReady() {
    guard pendingInitialProgressRestore, bounds.height > 1.0, !plainText.isEmpty else {
      return
    }
    isRenderingText = true
    textView.layoutIfNeeded()
    let scrollableHeight = max(0.0, textView.contentSize.height - textView.bounds.height)
    let targetY = scrollableHeight * CGFloat(initialProgress)
    textView.setContentOffset(CGPoint(x: 0.0, y: targetY), animated: false)
    lastReportedProgress = initialProgress
    pendingInitialProgressRestore = false
    isRenderingText = false
  }

  func setBlocks(_ rawBlocks: [[String: Any]]) {
    blocks = rawBlocks.compactMap { item in
      guard
        let kind = item["kind"] as? String,
        let start = Self.intValue(item["startOffset"]),
        let end = Self.intValue(item["endOffset"])
      else { return nil }
      let level = Self.intValue(item["level"]) ?? 2
      return ReaderBlockStyle(kind: kind, level: level, startOffset: start, endOffset: end)
    }
    renderAttributedText(resetScroll: false)
  }

  func setHighlights(_ rawHighlights: [[String: Any]]) {
    highlights = rawHighlights.compactMap { item in
      guard
        let start = Self.intValue(item["startOffset"]),
        let end = Self.intValue(item["endOffset"])
      else { return nil }
      let color = (item["color"] as? String) ?? "amber"
      return ReaderHighlightSpan(startOffset: start, endOffset: end, color: color)
    }
    renderAttributedText(resetScroll: false)
  }

  func setMatches(_ rawMatches: [[String: Any]]) {
    matches = rawMatches.compactMap { item in
      guard
        let start = Self.intValue(item["startOffset"]),
        let end = Self.intValue(item["endOffset"])
      else { return nil }
      let active = (item["active"] as? Bool) ?? false
      return ReaderMatchSpan(startOffset: start, endOffset: end, active: active)
    }
    renderAttributedText(resetScroll: false)
  }

  func setScrollRequest(_ raw: [String: Any]?) {
    guard
      let raw = raw,
      let offset = Self.intValue(raw["offset"]),
      let requestId = Self.intValue(raw["requestId"])
    else { return }
    if requestId == lastScrollRequestId { return }
    lastScrollRequestId = requestId
    let utf16Length = (plainText as NSString).length
    guard utf16Length > 0 else { return }
    pendingInitialProgressRestore = false
    let safeOffset = max(0, min(offset, utf16Length - 1))
    let range = NSRange(location: safeOffset, length: 1)
    textView.scrollRangeToVisible(range)
  }

  func setFontSize(_ value: Double) {
    let clamped = CGFloat(max(13.0, min(28.0, value)))
    if abs(clamped - fontSize) < 0.01 { return }
    fontSize = clamped
    renderAttributedText(resetScroll: false)
  }

  func setLineHeightMultiple(_ value: Double) {
    let clamped = CGFloat(max(1.2, min(2.2, value)))
    if abs(clamped - lineHeightMultiple) < 0.01 { return }
    lineHeightMultiple = clamped
    renderAttributedText(resetScroll: false)
  }

  func setFontFamily(_ value: String) {
    if fontFamily == value { return }
    fontFamily = value
    renderAttributedText(resetScroll: false)
  }

  func setTextColorHex(_ value: String) {
    if let parsed = Self.parseHexColor(value) {
      textColor = parsed
      renderAttributedText(resetScroll: false)
    }
  }

  func setMutedColorHex(_ value: String) {
    if let parsed = Self.parseHexColor(value) {
      mutedColor = parsed
      renderAttributedText(resetScroll: false)
    }
  }

  func setBackgroundColorHex(_ value: String) {
    if let parsed = Self.parseHexColor(value) {
      surfaceBackgroundColor = parsed
      backgroundColor = parsed
      textView.backgroundColor = parsed
    }
  }

  private func baseFont(size: CGFloat, weight: UIFont.Weight = .regular) -> UIFont {
    switch fontFamily {
    case "mono":
      return UIFont.monospacedSystemFont(ofSize: size, weight: weight)
    case "serif":
      if let descriptor = UIFont.systemFont(ofSize: size, weight: weight)
        .fontDescriptor.withDesign(.serif)
      {
        return UIFont(descriptor: descriptor, size: size)
      }
      return UIFont(name: "Georgia", size: size) ?? UIFont.systemFont(ofSize: size, weight: weight)
    default:
      return UIFont.systemFont(ofSize: size, weight: weight)
    }
  }

  private func renderAttributedText(resetScroll: Bool) {
    let previousOffset = textView.contentOffset
    let previousSelection = textView.selectedRange
    let nsString = plainText as NSString
    let totalLength = nsString.length

    let baseParagraph = NSMutableParagraphStyle()
    baseParagraph.lineHeightMultiple = lineHeightMultiple
    baseParagraph.paragraphSpacing = max(6.0, fontSize * 0.45)

    let attributed = NSMutableAttributedString(
      string: plainText,
      attributes: [
        .font: baseFont(size: fontSize, weight: .regular),
        .foregroundColor: textColor,
        .paragraphStyle: baseParagraph,
      ]
    )

    for block in blocks {
      guard let range = Self.clampedRange(start: block.startOffset, end: block.endOffset, maxLen: totalLength) else {
        continue
      }
      switch block.kind {
      case "heading":
        let scale: CGFloat
        switch block.level {
        case 1: scale = 1.48
        case 2: scale = 1.28
        case 3: scale = 1.14
        default: scale = 1.06
        }
        let headingParagraph = NSMutableParagraphStyle()
        headingParagraph.lineHeightMultiple = 1.25
        headingParagraph.paragraphSpacingBefore = fontSize * 0.6
        headingParagraph.paragraphSpacing = fontSize * 0.3
        attributed.addAttributes(
          [
            .font: baseFont(size: fontSize * scale, weight: .bold),
            .paragraphStyle: headingParagraph,
          ],
          range: range
        )
      case "blockquote":
        let quoteParagraph = NSMutableParagraphStyle()
        quoteParagraph.lineHeightMultiple = lineHeightMultiple
        quoteParagraph.firstLineHeadIndent = 14
        quoteParagraph.headIndent = 14
        quoteParagraph.paragraphSpacing = fontSize * 0.45
        attributed.addAttributes(
          [
            .foregroundColor: mutedColor,
            .paragraphStyle: quoteParagraph,
          ],
          range: range
        )
      case "code":
        let codeParagraph = NSMutableParagraphStyle()
        codeParagraph.lineHeightMultiple = 1.4
        codeParagraph.firstLineHeadIndent = 10
        codeParagraph.headIndent = 10
        attributed.addAttributes(
          [
            .font: UIFont.monospacedSystemFont(ofSize: max(12.0, fontSize * 0.86), weight: .regular),
            .backgroundColor: textColor.withAlphaComponent(0.06),
            .paragraphStyle: codeParagraph,
          ],
          range: range
        )
      case "list_item":
        let listParagraph = NSMutableParagraphStyle()
        listParagraph.lineHeightMultiple = lineHeightMultiple
        listParagraph.firstLineHeadIndent = 12
        listParagraph.headIndent = 12
        listParagraph.paragraphSpacing = fontSize * 0.35
        attributed.addAttributes([.paragraphStyle: listParagraph], range: range)
      default:
        break
      }
    }

    for span in highlights {
      guard let range = Self.clampedRange(start: span.startOffset, end: span.endOffset, maxLen: totalLength) else {
        continue
      }
      attributed.addAttribute(.backgroundColor, value: Self.highlightTintColor(span.color), range: range)
    }

    for match in matches {
      guard let range = Self.clampedRange(start: match.startOffset, end: match.endOffset, maxLen: totalLength) else {
        continue
      }
      let matchColor = match.active
        ? UIColor(red: 0.0, green: 0.46, blue: 0.96, alpha: 0.34)
        : UIColor(red: 0.0, green: 0.46, blue: 0.96, alpha: 0.16)
      attributed.addAttribute(.backgroundColor, value: matchColor, range: range)
    }

    isRenderingText = true
    textView.attributedText = attributed
    if resetScroll {
      textView.setContentOffset(.zero, animated: false)
    } else {
      let maxOffsetY = max(0.0, textView.contentSize.height - textView.bounds.height)
      textView.contentOffset = CGPoint(x: 0.0, y: min(previousOffset.y, maxOffsetY))
      if previousSelection.location + previousSelection.length <= totalLength {
        textView.selectedRange = previousSelection
      }
    }
    isRenderingText = false
  }

  public func textViewDidChangeSelection(_ textView: UITextView) {
    if isRenderingText { return }
    let range = textView.selectedRange
    let nsText = (textView.text ?? "") as NSString
    let utf16Length = nsText.length
    if range.location == NSNotFound || range.length == 0 || range.location + range.length > utf16Length {
      onSelectionChange([
        "startOffset": 0,
        "endOffset": 0,
        "exact": "",
      ])
      return
    }
    let exact = nsText.substring(with: range)
    onSelectionChange([
      "startOffset": range.location,
      "endOffset": range.location + range.length,
      "exact": exact,
    ])
  }

  public func textView(
    _ textView: UITextView,
    editMenuForTextIn range: NSRange,
    suggestedActions: [UIMenuElement]
  ) -> UIMenu? {
    let nsText = (textView.text ?? "") as NSString
    guard range.location != NSNotFound, range.length > 0, range.location + range.length <= nsText.length else {
      return UIMenu(children: suggestedActions)
    }
    let exact = nsText.substring(with: range)
    let startOffset = range.location
    let endOffset = range.location + range.length
    let highlightAction = UIAction(
      title: "Highlight",
      image: UIImage(systemName: "highlighter")
    ) { [weak self] _ in
      guard let self = self else { return }
      self.onHighlightAction([
        "startOffset": startOffset,
        "endOffset": endOffset,
        "exact": exact,
      ])
      textView.selectedRange = NSRange(location: endOffset, length: 0)
    }
    return UIMenu(children: [highlightAction] + suggestedActions)
  }

  public func scrollViewDidScroll(_ scrollView: UIScrollView) {
    if isRenderingText || pendingInitialProgressRestore { return }
    guard scrollView.isDragging || scrollView.isDecelerating || scrollView.isTracking else {
      return
    }
    let scrollableHeight = scrollView.contentSize.height - scrollView.bounds.height
    let rawProgress: Double
    if scrollableHeight <= 1.0 {
      rawProgress = (plainText as NSString).length > 0 ? 1.0 : 0.0
    } else {
      rawProgress = max(0.0, min(1.0, Double(scrollView.contentOffset.y / scrollableHeight)))
    }
    let rounded = (rawProgress * 1000.0).rounded() / 1000.0
    if lastReportedProgress < 0 || abs(rounded - lastReportedProgress) >= 0.01 || rounded == 0.0 || rounded == 1.0 {
      lastReportedProgress = rounded
      onScrollProgress(["progress": rounded])
    }
  }

  private static func clampedRange(start: Int, end: Int, maxLen: Int) -> NSRange? {
    let safeStart = max(0, min(start, maxLen))
    let safeEnd = max(safeStart, min(end, maxLen))
    let length = safeEnd - safeStart
    guard length > 0 else { return nil }
    return NSRange(location: safeStart, length: length)
  }

  private static func intValue(_ raw: Any?) -> Int? {
    if let value = raw as? Int { return value }
    if let value = raw as? NSNumber { return value.intValue }
    if let value = raw as? Double { return Int(value) }
    return nil
  }

  private static func highlightTintColor(_ name: String) -> UIColor {
    switch name {
    case "blue":
      return UIColor(red: 0.0, green: 0.44, blue: 0.95, alpha: 0.22)
    case "green":
      return UIColor(red: 0.18, green: 0.65, blue: 0.30, alpha: 0.22)
    case "pink":
      return UIColor(red: 0.88, green: 0.24, blue: 0.56, alpha: 0.22)
    default:
      return UIColor(red: 0.96, green: 0.72, blue: 0.12, alpha: 0.28)
    }
  }

  private static func parseHexColor(_ raw: String) -> UIColor? {
    let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "#", with: "")
    guard cleaned.count == 6, let rgb = UInt64(cleaned, radix: 16) else { return nil }
    let r = CGFloat((rgb & 0xFF0000) >> 16) / 255.0
    let g = CGFloat((rgb & 0x00FF00) >> 8) / 255.0
    let b = CGFloat(rgb & 0x0000FF) / 255.0
    return UIColor(red: r, green: g, blue: b, alpha: 1.0)
  }
}
