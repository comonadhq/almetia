import Foundation

public struct ReaderAttachmentOffsetMapper {
  public let plainTextLength: Int
  public let sortedOffsets: [Int]

  public var nativeTextLength: Int {
    plainTextLength + sortedOffsets.count
  }

  public init(plainTextLength: Int, attachmentPlainOffsets: [Int]) {
    let safeLength = max(0, plainTextLength)
    self.plainTextLength = safeLength
    self.sortedOffsets = attachmentPlainOffsets
      .map { max(0, min($0, safeLength)) }
      .sorted()
  }

  public func plainOffsetToNative(_ plainOffset: Int) -> Int {
    let clamped = max(0, min(plainOffset, plainTextLength))
    var count = 0
    for offset in sortedOffsets {
      if offset <= clamped {
        count += 1
      } else {
        break
      }
    }
    return clamped + count
  }

  public func nativeOffsetToPlain(_ nativeOffset: Int) -> Int {
    let clamped = max(0, min(nativeOffset, nativeTextLength))
    var attachmentsBefore = 0
    for (index, plainOffset) in sortedOffsets.enumerated() {
      let nativeAttachmentPos = plainOffset + index
      if nativeAttachmentPos < clamped {
        attachmentsBefore += 1
      } else {
        break
      }
    }
    return clamped - attachmentsBefore
  }

  public func nativeRangeToPlainRange(location: Int, length: Int) -> (start: Int, end: Int) {
    let start = nativeOffsetToPlain(location)
    let end = nativeOffsetToPlain(location + max(0, length))
    return (start, max(start, end))
  }

  public func extractPlainRange(
    plainText: NSString,
    nativeRange: NSRange
  ) -> (start: Int, end: Int, exact: String)? {
    guard nativeRange.location != NSNotFound, nativeRange.length > 0 else {
      return nil
    }
    let mapped = nativeRangeToPlainRange(
      location: nativeRange.location,
      length: nativeRange.length
    )
    guard mapped.end > mapped.start, mapped.end <= plainText.length else {
      return nil
    }
    let sliceRange = NSRange(location: mapped.start, length: mapped.end - mapped.start)
    let exact = plainText.substring(with: sliceRange)
    return (mapped.start, mapped.end, exact)
  }
}
