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
  public let mediaSlotId: String?
  public let mediaFraction: Double?

  public init(
    requestId: Int,
    offset: Int?,
    progress: Double?,
    progressUnit: String? = nil,
    mediaSlotId: String? = nil,
    mediaFraction: Double? = nil
  ) {
    self.requestId = requestId
    self.offset = offset
    self.progress = progress
    self.progressUnit = progressUnit
    self.mediaSlotId = mediaSlotId
    self.mediaFraction = mediaFraction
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

public struct SettledOffsetJump: Equatable {
  public let requestId: Int
  public let offset: Int
  public var progress: Double
  public var scrollable: Bool
  public var settledOffsetY: Double

  public init(
    requestId: Int,
    offset: Int,
    progress: Double,
    scrollable: Bool,
    settledOffsetY: Double
  ) {
    self.requestId = requestId
    self.offset = offset
    self.progress = progress
    self.scrollable = scrollable
    self.settledOffsetY = settledOffsetY
  }
}

public struct ReconciledJumpProgress: Equatable {
  public let requestId: Int
  public let progress: Double
  public let scrollable: Bool

  public init(requestId: Int, progress: Double, scrollable: Bool) {
    self.requestId = requestId
    self.progress = progress
    self.scrollable = scrollable
  }
}

public struct ReflowReconcileResult: Equatable {
  public let jumpSettled: ReconciledJumpProgress?
  public let viewportChanged: SettledScrollProgress?

  public init(
    jumpSettled: ReconciledJumpProgress?,
    viewportChanged: SettledScrollProgress?
  ) {
    self.jumpSettled = jumpSettled
    self.viewportChanged = viewportChanged
  }
}

public enum ReflowAnchorMode: Equatable {
  case bottomEndpoint
  case pinnedOffset(Int)
  case live
}

public struct ReaderScrollRestoreState: Equatable {
  public private(set) var documentKey: String? = nil
  public private(set) var initialProgress: Double = 0.0
  public private(set) var initialProgressUnit: String = "utf16"
  public private(set) var legacySavedProgress: Double? = nil
  public private(set) var pendingLegacySavedProgressRebase: Bool = false
  public private(set) var hasEmittedNonScrollableLegacyRebase: Bool = false
  public private(set) var deferredLegacyInitialProgress: Double? = nil
  public private(set) var pendingInitialProgressRestore: Bool = true
  public private(set) var hasUserScrolled: Bool = false
  public private(set) var lastScrollRequestId: Int = -1
  public private(set) var pendingScrollRequest: PendingScrollRequest? = nil
  public private(set) var lastReportedProgress: Double = -1.0
  public private(set) var isReflowInProgress: Bool = false
  public private(set) var reflowAnchorPlainOffset: Int? = nil
  public private(set) var settledOffsetJump: SettledOffsetJump? = nil
  public private(set) var bottomAnchorOffsetY: Double? = nil
  public private(set) var pinnedPlainOffset: Int? = nil
  public private(set) var pinnedPlainProgress: Double? = nil
  public private(set) var pinnedOffsetY: Double? = nil
  public private(set) var lastEmittedViewportProgress: SettledScrollProgress? = nil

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
    if pendingInitialProgressRestore || (deferredLegacyInitialProgress != nil && !hasUserScrolled) {
      reflowAnchorPlainOffset = nil
    } else {
      reflowAnchorPlainOffset = anchorPlainOffset
    }
  }

  public mutating func finishReflow() -> Int? {
    isReflowInProgress = false
    if pendingInitialProgressRestore || (deferredLegacyInitialProgress != nil && !hasUserScrolled) {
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
      deferredLegacyInitialProgress = nil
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
      deferredLegacyInitialProgress = nil
      return true
    }
    return false
  }

  public mutating func setLegacySavedProgress(_ value: Double?) -> Bool {
    let next: Double? = value.flatMap { $0 > 0.0 ? max(0.0, min(1.0, $0)) : nil }
    if next == legacySavedProgress { return false }
    legacySavedProgress = next
    pendingLegacySavedProgressRebase = next != nil
    hasEmittedNonScrollableLegacyRebase = false
    return pendingLegacySavedProgressRebase
  }

  public mutating func consumePendingLegacySavedProgress(
    boundsHeight: Double,
    attributedLength: Int,
    contentHeight: Double? = nil
  ) -> Double? {
    guard
      pendingLegacySavedProgressRebase,
      let fraction = legacySavedProgress,
      boundsHeight > 1.0,
      attributedLength > 0
    else {
      return nil
    }
    if let height = contentHeight, (height - boundsHeight) <= 1.0 {
      if hasEmittedNonScrollableLegacyRebase {
        return nil
      }
      hasEmittedNonScrollableLegacyRebase = true
      return fraction
    }
    pendingLegacySavedProgressRebase = false
    hasEmittedNonScrollableLegacyRebase = false
    return fraction
  }

  public mutating func consumeDeferredLegacyInitialProgress(
    boundsHeight: Double,
    attributedLength: Int,
    contentHeight: Double
  ) -> Double? {
    guard
      !hasUserScrolled,
      let fraction = deferredLegacyInitialProgress,
      boundsHeight > 1.0,
      attributedLength > 0,
      (contentHeight - boundsHeight) > 1.0
    else {
      return nil
    }
    deferredLegacyInitialProgress = nil
    return fraction
  }

  public mutating func promoteDeferredLegacyToRebaseIfNeeded() {
    guard let fraction = deferredLegacyInitialProgress else { return }
    deferredLegacyInitialProgress = nil
    if legacySavedProgress == nil {
      legacySavedProgress = fraction
    }
    pendingLegacySavedProgressRebase = true
    hasEmittedNonScrollableLegacyRebase = false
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
    progressUnit: String? = nil,
    mediaSlotId: String? = nil,
    mediaFraction: Double? = nil
  ) -> Bool {
    if requestId == lastScrollRequestId { return false }
    pendingScrollRequest = PendingScrollRequest(
      requestId: requestId,
      offset: offset,
      progress: progress,
      progressUnit: progressUnit,
      mediaSlotId: mediaSlotId,
      mediaFraction: mediaFraction
    )
    return true
  }

  public mutating func clearPendingScrollRequest() {
    pendingScrollRequest = nil
    settledOffsetJump = nil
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
    if request.progressUnit != "scroll" {
      promoteDeferredLegacyToRebaseIfNeeded()
    }
    hasUserScrolled = true
    settledOffsetJump = nil
    bottomAnchorOffsetY = nil
    pinnedPlainOffset = nil
    pinnedPlainProgress = nil
    pinnedOffsetY = nil
    return request
  }

  public mutating func clearTransientAnchorsForUserDrag() {
    settledOffsetJump = nil
    bottomAnchorOffsetY = nil
    pinnedPlainOffset = nil
    pinnedPlainProgress = nil
    pinnedOffsetY = nil
  }

  public mutating func recordInitialProgressSettled(
    contentOffsetY: Double,
    contentHeight: Double,
    boundsHeight: Double,
    topVisiblePlainOffset: Int? = nil,
    plainTextLength: Int = 0,
    isBottomTarget: Bool = false,
    targetPlainOffset: Int? = nil,
    targetProgress: Double? = nil,
    hasMediaAnchor: Bool = false
  ) -> SettledScrollProgress {
    let rawPinnedProgress: Double? =
      !isBottomTarget && targetPlainOffset != nil && initialProgressUnit != "scroll" && plainTextLength > 0
      ? (targetProgress ?? initialProgress)
      : nil
    let pinnedProgress: Double? = rawPinnedProgress.flatMap { value in
      let clamped = max(0.0, min(1.0, value))
      return clamped > 0.000001 && clamped < 0.999999 ? clamped : nil
    }
    let settled = recordProgrammaticJumpSettled(
      contentOffsetY: contentOffsetY,
      contentHeight: contentHeight,
      boundsHeight: boundsHeight,
      topVisiblePlainOffset: topVisiblePlainOffset,
      plainTextLength: plainTextLength,
      pinnedUtf16Progress: pinnedProgress
    )
    if initialProgressUnit == "scroll" && initialProgress > 0.0 && !settled.scrollable {
      deferredLegacyInitialProgress = initialProgress
    } else {
      deferredLegacyInitialProgress = nil
    }
    lastEmittedViewportProgress = settled
    settledOffsetJump = nil
    if isBottomTarget {
      bottomAnchorOffsetY = contentOffsetY
      pinnedPlainOffset = nil
      pinnedPlainProgress = nil
      pinnedOffsetY = nil
    } else if let targetOffset = targetPlainOffset, plainTextLength > 0 {
      bottomAnchorOffsetY = nil
      pinnedPlainOffset = max(0, min(plainTextLength, targetOffset))
      pinnedPlainProgress = pinnedProgress
      pinnedOffsetY = contentOffsetY
    } else if settled.scrollable, initialProgressUnit == "scroll", initialProgress > 0.000001 {
      bottomAnchorOffsetY = nil
      if hasMediaAnchor {
        pinnedPlainOffset = nil
        pinnedPlainProgress =
          plainTextLength > 0 && settled.progress > 0.000001 && settled.progress < 0.999999
          ? settled.progress
          : nil
        pinnedOffsetY = contentOffsetY
      } else if plainTextLength > 0, let topOffset = topVisiblePlainOffset, settled.progress > 0.000001, settled.progress < 0.999999 {
        pinnedPlainOffset = max(0, min(plainTextLength, topOffset))
        pinnedPlainProgress = settled.progress
        pinnedOffsetY = contentOffsetY
      } else {
        pinnedPlainOffset = nil
        pinnedPlainProgress = nil
        pinnedOffsetY = nil
      }
    } else {
      bottomAnchorOffsetY = nil
      pinnedPlainOffset = nil
      pinnedPlainProgress = nil
      pinnedOffsetY = nil
    }
    return settled
  }

  public mutating func recordSettledScrollRequest(
    request: PendingScrollRequest,
    contentOffsetY: Double,
    contentHeight: Double,
    boundsHeight: Double,
    topVisiblePlainOffset: Int? = nil,
    plainTextLength: Int = 0,
    hasMediaAnchor: Bool = false
  ) -> SettledScrollProgress {
    let pinnedProgressForRequest: Double?
    if
      let progress = request.progress,
      request.progressUnit != "scroll",
      plainTextLength > 0
    {
      let clamped = max(0.0, min(1.0, progress))
      pinnedProgressForRequest = clamped > 0.000001 && clamped < 0.999999 ? clamped : nil
    } else {
      pinnedProgressForRequest = nil
    }
    let settled = recordProgrammaticJumpSettled(
      contentOffsetY: contentOffsetY,
      contentHeight: contentHeight,
      boundsHeight: boundsHeight,
      topVisiblePlainOffset: topVisiblePlainOffset,
      plainTextLength: plainTextLength,
      pinnedUtf16Progress: pinnedProgressForRequest
    )
    if request.progressUnit == "scroll" && settled.scrollable {
      deferredLegacyInitialProgress = nil
      pendingLegacySavedProgressRebase = false
      hasEmittedNonScrollableLegacyRebase = false
    }
    lastEmittedViewportProgress = settled
    if request.progress == nil, let offset = request.offset {
      settledOffsetJump = SettledOffsetJump(
        requestId: request.requestId,
        offset: max(0, offset),
        progress: settled.progress,
        scrollable: settled.scrollable,
        settledOffsetY: contentOffsetY
      )
      bottomAnchorOffsetY = nil
      pinnedPlainOffset = nil
      pinnedPlainProgress = nil
      pinnedOffsetY = nil
    } else if let progress = request.progress {
      settledOffsetJump = nil
      let clamped = max(0.0, min(1.0, progress))
      if clamped >= 0.999999 {
        bottomAnchorOffsetY = contentOffsetY
        pinnedPlainOffset = nil
        pinnedPlainProgress = nil
        pinnedOffsetY = nil
      } else if request.progressUnit != "scroll", clamped > 0.000001 {
        bottomAnchorOffsetY = nil
        if hasMediaAnchor {
          pinnedPlainOffset = nil
          pinnedPlainProgress = plainTextLength > 0 ? clamped : nil
          pinnedOffsetY = contentOffsetY
        } else if plainTextLength > 0 {
          pinnedPlainOffset = max(0, min(plainTextLength, Int((clamped * Double(plainTextLength)).rounded())))
          pinnedPlainProgress = clamped
          pinnedOffsetY = contentOffsetY
        } else {
          pinnedPlainOffset = nil
          pinnedPlainProgress = nil
          pinnedOffsetY = nil
        }
      } else if request.progressUnit == "scroll", settled.scrollable, clamped > 0.000001 {
        bottomAnchorOffsetY = nil
        if hasMediaAnchor {
          pinnedPlainOffset = nil
          pinnedPlainProgress =
            plainTextLength > 0 && settled.progress > 0.000001 && settled.progress < 0.999999
            ? settled.progress
            : nil
          pinnedOffsetY = contentOffsetY
        } else if plainTextLength > 0, let topOffset = topVisiblePlainOffset, settled.progress > 0.000001, settled.progress < 0.999999 {
          pinnedPlainOffset = max(0, min(plainTextLength, topOffset))
          pinnedPlainProgress = settled.progress
          pinnedOffsetY = contentOffsetY
        } else {
          pinnedPlainOffset = nil
          pinnedPlainProgress = nil
          pinnedOffsetY = nil
        }
      } else {
        bottomAnchorOffsetY = nil
        pinnedPlainOffset = nil
        pinnedPlainProgress = nil
        pinnedOffsetY = nil
      }
    } else {
      settledOffsetJump = nil
      bottomAnchorOffsetY = nil
      pinnedPlainOffset = nil
      pinnedPlainProgress = nil
      pinnedOffsetY = nil
    }
    return settled
  }

  public mutating func resolveReflowAnchorMode(
    currentOffsetY: Double,
    currentMaxOffsetY: Double,
    plainTextIsEmpty: Bool
  ) -> ReflowAnchorMode {
    func matchesExpectedOffset(_ expectedY: Double) -> Bool {
      if abs(currentOffsetY - expectedY) <= 1.5 {
        return true
      }
      if expectedY > currentMaxOffsetY && abs(currentOffsetY - currentMaxOffsetY) <= 1.5 {
        return true
      }
      return false
    }

    if let jump = settledOffsetJump {
      if !matchesExpectedOffset(jump.settledOffsetY) {
        settledOffsetJump = nil
      } else if !plainTextIsEmpty {
        return .pinnedOffset(jump.offset)
      }
    }
    if let bottomY = bottomAnchorOffsetY {
      if !matchesExpectedOffset(bottomY) {
        bottomAnchorOffsetY = nil
      } else {
        return .bottomEndpoint
      }
    }
    if let expectedY = pinnedOffsetY {
      if !matchesExpectedOffset(expectedY) {
        pinnedPlainOffset = nil
        pinnedPlainProgress = nil
        pinnedOffsetY = nil
      } else if let offset = pinnedPlainOffset, !plainTextIsEmpty {
        return .pinnedOffset(offset)
      }
    }
    return .live
  }

  public mutating func reconcileAfterReflow(
    contentOffsetY: Double,
    contentHeight: Double,
    boundsHeight: Double,
    topVisiblePlainOffset: Int? = nil,
    plainTextLength: Int = 0,
    restoredPlainOffset: Int? = nil,
    usedMediaAnchor: Bool = false
  ) -> ReflowReconcileResult {
    let hasPinnedMediaAnchor = usedMediaAnchor && pinnedPlainOffset == nil && pinnedOffsetY != nil
    let activePinnedProgress: Double? =
      settledOffsetJump == nil && bottomAnchorOffsetY == nil && (pinnedPlainOffset != nil || hasPinnedMediaAnchor)
      ? pinnedPlainProgress
      : nil
    let postReflow = recordProgrammaticJumpSettled(
      contentOffsetY: contentOffsetY,
      contentHeight: contentHeight,
      boundsHeight: boundsHeight,
      topVisiblePlainOffset: topVisiblePlainOffset,
      plainTextLength: plainTextLength,
      pinnedUtf16Progress: activePinnedProgress
    )
    var jumpResult: ReconciledJumpProgress? = nil
    if var jump = settledOffsetJump {
      jump.settledOffsetY = contentOffsetY
      if abs(postReflow.progress - jump.progress) > 0.000001 || postReflow.scrollable != jump.scrollable {
        jump.progress = postReflow.progress
        jump.scrollable = postReflow.scrollable
        jumpResult = ReconciledJumpProgress(
          requestId: jump.requestId,
          progress: postReflow.progress,
          scrollable: postReflow.scrollable
        )
      }
      settledOffsetJump = jump
    } else if bottomAnchorOffsetY != nil {
      bottomAnchorOffsetY = contentOffsetY
    } else if pinnedPlainOffset != nil || hasPinnedMediaAnchor {
      pinnedOffsetY = contentOffsetY
    } else {
      if pinnedPlainOffset == nil && pinnedOffsetY != nil {
        pinnedPlainProgress = nil
        pinnedOffsetY = nil
      }
      if !usedMediaAnchor, let restoredOffset = restoredPlainOffset, plainTextLength > 0 {
        let scrollableHeight = max(0.0, contentHeight - boundsHeight)
        if scrollableHeight > 1.0 && contentOffsetY >= scrollableHeight - 2.0 {
          pinnedPlainOffset = max(0, min(plainTextLength, restoredOffset))
          pinnedPlainProgress = nil
          pinnedOffsetY = contentOffsetY
        }
      }
    }

    var viewportResult: SettledScrollProgress? = nil
    if let previous = lastEmittedViewportProgress {
      if abs(postReflow.progress - previous.progress) > 0.000001 || postReflow.scrollable != previous.scrollable {
        lastEmittedViewportProgress = postReflow
        viewportResult = postReflow
      }
    } else {
      lastEmittedViewportProgress = postReflow
      viewportResult = postReflow
    }
    return ReflowReconcileResult(
      jumpSettled: jumpResult,
      viewportChanged: viewportResult
    )
  }

  public mutating func recordProgrammaticJumpSettled(
    contentOffsetY: Double,
    contentHeight: Double,
    boundsHeight: Double,
    topVisiblePlainOffset: Int? = nil,
    plainTextLength: Int = 0,
    pinnedUtf16Progress: Double? = nil
  ) -> SettledScrollProgress {
    let scrollableHeight = max(0.0, contentHeight - boundsHeight)
    let scrollable = scrollableHeight > 1.0
    let rawProgress: Double
    var isBottomEndpoint = false
    if !scrollable {
      rawProgress = 0.0
    } else if contentOffsetY > 1.0 && contentOffsetY >= scrollableHeight - 2.0 {
      rawProgress = 1.0
      isBottomEndpoint = true
    } else if let pinned = pinnedUtf16Progress, pinned > 0.000001, pinned < 0.999999 {
      rawProgress = pinned
    } else if contentOffsetY <= 1.0 {
      rawProgress = 0.0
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
    settledOffsetJump = nil
    pinnedPlainOffset = nil
    pinnedPlainProgress = nil
    pinnedOffsetY = nil
    let scrollableHeight = contentHeight - boundsHeight
    if scrollableHeight <= 1.0 {
      bottomAnchorOffsetY = nil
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
    bottomAnchorOffsetY = isBottomEndpoint ? contentOffsetY : nil
    let roundedRaw = (rawProgress * 1000000.0).rounded() / 1000000.0
    let rounded = isBottomEndpoint ? roundedRaw : min(0.999998, roundedRaw)
    lastEmittedViewportProgress = SettledScrollProgress(progress: rounded, scrollable: true)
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
    deferredLegacyInitialProgress = nil
    pendingLegacySavedProgressRebase = legacySavedProgress != nil
    hasEmittedNonScrollableLegacyRebase = false
    hasUserScrolled = false
    lastScrollRequestId = -1
    lastReportedProgress = initialProgress
    isReflowInProgress = false
    reflowAnchorPlainOffset = nil
    settledOffsetJump = nil
    bottomAnchorOffsetY = nil
    pinnedPlainOffset = nil
    pinnedPlainProgress = nil
    pinnedOffsetY = nil
    lastEmittedViewportProgress = nil
  }
}
