import Foundation

public enum ReaderTapAction: Equatable {
  case none
  case retryMedia(mediaId: String)
  case highlightTap(id: String, startOffset: Int, endOffset: Int)
  case backgroundTap
}

public struct PendingScrollRequest: Equatable {
  public let requestId: Int
  public let offset: Int?
  public let progress: Double?
  public let progressUnit: String?

  public init(requestId: Int, offset: Int?, progress: Double?, progressUnit: String? = nil) {
    self.requestId = requestId
    self.offset = offset
    self.progress = progress
    self.progressUnit = progressUnit
  }
}

public struct SettledScrollProgress: Equatable {
  public let progress: Double
  public let scrollable: Bool

  public init(progress: Double, scrollable: Bool) {
    self.progress = progress
    self.scrollable = scrollable
  }
}

public struct ReaderScrollRestoreState: Equatable {
  public private(set) var documentKey: String? = nil
  public private(set) var initialProgress: Double = 0.0
  public private(set) var initialProgressUnit: String = "utf16"
  public private(set) var legacySavedProgress: Double? = nil
  public private(set) var pendingLegacySavedProgressRebase: Bool = false
  public private(set) var pendingInitialProgressRestore: Bool = true
  public private(set) var hasUserScrolled: Bool = false
  public private(set) var lastScrollRequestId: Int = -1
  public private(set) var pendingScrollRequest: PendingScrollRequest? = nil
  public private(set) var lastReportedProgress: Double = -1.0
  public private(set) var isReflowInProgress: Bool = false
  public private(set) var reflowAnchorPlainOffset: Int? = nil

  public init() {}

  public mutating func setDocumentKey(_ value: String?) -> Bool {
    if documentKey == value { return false }
    documentKey = value
    resetForDocumentSwitch()
    return true
  }

  public mutating func onPlainTextChanged() {
    resetForDocumentSwitch()
  }

  public mutating func onMediaChanged(switchedEmptyTextDocument: Bool) {
    if switchedEmptyTextDocument {
      resetForDocumentSwitch()
    } else if !hasUserScrolled {
      pendingInitialProgressRestore = true
    }
  }

  public mutating func onLayoutAffectingPropChanged() {
    if !hasUserScrolled {
      pendingInitialProgressRestore = true
    }
  }

  public mutating func beginReflow(anchorPlainOffset: Int?) {
    isReflowInProgress = true
    if pendingInitialProgressRestore {
      reflowAnchorPlainOffset = nil
    } else {
      reflowAnchorPlainOffset = anchorPlainOffset
    }
  }

  public mutating func finishReflow() -> Int? {
    isReflowInProgress = false
    if pendingInitialProgressRestore {
      reflowAnchorPlainOffset = nil
      return nil
    }
    let anchor = reflowAnchorPlainOffset
    reflowAnchorPlainOffset = nil
    return anchor
  }

  public mutating func setInitialProgress(_ value: Double?) -> Bool {
    let clamped = max(0.0, min(1.0, value ?? 0.0))
    if clamped == initialProgress { return false }
    initialProgress = clamped
    if !hasUserScrolled {
      pendingInitialProgressRestore = true
      lastReportedProgress = clamped
      return true
    }
    return false
  }

  public mutating func setInitialProgressUnit(_ value: String?) -> Bool {
    let normalized = value == "scroll" ? "scroll" : "utf16"
    if normalized == initialProgressUnit { return false }
    initialProgressUnit = normalized
    if !hasUserScrolled {
      pendingInitialProgressRestore = true
      return true
    }
    return false
  }

  public mutating func setLegacySavedProgress(_ value: Double?) -> Bool {
    let next: Double? = value.flatMap { $0 > 0.0 ? max(0.0, min(1.0, $0)) : nil }
    if next == legacySavedProgress { return false }
    legacySavedProgress = next
    pendingLegacySavedProgressRebase = next != nil
    return pendingLegacySavedProgressRebase
  }

  public mutating func consumePendingLegacySavedProgress(
    boundsHeight: Double,
    attributedLength: Int
  ) -> Double? {
    guard
      pendingLegacySavedProgressRebase,
      let fraction = legacySavedProgress,
      boundsHeight > 1.0,
      attributedLength > 0
    else {
      return nil
    }
    pendingLegacySavedProgressRebase = false
    return fraction
  }

  public mutating func computePendingTargetPlainOffset(
    boundsHeight: Double,
    attributedLength: Int,
    plainTextLength: Int
  ) -> Int? {
    guard
      pendingInitialProgressRestore,
      initialProgressUnit != "scroll",
      boundsHeight > 1.0,
      attributedLength > 0,
      plainTextLength > 0,
      initialProgress > 0.000001,
      initialProgress < 0.999999
    else {
      return nil
    }
    let targetOffset = max(0, min(plainTextLength, Int((initialProgress * Double(plainTextLength)).rounded())))
    lastReportedProgress = initialProgress
    pendingInitialProgressRestore = false
    return targetOffset
  }

  public mutating func computePendingTargetY(
    boundsHeight: Double,
    attributedLength: Int,
    contentHeight: Double
  ) -> Double? {
    guard pendingInitialProgressRestore, boundsHeight > 1.0, attributedLength > 0 else {
      return nil
    }
    let scrollableHeight = max(0.0, contentHeight - boundsHeight)
    let targetY = scrollableHeight * initialProgress
    lastReportedProgress = initialProgress
    pendingInitialProgressRestore = false
    return targetY
  }

  public mutating func enqueueScrollRequest(
    requestId: Int,
    offset: Int?,
    progress: Double?,
    progressUnit: String? = nil
  ) -> Bool {
    if requestId == lastScrollRequestId { return false }
    pendingScrollRequest = PendingScrollRequest(
      requestId: requestId,
      offset: offset,
      progress: progress,
      progressUnit: progressUnit
    )
    return true
  }

  public mutating func clearPendingScrollRequest() {
    pendingScrollRequest = nil
  }

  public mutating func consumePendingScrollRequest(
    boundsHeight: Double,
    attributedLength: Int
  ) -> PendingScrollRequest? {
    guard
      let request = pendingScrollRequest,
      boundsHeight > 1.0,
      attributedLength > 0
    else {
      return nil
    }
    pendingScrollRequest = nil
    lastScrollRequestId = request.requestId
    pendingInitialProgressRestore = false
    hasUserScrolled = true
    return request
  }

  public mutating func recordProgrammaticJumpSettled(
    contentOffsetY: Double,
    contentHeight: Double,
    boundsHeight: Double,
    topVisiblePlainOffset: Int? = nil,
    plainTextLength: Int = 0
  ) -> SettledScrollProgress {
    let scrollableHeight = max(0.0, contentHeight - boundsHeight)
    let scrollable = scrollableHeight > 1.0
    let rawProgress: Double
    var isBottomEndpoint = false
    if !scrollable {
      rawProgress = 0.0
    } else if contentOffsetY <= 1.0 {
      rawProgress = 0.0
    } else if contentOffsetY >= scrollableHeight - 2.0 {
      rawProgress = 1.0
      isBottomEndpoint = true
    } else if plainTextLength > 0, let topOffset = topVisiblePlainOffset {
      rawProgress = max(0.0, min(1.0, Double(topOffset) / Double(plainTextLength)))
    } else {
      rawProgress = max(0.0, min(1.0, contentOffsetY / scrollableHeight))
    }
    let roundedRaw = (rawProgress * 1000000.0).rounded() / 1000000.0
    let rounded = isBottomEndpoint ? roundedRaw : min(0.999998, roundedRaw)
    lastReportedProgress = rounded
    return SettledScrollProgress(progress: rounded, scrollable: scrollable)
  }

  public mutating func markScrollRequestHandled(requestId: Int, hasContent: Bool) -> Bool {
    if requestId == lastScrollRequestId { return false }
    lastScrollRequestId = requestId
    pendingScrollRequest = nil
    guard hasContent else { return false }
    pendingInitialProgressRestore = false
    hasUserScrolled = true
    return true
  }

  public mutating func recordUserScroll(
    contentOffsetY: Double,
    contentHeight: Double,
    boundsHeight: Double,
    attributedLength: Int,
    topVisiblePlainOffset: Int? = nil,
    plainTextLength: Int = 0,
    forceEmit: Bool = false
  ) -> Double? {
    if pendingInitialProgressRestore || isReflowInProgress { return nil }
    hasUserScrolled = true
    let scrollableHeight = contentHeight - boundsHeight
    if scrollableHeight <= 1.0 {
      return nil
    }
    let rawProgress: Double
    var isBottomEndpoint = false
    if contentOffsetY <= 1.0 {
      rawProgress = 0.0
    } else if contentOffsetY >= scrollableHeight - 2.0 {
      rawProgress = 1.0
      isBottomEndpoint = true
    } else if plainTextLength > 0, let topOffset = topVisiblePlainOffset {
      rawProgress = max(0.0, min(1.0, Double(topOffset) / Double(plainTextLength)))
    } else {
      rawProgress = max(0.0, min(1.0, contentOffsetY / scrollableHeight))
    }
    let roundedRaw = (rawProgress * 1000000.0).rounded() / 1000000.0
    let rounded = isBottomEndpoint ? roundedRaw : min(0.999998, roundedRaw)
    if
      lastReportedProgress < 0 ||
      abs(rounded - lastReportedProgress) >= 0.002 ||
      rounded == 0.0 ||
      rounded == 1.0 ||
      (forceEmit && rounded != lastReportedProgress)
    {
      lastReportedProgress = rounded
      return rounded
    }
    return nil
  }

  public static func resolveTapAction(
    hasActiveSelection: Bool,
    isDraggingOrDecelerating: Bool,
    retryMediaId: String?,
    tappedHighlight: (id: String, startOffset: Int, endOffset: Int)?
  ) -> ReaderTapAction {
    if hasActiveSelection || isDraggingOrDecelerating {
      return .none
    }
    if let mediaId = retryMediaId, !mediaId.isEmpty {
      return .retryMedia(mediaId: mediaId)
    }
    if let hl = tappedHighlight, !hl.id.isEmpty {
      return .highlightTap(id: hl.id, startOffset: hl.startOffset, endOffset: hl.endOffset)
    }
    return .backgroundTap
  }

  private mutating func resetForDocumentSwitch() {
    pendingInitialProgressRestore = true
    pendingLegacySavedProgressRebase = legacySavedProgress != nil
    hasUserScrolled = false
    lastScrollRequestId = -1
    lastReportedProgress = initialProgress
    isReflowInProgress = false
    reflowAnchorPlainOffset = nil
  }
}
