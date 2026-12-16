import ExpoModulesCore
import UIKit

private struct ReaderBlockStyle: Equatable {
  let kind: String
  let level: Int
  let startOffset: Int
  let endOffset: Int
}

private struct ReaderHighlightSpan: Equatable {
  let id: String
  let startOffset: Int
  let endOffset: Int
  let color: String
}

private struct ReaderMatchSpan: Equatable {
  let startOffset: Int
  let endOffset: Int
  let active: Bool
}

private struct ReaderMediaSlot: Equatable {
  let id: String
  let mediaId: String
  let anchorOffset: Int
  let alt: String
  let placement: String
  let localPath: String?
  let width: Double?
  let height: Double?
  let state: String
}

private struct ReaderMediaReflowAnchor {
  let slotId: String
  let fraction: CGFloat
}

public final class AlmetiaReaderTextView: ExpoView, UITextViewDelegate, UIGestureRecognizerDelegate {
  let onSelectionChange = EventDispatcher()
  let onHighlightAction = EventDispatcher()
  let onScrollProgress = EventDispatcher()
  let onRetryMedia = EventDispatcher()
  let onHighlightTap = EventDispatcher()
  let onBackgroundTap = EventDispatcher()
  let onScrollJumpSettled = EventDispatcher()
  let onInitialProgressSettled = EventDispatcher()
  let onViewportProgressChange = EventDispatcher()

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
    view.layoutManager.allowsNonContiguousLayout = false
    view.accessibilityIdentifier = "almetia-reader-native-text"
    return view
  }()

  private var plainText: String = ""
  private var blocks: [ReaderBlockStyle] = []
  private var highlights: [ReaderHighlightSpan] = []
  private var matches: [ReaderMatchSpan] = []
  private var media: [ReaderMediaSlot] = []
  private var retryableMediaByNativeOffset: [Int: String] = [:]
  private var attachmentNativeOffsetsBySlotId: [String: Int] = [:]
  private var attachmentSlotIdByNativeOffset: [Int: String] = [:]
  private var attachmentMapper = ReaderAttachmentOffsetMapper(
    plainTextLength: 0,
    attachmentPlainOffsets: []
  )
  private var lastLayoutWidth: CGFloat = 0.0
  private var lastLayoutHeight: CGFloat = 0.0
  private var hadActiveSelectionAtTapStart: Bool = false
  private var fontSize: CGFloat = 17.0
  private var lineHeightMultiple: CGFloat = 1.65
  private var fontFamily: String = "serif"
  private var horizontalMargin: CGFloat = 20.0
  private var maxContentWidth: CGFloat? = 680.0
  private var lastContentSizeCategory: UIContentSizeCategory? = nil
  private var lastObservedScrollOffsetY: CGFloat = 0.0
  private var lastScrollDirection: String = "forward"
  private var textColor: UIColor = UIColor(red: 0.09, green: 0.09, blue: 0.09, alpha: 1.0)
  private var mutedColor: UIColor = UIColor(red: 0.40, green: 0.40, blue: 0.40, alpha: 1.0)
  private var surfaceBackgroundColor: UIColor = .clear
  private var scrollRestore = ReaderScrollRestoreState()
  private var pinnedMediaAnchor: ReaderMediaReflowAnchor? = nil
  private var isRenderingText: Bool = false

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    textView.delegate = self
    let retryTap = UITapGestureRecognizer(target: self, action: #selector(handleTextViewTap(_:)))
    retryTap.cancelsTouchesInView = false
    retryTap.delegate = self
    textView.addGestureRecognizer(retryTap)
    addSubview(textView)
  }

  public func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldReceive touch: UITouch
  ) -> Bool {
    hadActiveSelectionAtTapStart = textView.selectedRange.length > 0
    return true
  }

  public func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    return true
  }

  @objc private func handleTextViewTap(_ recognizer: UITapGestureRecognizer) {
    guard recognizer.state == .ended else {
      return
    }
    let rawLocation = recognizer.location(in: textView)
    var retryMediaId: String? = nil
    var tappedHighlight: (id: String, startOffset: Int, endOffset: Int)? = nil

    if textView.attributedText.length > 0 {
      var point = rawLocation
      point.x -= textView.textContainerInset.left
      point.y -= textView.textContainerInset.top
      let layoutManager = textView.layoutManager
      let textContainer = textView.textContainer
      var fraction: CGFloat = 0
      let glyphIndex = layoutManager.glyphIndex(
        for: point,
        in: textContainer,
        fractionOfDistanceThroughGlyph: &fraction
      )
      if glyphIndex < layoutManager.numberOfGlyphs {
        let glyphRect = layoutManager.boundingRect(
          forGlyphRange: NSRange(location: glyphIndex, length: 1),
          in: textContainer
        )
        if glyphRect.contains(point) {
          let charIndex = layoutManager.characterIndexForGlyph(at: glyphIndex)
          if let mediaId = retryableMediaByNativeOffset[charIndex] {
            retryMediaId = mediaId
          } else {
            let plainOffset = attachmentMapper.nativeOffsetToPlain(charIndex)
            if let match = highlights.first(where: { span in
              !span.id.isEmpty && plainOffset >= span.startOffset && plainOffset < span.endOffset
            }) {
              tappedHighlight = (id: match.id, startOffset: match.startOffset, endOffset: match.endOffset)
            }
          }
        }
      }
    }

    let hadSelection = hadActiveSelectionAtTapStart || textView.selectedRange.length > 0
    hadActiveSelectionAtTapStart = false
    let action = ReaderScrollRestoreState.resolveTapAction(
      hasActiveSelection: hadSelection,
      isDraggingOrDecelerating: textView.isDragging || textView.isDecelerating,
      retryMediaId: retryMediaId,
      tappedHighlight: tappedHighlight
    )
    switch action {
    case .none:
      break
    case let .retryMedia(mediaId):
      onRetryMedia(["mediaId": mediaId])
    case let .highlightTap(id, startOffset, endOffset):
      onHighlightTap([
        "highlightId": id,
        "startOffset": startOffset,
        "endOffset": endOffset,
      ])
    case .backgroundTap:
      onBackgroundTap([
        "x": Double(rawLocation.x),
        "y": Double(rawLocation.y),
      ])
    }
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    let widthChanged = bounds.width > 40.0 && abs(bounds.width - lastLayoutWidth) > 1.0
    let heightChanged =
      bounds.height > 40.0 && lastLayoutHeight > 40.0 && abs(bounds.height - lastLayoutHeight) > 1.0
    if widthChanged {
      let context = captureReflowContext()
      scrollRestore.beginReflow(anchorPlainOffset: context.livePlainOffset)
      isRenderingText = true
      textView.frame = bounds
      lastLayoutHeight = bounds.height
      isRenderingText = false
      renderAttributedText(resetScroll: false)
      _ = finishReflowContext(context)
    } else if heightChanged {
      let context = captureReflowContext()
      scrollRestore.beginReflow(anchorPlainOffset: context.livePlainOffset)
      isRenderingText = true
      textView.frame = bounds
      lastLayoutHeight = bounds.height
      isRenderingText = false
      _ = finishReflowContext(context)
    } else {
      textView.frame = bounds
      if bounds.height > 40.0 {
        lastLayoutHeight = bounds.height
      }
    }
    applyPendingScrollRequestIfReady()
    applyPendingInitialProgressIfReady()
    applyPendingLegacySavedProgressRebaseIfReady()
  }

  public override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
    super.traitCollectionDidChange(previousTraitCollection)
    let nextCategory = traitCollection.preferredContentSizeCategory
    if previousTraitCollection?.preferredContentSizeCategory != nextCategory || lastContentSizeCategory != nextCategory {
      lastContentSizeCategory = nextCategory
      if !plainText.isEmpty || !media.isEmpty {
        renderWithReflowAnchorPreserved()
      }
    }
  }

  func setDocumentKey(_ value: String?) {
    if !scrollRestore.setDocumentKey(value) { return }
    pinnedMediaAnchor = nil
    applyPendingScrollRequestIfReady()
    applyPendingInitialProgressIfReady()
    applyPendingLegacySavedProgressRebaseIfReady()
  }

  func setPlainText(_ value: String) {
    if plainText == value { return }
    plainText = value
    pinnedMediaAnchor = nil
    scrollRestore.onPlainTextChanged()
    renderAttributedText(resetScroll: true)
    applyPendingScrollRequestIfReady()
    applyPendingInitialProgressIfReady()
    applyPendingLegacySavedProgressRebaseIfReady()
  }

  func setInitialProgress(_ value: Double?) {
    if scrollRestore.setInitialProgress(value) {
      pinnedMediaAnchor = nil
      applyPendingInitialProgressIfReady()
    }
  }

  func setInitialProgressUnit(_ value: String?) {
    if scrollRestore.setInitialProgressUnit(value) {
      pinnedMediaAnchor = nil
      applyPendingInitialProgressIfReady()
    }
  }

  func setLegacySavedProgress(_ value: Double?) {
    if scrollRestore.setLegacySavedProgress(value) {
      applyPendingLegacySavedProgressRebaseIfReady()
    }
  }

  private func applyPendingLegacySavedProgressRebaseIfReady() {
    guard
      scrollRestore.pendingLegacySavedProgressRebase,
      textView.bounds.height > 1.0,
      textView.attributedText.length > 0
    else {
      return
    }
    let contentHeight = ensureFullTextLayoutHeight()
    guard
      let legacyFraction = scrollRestore.consumePendingLegacySavedProgress(
        boundsHeight: Double(textView.bounds.height),
        attributedLength: textView.attributedText.length,
        contentHeight: Double(contentHeight)
      )
    else {
      return
    }
    let scrollableHeight = max(0.0, contentHeight - textView.bounds.height)
    let scrollable = scrollableHeight > 1.0
    let plainLength = (plainText as NSString).length
    let rawProgress: Double
    let isBottomEndpoint: Bool
    var rebasedMediaAnchor: ReaderMediaReflowAnchor? = nil
    if !scrollable {
      rawProgress = 0.0
      isBottomEndpoint = false
    } else if legacyFraction <= 0.000001 {
      rawProgress = 0.0
      isBottomEndpoint = false
    } else if legacyFraction >= 0.999999 {
      rawProgress = 1.0
      isBottomEndpoint = true
    } else if plainLength > 0 {
      let targetY = scrollableHeight * CGFloat(legacyFraction)
      let visibleY = max(0.0, targetY - textView.textContainerInset.top)
      rebasedMediaAnchor = captureMediaAnchorAtVisibleY(visibleY)
      let nativeIndex = textView.layoutManager.characterIndex(
        for: CGPoint(x: 0.0, y: visibleY),
        in: textView.textContainer,
        fractionOfDistanceBetweenInsertionPoints: nil
      )
      let plainOffset = attachmentMapper.nativeOffsetToPlain(
        min(nativeIndex, textView.attributedText.length)
      )
      rawProgress = max(0.0, min(1.0, Double(plainOffset) / Double(plainLength)))
      isBottomEndpoint = false
    } else {
      let targetY = scrollableHeight * CGFloat(legacyFraction)
      let visibleY = max(0.0, targetY - textView.textContainerInset.top)
      rebasedMediaAnchor = captureMediaAnchorAtVisibleY(visibleY)
      rawProgress = max(0.0, min(1.0, legacyFraction))
      isBottomEndpoint = false
    }
    let roundedRaw = (rawProgress * 1000000.0).rounded() / 1000000.0
    let rounded = isBottomEndpoint ? roundedRaw : min(0.999998, roundedRaw)
    var payload: [String: Any] = [
      "progress": rounded,
      "scrollable": scrollable,
    ]
    if let mediaPayload = mediaAnchorPayload(rebasedMediaAnchor) {
      payload["mediaAnchor"] = mediaPayload
    }
    onInitialProgressSettled(payload)
  }

  private func applyPendingInitialProgressIfReady() {
    guard bounds.height > 1.0, textView.attributedText.length > 0 else {
      return
    }
    if !scrollRestore.pendingInitialProgressRestore {
      guard scrollRestore.deferredLegacyInitialProgress != nil else {
        return
      }
      isRenderingText = true
      let contentHeight = ensureFullTextLayoutHeight()
      guard
        let deferredFraction = scrollRestore.consumeDeferredLegacyInitialProgress(
          boundsHeight: Double(textView.bounds.height),
          attributedLength: textView.attributedText.length,
          contentHeight: Double(contentHeight)
        )
      else {
        isRenderingText = false
        return
      }
      let scrollableHeight = max(0.0, contentHeight - textView.bounds.height)
      let targetY = scrollableHeight * CGFloat(deferredFraction)
      pinnedMediaAnchor = nil
      textView.setContentOffset(CGPoint(x: 0.0, y: targetY), animated: false)
      lastObservedScrollOffsetY = targetY
      let settledContentHeight = ensureFullTextLayoutHeight()
      let isDeferredBottom = deferredFraction >= 0.999999
      let settledMediaAnchor = isDeferredBottom ? nil : captureTopVisibleMediaAnchor()
      let settled = scrollRestore.recordInitialProgressSettled(
        contentOffsetY: Double(textView.contentOffset.y),
        contentHeight: Double(settledContentHeight),
        boundsHeight: Double(textView.bounds.height),
        topVisiblePlainOffset: captureTopVisiblePlainOffset(),
        plainTextLength: (plainText as NSString).length,
        isBottomTarget: isDeferredBottom,
        targetPlainOffset: nil,
        targetProgress: nil,
        hasMediaAnchor: settledMediaAnchor != nil
      )
      pinnedMediaAnchor =
        settled.scrollable && scrollRestore.pinnedPlainOffset == nil && scrollRestore.pinnedOffsetY != nil
        ? settledMediaAnchor
        : nil
      isRenderingText = false
      var deferredPayload: [String: Any] = [
        "progress": settled.progress,
        "scrollable": settled.scrollable,
      ]
      if settled.scrollable, !isDeferredBottom, let mediaPayload = mediaAnchorPayload(settledMediaAnchor) {
        deferredPayload["mediaAnchor"] = mediaPayload
      }
      onInitialProgressSettled(deferredPayload)
      return
    }
    let hadInitialProgress = scrollRestore.initialProgress > 0.0
    let isBottomTarget = scrollRestore.initialProgress >= 0.999999
    isRenderingText = true
    pinnedMediaAnchor = nil
    let contentHeight = ensureFullTextLayoutHeight()
    let plainLength = (plainText as NSString).length
    var didRestore = false
    var targetPlainOffset: Int? = nil
    if let targetOffset = scrollRestore.computePendingTargetPlainOffset(
      boundsHeight: Double(textView.bounds.height),
      attributedLength: textView.attributedText.length,
      plainTextLength: plainLength
    ) {
      targetPlainOffset = targetOffset
      scrollToPlainOffsetTop(targetOffset)
      didRestore = true
    } else if let targetY = scrollRestore.computePendingTargetY(
      boundsHeight: Double(textView.bounds.height),
      attributedLength: textView.attributedText.length,
      contentHeight: Double(contentHeight)
    ) {
      textView.setContentOffset(CGPoint(x: 0.0, y: CGFloat(targetY)), animated: false)
      lastObservedScrollOffsetY = CGFloat(targetY)
      didRestore = true
    }
    let settledContentHeight = ensureFullTextLayoutHeight()
    let settledMediaAnchor =
      didRestore && !isBottomTarget && targetPlainOffset == nil
      ? captureTopVisibleMediaAnchor()
      : nil
    let settled = didRestore
      ? scrollRestore.recordInitialProgressSettled(
          contentOffsetY: Double(textView.contentOffset.y),
          contentHeight: Double(settledContentHeight),
          boundsHeight: Double(textView.bounds.height),
          topVisiblePlainOffset: captureTopVisiblePlainOffset(),
          plainTextLength: plainLength,
          isBottomTarget: isBottomTarget,
          targetPlainOffset: targetPlainOffset,
          targetProgress: targetPlainOffset != nil ? scrollRestore.initialProgress : nil,
          hasMediaAnchor: settledMediaAnchor != nil
        )
      : nil
    pinnedMediaAnchor =
      settled?.scrollable == true && scrollRestore.pinnedPlainOffset == nil && scrollRestore.pinnedOffsetY != nil
      ? settledMediaAnchor
      : nil
    isRenderingText = false
    if hadInitialProgress, let settled = settled {
      var initialPayload: [String: Any] = [
        "progress": settled.progress,
        "scrollable": settled.scrollable,
      ]
      if
        settled.scrollable,
        scrollRestore.initialProgressUnit == "scroll",
        !isBottomTarget,
        let mediaPayload = mediaAnchorPayload(settledMediaAnchor)
      {
        initialPayload["mediaAnchor"] = mediaPayload
      }
      onInitialProgressSettled(initialPayload)
    }
  }

  func setBlocks(_ rawBlocks: [[String: Any]]) {
    let next: [ReaderBlockStyle] = rawBlocks.compactMap { item in
      guard
        let kind = item["kind"] as? String,
        let start = Self.intValue(item["startOffset"]),
        let end = Self.intValue(item["endOffset"])
      else { return nil }
      let level = Self.intValue(item["level"]) ?? 2
      return ReaderBlockStyle(kind: kind, level: level, startOffset: start, endOffset: end)
    }
    if next == blocks { return }
    let context = captureReflowContext()
    blocks = next
    scrollRestore.onLayoutAffectingPropChanged()
    scrollRestore.beginReflow(anchorPlainOffset: context.livePlainOffset)
    syncTextViewFrameToBoundsIfSized()
    renderAttributedText(resetScroll: false)
    if !finishReflowContext(context) {
      applyPendingScrollRequestIfReady()
      applyPendingInitialProgressIfReady()
    }
    applyPendingLegacySavedProgressRebaseIfReady()
  }

  func setHighlights(_ rawHighlights: [[String: Any]]) {
    let next: [ReaderHighlightSpan] = rawHighlights.compactMap { item in
      guard
        let start = Self.intValue(item["startOffset"]),
        let end = Self.intValue(item["endOffset"])
      else { return nil }
      let id = (item["id"] as? String) ?? ""
      let color = (item["color"] as? String) ?? "amber"
      return ReaderHighlightSpan(id: id, startOffset: start, endOffset: end, color: color)
    }
    if next == highlights { return }
    highlights = next
    renderAttributedText(resetScroll: false)
  }

  func setMatches(_ rawMatches: [[String: Any]]) {
    let next: [ReaderMatchSpan] = rawMatches.compactMap { item in
      guard
        let start = Self.intValue(item["startOffset"]),
        let end = Self.intValue(item["endOffset"])
      else { return nil }
      let active = (item["active"] as? Bool) ?? false
      return ReaderMatchSpan(startOffset: start, endOffset: end, active: active)
    }
    if next == matches { return }
    matches = next
    renderAttributedText(resetScroll: false)
  }

  func setMedia(_ rawMedia: [[String: Any]]) {
    let next: [ReaderMediaSlot] = rawMedia.compactMap { item in
      guard
        let id = item["id"] as? String,
        let mediaId = item["mediaId"] as? String,
        let anchorOffset = Self.intValue(item["anchorOffset"])
      else { return nil }
      let alt = (item["alt"] as? String) ?? ""
      let placement = (item["placement"] as? String) ?? "block"
      let localPath = item["localPath"] as? String
      let width = Self.doubleValue(item["width"])
      let height = Self.doubleValue(item["height"])
      let state = (item["state"] as? String) ?? "missing"
      return ReaderMediaSlot(
        id: id,
        mediaId: mediaId,
        anchorOffset: anchorOffset,
        alt: alt,
        placement: placement,
        localPath: localPath,
        width: width,
        height: height,
        state: state
      )
    }
    if next == media { return }
    let previousMediaIds = media.map(\.mediaId)
    let nextMediaIds = next.map(\.mediaId)
    let switchedEmptyTextDocument = plainText.isEmpty && previousMediaIds != nextMediaIds
    if switchedEmptyTextDocument {
      media = next
      pinnedMediaAnchor = nil
      scrollRestore.onMediaChanged(switchedEmptyTextDocument: true)
      renderAttributedText(resetScroll: true)
      applyPendingScrollRequestIfReady()
      applyPendingInitialProgressIfReady()
      applyPendingLegacySavedProgressRebaseIfReady()
      return
    }
    let context = captureReflowContext()
    media = next
    scrollRestore.onMediaChanged(switchedEmptyTextDocument: false)
    scrollRestore.beginReflow(anchorPlainOffset: context.livePlainOffset)
    syncTextViewFrameToBoundsIfSized()
    renderAttributedText(resetScroll: false)
    if !finishReflowContext(context) {
      applyPendingScrollRequestIfReady()
      applyPendingInitialProgressIfReady()
    }
    applyPendingLegacySavedProgressRebaseIfReady()
  }

  func setScrollRequest(_ raw: [String: Any]?) {
    guard let raw = raw else {
      scrollRestore.clearPendingScrollRequest()
      return
    }
    guard let requestId = Self.intValue(raw["requestId"]) else { return }
    let progress = Self.doubleValue(raw["progress"])
    let offset = Self.intValue(raw["offset"])
    let progressUnit = raw["progressUnit"] as? String
    let rawMediaAnchor = raw["mediaAnchor"] as? [String: Any]
    let mediaSlotId = rawMediaAnchor?["slotId"] as? String
    let mediaFraction = Self.doubleValue(rawMediaAnchor?["fraction"])
    guard progress != nil || offset != nil || (mediaSlotId != nil && mediaFraction != nil) else { return }
    if scrollRestore.enqueueScrollRequest(
      requestId: requestId,
      offset: offset,
      progress: progress,
      progressUnit: progressUnit,
      mediaSlotId: mediaSlotId,
      mediaFraction: mediaFraction
    ) {
      applyPendingScrollRequestIfReady()
    }
  }

  private func applyPendingScrollRequestIfReady() {
    guard
      let request = scrollRestore.consumePendingScrollRequest(
        boundsHeight: Double(textView.bounds.height),
        attributedLength: textView.attributedText.length
      )
    else {
      return
    }
    isRenderingText = true
    pinnedMediaAnchor = nil
    let contentHeight = ensureFullTextLayoutHeight()
    let plainLength = (plainText as NSString).length
    var restoredRequestedMediaAnchor: ReaderMediaReflowAnchor? = nil
    if
      let slotId = request.mediaSlotId,
      !slotId.isEmpty,
      let rawFraction = request.mediaFraction,
      (request.progress ?? 0.0) < 0.999999
    {
      let candidate = ReaderMediaReflowAnchor(
        slotId: slotId,
        fraction: CGFloat(max(0.0, min(1.0, rawFraction)))
      )
      if restoreMediaReflowAnchor(candidate) {
        restoredRequestedMediaAnchor = candidate
      }
    }
    if restoredRequestedMediaAnchor == nil {
      if let progress = request.progress {
        let clamped = max(0.0, min(1.0, progress))
        let scrollableHeight = max(0.0, contentHeight - textView.bounds.height)
        if clamped <= 0.000001 {
          textView.setContentOffset(CGPoint(x: 0.0, y: 0.0), animated: false)
          lastObservedScrollOffsetY = 0.0
        } else if clamped >= 0.999999 {
          textView.setContentOffset(CGPoint(x: 0.0, y: scrollableHeight), animated: false)
          lastObservedScrollOffsetY = scrollableHeight
        } else if request.progressUnit != "scroll", plainLength > 0 {
          let targetOffset = max(0, min(plainLength, Int((clamped * Double(plainLength)).rounded())))
          scrollToPlainOffsetTop(targetOffset)
        } else {
          let targetY = scrollableHeight * CGFloat(clamped)
          textView.setContentOffset(CGPoint(x: 0.0, y: targetY), animated: false)
          lastObservedScrollOffsetY = targetY
        }
      } else if let offset = request.offset {
        scrollToPlainOffsetTop(offset)
      }
    }
    let settledContentHeight = ensureFullTextLayoutHeight()
    let settledMediaAnchor =
      restoredRequestedMediaAnchor ?? (
        request.progressUnit == "scroll" && (request.progress ?? 0.0) < 0.999999
        ? captureTopVisibleMediaAnchor()
        : nil
      )
    let settled = scrollRestore.recordSettledScrollRequest(
      request: request,
      contentOffsetY: Double(textView.contentOffset.y),
      contentHeight: Double(settledContentHeight),
      boundsHeight: Double(textView.bounds.height),
      topVisiblePlainOffset: captureTopVisiblePlainOffset(),
      plainTextLength: plainLength,
      hasMediaAnchor: settledMediaAnchor != nil
    )
    pinnedMediaAnchor =
      settled.scrollable && scrollRestore.pinnedPlainOffset == nil && scrollRestore.pinnedOffsetY != nil
      ? settledMediaAnchor
      : nil
    isRenderingText = false
    var jumpPayload: [String: Any] = [
      "requestId": request.requestId,
      "progress": settled.progress,
      "scrollable": settled.scrollable,
    ]
    if
      request.progressUnit == "scroll",
      settled.scrollable,
      (request.progress ?? 0.0) < 0.999999,
      let mediaPayload = mediaAnchorPayload(settledMediaAnchor)
    {
      jumpPayload["mediaAnchor"] = mediaPayload
    }
    onScrollJumpSettled(jumpPayload)
    applyPendingLegacySavedProgressRebaseIfReady()
  }

  func setFontSize(_ value: Double) {
    let clamped = CGFloat(max(12.0, min(32.0, value)))
    if abs(clamped - fontSize) < 0.01 { return }
    fontSize = clamped
    renderWithReflowAnchorPreserved()
  }

  func setLineHeightMultiple(_ value: Double) {
    let clamped = CGFloat(max(1.2, min(2.4, value)))
    if abs(clamped - lineHeightMultiple) < 0.01 { return }
    lineHeightMultiple = clamped
    renderWithReflowAnchorPreserved()
  }

  func setFontFamily(_ value: String) {
    if fontFamily == value { return }
    fontFamily = value
    renderWithReflowAnchorPreserved()
  }

  func setHorizontalMargin(_ value: Double) {
    let clamped = CGFloat(max(8.0, min(64.0, value)))
    if abs(clamped - horizontalMargin) < 0.01 { return }
    horizontalMargin = clamped
    renderWithReflowAnchorPreserved()
  }

  func setMaxContentWidth(_ value: Double?) {
    let next: CGFloat? = value.flatMap { $0 > 120.0 ? CGFloat($0) : nil }
    if next == maxContentWidth { return }
    maxContentWidth = next
    renderWithReflowAnchorPreserved()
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

  private func effectiveHorizontalInset(for width: CGFloat) -> CGFloat {
    if let maxWidth = maxContentWidth, width - horizontalMargin * 2.0 > maxWidth {
      return max(horizontalMargin, (width - maxWidth) / 2.0)
    }
    return horizontalMargin
  }

  private func captureTopVisiblePlainOffset() -> Int? {
    let nativeLength = textView.attributedText.length
    guard nativeLength > 0, textView.bounds.height > 1.0 else { return nil }
    let visibleY = max(0.0, textView.contentOffset.y - textView.textContainerInset.top)
    let point = CGPoint(x: 0.0, y: visibleY)
    let nativeIndex = textView.layoutManager.characterIndex(
      for: point,
      in: textView.textContainer,
      fractionOfDistanceBetweenInsertionPoints: nil
    )
    return attachmentMapper.nativeOffsetToPlain(min(nativeIndex, nativeLength))
  }

  private func ensureFullTextLayoutHeight() -> CGFloat {
    textView.layoutIfNeeded()
    let container = textView.textContainer
    let expectedWidth = max(
      1.0,
      textView.bounds.width - textView.textContainerInset.left - textView.textContainerInset.right
    )
    if abs(container.size.width - expectedWidth) > 0.5 || container.size.height < 1_000_000.0 {
      container.size = CGSize(width: expectedWidth, height: .greatestFiniteMagnitude)
    }
    textView.layoutManager.ensureLayout(for: container)
    let usedRect = textView.layoutManager.usedRect(for: container)
    let laidOutHeight = textView.attributedText.length > 0
      ? ceil(usedRect.height + textView.textContainerInset.top + textView.textContainerInset.bottom)
      : 0.0
    if abs(textView.contentSize.height - laidOutHeight) > 0.5 {
      textView.contentSize = CGSize(width: textView.bounds.width, height: laidOutHeight)
    }
    return laidOutHeight
  }

  private func scrollToPlainOffsetTop(_ plainOffset: Int) {
    let nativeLength = textView.attributedText.length
    guard nativeLength > 0 else { return }
    let contentHeight = ensureFullTextLayoutHeight()
    let plainLength = (plainText as NSString).length
    let safePlainOffset = plainLength > 0 ? max(0, min(plainOffset, plainLength - 1)) : 0
    let mapped = attachmentMapper.plainOffsetToNative(safePlainOffset)
    let safeChar = max(0, min(mapped, nativeLength - 1))
    let glyphRange = textView.layoutManager.glyphRange(
      forCharacterRange: NSRange(location: safeChar, length: 1),
      actualCharacterRange: nil
    )
    let rect = textView.layoutManager.boundingRect(forGlyphRange: glyphRange, in: textView.textContainer)
    let maxOffsetY = max(0.0, contentHeight - textView.bounds.height)
    let targetY = max(0.0, min(maxOffsetY, rect.origin.y + textView.textContainerInset.top))
    textView.setContentOffset(CGPoint(x: 0.0, y: targetY), animated: false)
    lastObservedScrollOffsetY = targetY
  }

  private func captureVisualScrollFraction() -> CGFloat? {
    let maxOffsetY = max(0.0, textView.contentSize.height - textView.bounds.height)
    guard maxOffsetY > 1.0 else { return nil }
    return max(0.0, min(1.0, textView.contentOffset.y / maxOffsetY))
  }

  private func restoreVisualScrollFraction(_ ratio: CGFloat) {
    let contentHeight = ensureFullTextLayoutHeight()
    let maxOffsetY = max(0.0, contentHeight - textView.bounds.height)
    let targetY = max(0.0, min(maxOffsetY, maxOffsetY * max(0.0, min(1.0, ratio))))
    textView.setContentOffset(CGPoint(x: 0.0, y: targetY), animated: false)
    lastObservedScrollOffsetY = targetY
  }

  private func mediaAnchorPayload(_ anchor: ReaderMediaReflowAnchor?) -> [String: Any]? {
    guard let anchor = anchor else { return nil }
    return [
      "slotId": anchor.slotId,
      "fraction": Double(anchor.fraction),
    ]
  }

  private func captureMediaAnchorAtVisibleY(_ visibleY: CGFloat) -> ReaderMediaReflowAnchor? {
    let nativeLength = textView.attributedText.length
    guard
      nativeLength > 0,
      textView.bounds.height > 1.0,
      !attachmentSlotIdByNativeOffset.isEmpty
    else {
      return nil
    }
    textView.layoutManager.ensureLayout(for: textView.textContainer)
    let clampedVisibleY = max(0.0, visibleY)
    let nativeIndex = textView.layoutManager.characterIndex(
      for: CGPoint(x: 0.0, y: clampedVisibleY),
      in: textView.textContainer,
      fractionOfDistanceBetweenInsertionPoints: nil
    )
    guard
      nativeIndex < nativeLength,
      let slotId = attachmentSlotIdByNativeOffset[nativeIndex]
    else {
      return nil
    }
    let glyphRange = textView.layoutManager.glyphRange(
      forCharacterRange: NSRange(location: nativeIndex, length: 1),
      actualCharacterRange: nil
    )
    let rect = textView.layoutManager.boundingRect(
      forGlyphRange: glyphRange,
      in: textView.textContainer
    )
    guard rect.height > 1.0, clampedVisibleY >= rect.minY - 1.0, clampedVisibleY <= rect.maxY + 1.0 else {
      return nil
    }
    let fraction = max(0.0, min(1.0, (clampedVisibleY - rect.minY) / rect.height))
    return ReaderMediaReflowAnchor(slotId: slotId, fraction: fraction)
  }

  private func captureTopVisibleMediaAnchor() -> ReaderMediaReflowAnchor? {
    let visibleY = max(0.0, textView.contentOffset.y - textView.textContainerInset.top)
    return captureMediaAnchorAtVisibleY(visibleY)
  }

  private func restoreMediaReflowAnchor(_ mediaAnchor: ReaderMediaReflowAnchor) -> Bool {
    let nativeLength = textView.attributedText.length
    guard
      nativeLength > 0,
      let nativeOffset = attachmentNativeOffsetsBySlotId[mediaAnchor.slotId],
      nativeOffset >= 0,
      nativeOffset < nativeLength
    else {
      return false
    }
    let contentHeight = ensureFullTextLayoutHeight()
    let glyphRange = textView.layoutManager.glyphRange(
      forCharacterRange: NSRange(location: nativeOffset, length: 1),
      actualCharacterRange: nil
    )
    let rect = textView.layoutManager.boundingRect(
      forGlyphRange: glyphRange,
      in: textView.textContainer
    )
    let maxOffsetY = max(0.0, contentHeight - textView.bounds.height)
    let rawTargetY = rect.origin.y + mediaAnchor.fraction * rect.height + textView.textContainerInset.top
    let targetY = max(0.0, min(maxOffsetY, rawTargetY))
    textView.setContentOffset(CGPoint(x: 0.0, y: targetY), animated: false)
    lastObservedScrollOffsetY = targetY
    return true
  }

  private struct ReflowContext {
    let mode: ReflowAnchorMode
    let livePlainOffset: Int?
    let mediaAnchor: ReaderMediaReflowAnchor?
    let fallbackFraction: CGFloat?
  }

  private func captureReflowContext() -> ReflowContext {
    let currentMaxOffsetY = max(0.0, textView.contentSize.height - textView.bounds.height)
    let mode = scrollRestore.resolveReflowAnchorMode(
      currentOffsetY: Double(textView.contentOffset.y),
      currentMaxOffsetY: Double(currentMaxOffsetY),
      plainTextIsEmpty: plainText.isEmpty
    )
    let livePlainOffset: Int?
    let mediaAnchor: ReaderMediaReflowAnchor?
    let fallbackFraction: CGFloat?
    switch mode {
    case .bottomEndpoint:
      pinnedMediaAnchor = nil
      livePlainOffset = captureTopVisiblePlainOffset() ?? 0
      mediaAnchor = nil
      fallbackFraction = nil
    case let .pinnedOffset(offset):
      pinnedMediaAnchor = nil
      livePlainOffset = offset
      mediaAnchor = nil
      fallbackFraction = nil
    case .live:
      if scrollRestore.pinnedOffsetY == nil {
        pinnedMediaAnchor = nil
      }
      livePlainOffset = captureTopVisiblePlainOffset()
      mediaAnchor = pinnedMediaAnchor ?? captureTopVisibleMediaAnchor()
      fallbackFraction = plainText.isEmpty ? captureVisualScrollFraction() : nil
    }
    return ReflowContext(
      mode: mode,
      livePlainOffset: livePlainOffset,
      mediaAnchor: mediaAnchor,
      fallbackFraction: fallbackFraction
    )
  }

  private func finishReflowContext(_ context: ReflowContext) -> Bool {
    guard let restoredAnchor = scrollRestore.finishReflow() else {
      return false
    }
    isRenderingText = true
    var usedMediaAnchor = false
    switch context.mode {
    case .bottomEndpoint:
      let contentHeight = ensureFullTextLayoutHeight()
      let maxOffsetY = max(0.0, contentHeight - textView.bounds.height)
      textView.setContentOffset(CGPoint(x: 0.0, y: maxOffsetY), animated: false)
      lastObservedScrollOffsetY = maxOffsetY
    case let .pinnedOffset(offset):
      scrollToPlainOffsetTop(offset)
    case .live:
      if let mediaAnchor = context.mediaAnchor, restoreMediaReflowAnchor(mediaAnchor) {
        usedMediaAnchor = true
      } else if let ratio = context.fallbackFraction {
        restoreVisualScrollFraction(ratio)
      } else {
        scrollToPlainOffsetTop(restoredAnchor)
      }
    }
    let settledContentHeight = ensureFullTextLayoutHeight()
    let reconciled = scrollRestore.reconcileAfterReflow(
      contentOffsetY: Double(textView.contentOffset.y),
      contentHeight: Double(settledContentHeight),
      boundsHeight: Double(textView.bounds.height),
      topVisiblePlainOffset: captureTopVisiblePlainOffset(),
      plainTextLength: (plainText as NSString).length,
      restoredPlainOffset: context.mode == .live ? restoredAnchor : nil,
      usedMediaAnchor: usedMediaAnchor
    )
    if scrollRestore.pinnedOffsetY == nil {
      pinnedMediaAnchor = nil
    }
    isRenderingText = false
    if let jump = reconciled.jumpSettled {
      onScrollJumpSettled([
        "requestId": jump.requestId,
        "progress": jump.progress,
        "scrollable": jump.scrollable,
      ])
    }
    if let viewport = reconciled.viewportChanged {
      onViewportProgressChange([
        "progress": viewport.progress,
        "scrollable": viewport.scrollable,
      ])
    }
    return true
  }

  private func syncTextViewFrameToBoundsIfSized() {
    guard bounds.width > 40.0, bounds.height > 40.0, textView.frame != bounds else {
      return
    }
    isRenderingText = true
    textView.frame = bounds
    lastLayoutHeight = bounds.height
    isRenderingText = false
  }

  private func renderWithReflowAnchorPreserved() {
    let context = captureReflowContext()
    scrollRestore.beginReflow(anchorPlainOffset: context.livePlainOffset)
    syncTextViewFrameToBoundsIfSized()
    renderAttributedText(resetScroll: false)
    if !finishReflowContext(context) {
      applyPendingScrollRequestIfReady()
      applyPendingInitialProgressIfReady()
    }
    applyPendingLegacySavedProgressRebaseIfReady()
  }

  private func baseFont(
    size: CGFloat,
    weight: UIFont.Weight = .regular,
    textStyle: UIFont.TextStyle = .body
  ) -> UIFont {
    let rawFont: UIFont
    switch fontFamily {
    case "mono":
      rawFont = UIFont.monospacedSystemFont(ofSize: size, weight: weight)
    case "serif":
      if let descriptor = UIFont.systemFont(ofSize: size, weight: weight)
        .fontDescriptor.withDesign(.serif)
      {
        rawFont = UIFont(descriptor: descriptor, size: size)
      } else {
        rawFont = UIFont(name: "Georgia", size: size) ?? UIFont.systemFont(ofSize: size, weight: weight)
      }
    default:
      rawFont = UIFont.systemFont(ofSize: size, weight: weight)
    }
    return UIFontMetrics(forTextStyle: textStyle).scaledFont(for: rawFont, compatibleWith: traitCollection)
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
            .font: baseFont(size: fontSize * scale, weight: .bold, textStyle: .title2),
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
        let codeFont = UIFontMetrics(forTextStyle: .footnote).scaledFont(
          for: UIFont.monospacedSystemFont(ofSize: max(12.0, fontSize * 0.86), weight: .regular),
          compatibleWith: traitCollection
        )
        attributed.addAttributes(
          [
            .font: codeFont,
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

    attachmentMapper = ReaderAttachmentOffsetMapper(
      plainTextLength: totalLength,
      attachmentPlainOffsets: media.map(\.anchorOffset)
    )
    let layoutWidth = textView.bounds.width > 40.0
      ? textView.bounds.width
      : (bounds.width > 40.0 ? bounds.width : UIScreen.main.bounds.width)
    lastLayoutWidth = textView.bounds.width > 40.0 ? textView.bounds.width : 0.0
    let inset = effectiveHorizontalInset(for: layoutWidth)
    textView.textContainerInset = UIEdgeInsets(top: 16, left: inset, bottom: 120, right: inset)
    let availableWidth = max(120.0, layoutWidth - inset * 2.0)
    retryableMediaByNativeOffset = [:]
    attachmentNativeOffsetsBySlotId = [:]
    attachmentSlotIdByNativeOffset = [:]
    if !media.isEmpty {
      let ordered = media.enumerated().sorted { lhs, rhs in
        let leftOffset = max(0, min(lhs.element.anchorOffset, totalLength))
        let rightOffset = max(0, min(rhs.element.anchorOffset, totalLength))
        if leftOffset != rightOffset {
          return leftOffset < rightOffset
        }
        return lhs.offset < rhs.offset
      }
      for (orderedIndex, entry) in ordered.enumerated().reversed() {
        let clampedOffset = max(0, min(entry.element.anchorOffset, totalLength))
        let nativeOffset = clampedOffset + orderedIndex
        attachmentNativeOffsetsBySlotId[entry.element.id] = nativeOffset
        attachmentSlotIdByNativeOffset[nativeOffset] = entry.element.id
        if entry.element.state == "missing" || entry.element.state == "evicted" {
          retryableMediaByNativeOffset[nativeOffset] = entry.element.mediaId
        }
        let attachment = makeTextAttachment(
          for: entry.element,
          availableWidth: availableWidth
        )
        attributed.insert(NSAttributedString(attachment: attachment), at: clampedOffset)
      }
    }

    isRenderingText = true
    textView.attributedText = attributed
    if resetScroll {
      textView.setContentOffset(.zero, animated: false)
      lastObservedScrollOffsetY = 0.0
    } else {
      let maxOffsetY = max(0.0, textView.contentSize.height - textView.bounds.height)
      textView.contentOffset = CGPoint(x: 0.0, y: min(previousOffset.y, maxOffsetY))
      if previousSelection.location != NSNotFound && previousSelection.location + previousSelection.length <= attributed.length {
        textView.selectedRange = previousSelection
      }
    }
    isRenderingText = false
  }

  private func makeTextAttachment(
    for slot: ReaderMediaSlot,
    availableWidth: CGFloat
  ) -> NSTextAttachment {
    let attachment = NSTextAttachment()
    if
      slot.state == "cached",
      let rawPath = slot.localPath,
      let filePath = Self.normalizeLocalFilePath(rawPath),
      let image = UIImage(contentsOfFile: filePath)
    {
      let naturalWidth = image.size.width > 0 ? image.size.width : CGFloat(slot.width ?? Double(availableWidth))
      let naturalHeight = image.size.height > 0 ? image.size.height : CGFloat(slot.height ?? Double(availableWidth * 9.0 / 16.0))
      let fittedSize = Self.fitImageAttachmentSize(
        naturalWidth: naturalWidth,
        naturalHeight: naturalHeight,
        availableWidth: availableWidth
      )
      attachment.image = image
      attachment.bounds = CGRect(origin: .zero, size: fittedSize)
      return attachment
    }
    let placeholderSize = Self.placeholderSize(
      width: slot.width,
      height: slot.height,
      availableWidth: availableWidth
    )
    attachment.image = makePlaceholderImage(slot: slot, size: placeholderSize)
    attachment.bounds = CGRect(origin: .zero, size: placeholderSize)
    return attachment
  }

  private func makePlaceholderImage(slot: ReaderMediaSlot, size: CGSize) -> UIImage {
    let renderer = UIGraphicsImageRenderer(size: size)
    return renderer.image { context in
      let rect = CGRect(origin: .zero, size: size)
      let insetRect = rect.insetBy(dx: 1.0, dy: 1.0)
      let path = UIBezierPath(roundedRect: insetRect, cornerRadius: 8.0)
      textColor.withAlphaComponent(0.05).setFill()
      path.fill()
      mutedColor.withAlphaComponent(0.35).setStroke()
      path.lineWidth = 1.0
      path.stroke()

      let title = slot.alt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        ? "Image"
        : slot.alt
      let subtitle = slot.state == "loading"
        ? "Downloading image..."
        : "Image unavailable offline · Tap to retry"
      let paragraph = NSMutableParagraphStyle()
      paragraph.alignment = .center
      paragraph.lineBreakMode = .byTruncatingTail

      let titleAttrs: [NSAttributedString.Key: Any] = [
        .font: UIFont.systemFont(ofSize: 13.0, weight: .semibold),
        .foregroundColor: textColor,
        .paragraphStyle: paragraph,
      ]
      let subAttrs: [NSAttributedString.Key: Any] = [
        .font: UIFont.systemFont(ofSize: 12.0, weight: .regular),
        .foregroundColor: mutedColor,
        .paragraphStyle: paragraph,
      ]
      let textWidth = max(40.0, size.width - 24.0)
      let titleRect = CGRect(x: 12.0, y: max(12.0, size.height * 0.5 - 20.0), width: textWidth, height: 20.0)
      let subRect = CGRect(x: 12.0, y: titleRect.maxY + 4.0, width: textWidth, height: 18.0)
      (title as NSString).draw(in: titleRect, withAttributes: titleAttrs)
      (subtitle as NSString).draw(in: subRect, withAttributes: subAttrs)
      context.cgContext.flush()
    }
  }

  public func textViewDidChangeSelection(_ textView: UITextView) {
    if isRenderingText { return }
    let range = textView.selectedRange
    guard let mapped = attachmentMapper.extractPlainRange(
      plainText: plainText as NSString,
      nativeRange: range
    ) else {
      onSelectionChange([
        "startOffset": 0,
        "endOffset": 0,
        "exact": "",
      ])
      return
    }
    onSelectionChange([
      "startOffset": mapped.start,
      "endOffset": mapped.end,
      "exact": mapped.exact,
    ])
  }

  public func textView(
    _ textView: UITextView,
    editMenuForTextIn range: NSRange,
    suggestedActions: [UIMenuElement]
  ) -> UIMenu? {
    guard let mapped = attachmentMapper.extractPlainRange(
      plainText: plainText as NSString,
      nativeRange: range
    ) else {
      return UIMenu(children: suggestedActions)
    }
    let startOffset = mapped.start
    let endOffset = mapped.end
    let exact = mapped.exact
    let nativeCollapseEnd = range.location + range.length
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
      textView.selectedRange = NSRange(location: nativeCollapseEnd, length: 0)
    }
    return UIMenu(children: [highlightAction] + suggestedActions)
  }

  public func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
    pinnedMediaAnchor = nil
    scrollRestore.clearTransientAnchorsForUserDrag()
  }

  public func scrollViewDidScroll(_ scrollView: UIScrollView) {
    if isRenderingText || scrollRestore.isReflowInProgress { return }
    guard scrollView.isDragging || scrollView.isDecelerating || scrollView.isTracking else {
      return
    }
    pinnedMediaAnchor = nil
    let currentY = scrollView.contentOffset.y
    let direction = currentY < lastObservedScrollOffsetY ? "backward" : "forward"
    lastScrollDirection = direction
    lastObservedScrollOffsetY = currentY
    let scrollable = (scrollView.contentSize.height - scrollView.bounds.height) > 1.0
    if scrollable && (scrollRestore.deferredLegacyInitialProgress != nil || scrollRestore.pendingLegacySavedProgressRebase) {
      scrollRestore.promoteDeferredLegacyToRebaseIfNeeded()
      applyPendingLegacySavedProgressRebaseIfReady()
    }
    let plainLength = (plainText as NSString).length
    if let rounded = scrollRestore.recordUserScroll(
      contentOffsetY: Double(currentY),
      contentHeight: Double(scrollView.contentSize.height),
      boundsHeight: Double(scrollView.bounds.height),
      attributedLength: textView.attributedText.length,
      topVisiblePlainOffset: captureTopVisiblePlainOffset(),
      plainTextLength: plainLength
    ) {
      onScrollProgress([
        "progress": rounded,
        "direction": direction,
        "scrollable": scrollable,
      ])
    }
  }

  public func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
    if !decelerate {
      emitSettledUserScroll(scrollView)
    }
  }

  public func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
    emitSettledUserScroll(scrollView)
  }

  private func emitSettledUserScroll(_ scrollView: UIScrollView) {
    if isRenderingText || scrollRestore.isReflowInProgress { return }
    pinnedMediaAnchor = nil
    let currentY = scrollView.contentOffset.y
    let direction = currentY < lastObservedScrollOffsetY
      ? "backward"
      : currentY > lastObservedScrollOffsetY
        ? "forward"
        : lastScrollDirection
    lastScrollDirection = direction
    lastObservedScrollOffsetY = currentY
    let scrollable = (scrollView.contentSize.height - scrollView.bounds.height) > 1.0
    if scrollable && (scrollRestore.deferredLegacyInitialProgress != nil || scrollRestore.pendingLegacySavedProgressRebase) {
      scrollRestore.promoteDeferredLegacyToRebaseIfNeeded()
      applyPendingLegacySavedProgressRebaseIfReady()
    }
    let plainLength = (plainText as NSString).length
    if let rounded = scrollRestore.recordUserScroll(
      contentOffsetY: Double(currentY),
      contentHeight: Double(scrollView.contentSize.height),
      boundsHeight: Double(scrollView.bounds.height),
      attributedLength: textView.attributedText.length,
      topVisiblePlainOffset: captureTopVisiblePlainOffset(),
      plainTextLength: plainLength,
      forceEmit: true
    ) {
      onScrollProgress([
        "progress": rounded,
        "direction": direction,
        "scrollable": scrollable,
      ])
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

  private static func doubleValue(_ raw: Any?) -> Double? {
    if let value = raw as? Double { return value }
    if let value = raw as? NSNumber { return value.doubleValue }
    if let value = raw as? Int { return Double(value) }
    return nil
  }

  private static func normalizeLocalFilePath(_ raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return nil }
    if trimmed.hasPrefix("file://") {
      return URL(string: trimmed)?.path
    }
    return trimmed
  }

  private static func fitImageAttachmentSize(
    naturalWidth: CGFloat,
    naturalHeight: CGFloat,
    availableWidth: CGFloat,
    maxHeight: CGFloat = 440.0
  ) -> CGSize {
    let safeWidth = max(1.0, naturalWidth)
    let safeHeight = max(1.0, naturalHeight)
    let scale = min(
      1.0,
      availableWidth / safeWidth,
      maxHeight / safeHeight
    )
    var width = safeWidth * scale
    var height = safeHeight * scale
    if width < 48.0 && height < 48.0 {
      let upscale = min(
        availableWidth / safeWidth,
        maxHeight / safeHeight,
        48.0 / max(safeWidth, safeHeight)
      )
      width = safeWidth * upscale
      height = safeHeight * upscale
    }
    return CGSize(width: max(1.0, width), height: max(1.0, height))
  }

  private static func placeholderSize(
    width: Double?,
    height: Double?,
    availableWidth: CGFloat
  ) -> CGSize {
    if let w = width, let h = height, w > 0, h > 0 {
      let aspect = CGFloat(h / w)
      let maxHeight: CGFloat = 320.0
      let rawHeight = availableWidth * aspect
      if rawHeight > maxHeight {
        return CGSize(width: max(120.0, maxHeight / aspect), height: maxHeight)
      }
      return CGSize(width: availableWidth, height: max(72.0, rawHeight))
    }
    return CGSize(
      width: availableWidth,
      height: max(72.0, min(220.0, availableWidth * 9.0 / 16.0))
    )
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
