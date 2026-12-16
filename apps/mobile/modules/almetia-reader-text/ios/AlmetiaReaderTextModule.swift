import ExpoModulesCore
import Foundation

public final class AlmetiaReaderTextModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AlmetiaReaderText")

    Function("measureSelectionParity") { (plainText: String, ranges: [[String: Int]]) -> [String: Any] in
      let started = CFAbsoluteTimeGetCurrent()
      let nsText = plainText as NSString
      let utf16Length = nsText.length
      var slices: [[String: Any]] = []
      slices.reserveCapacity(ranges.count)

      for entry in ranges {
        let start = entry["startOffset"] ?? 0
        let end = entry["endOffset"] ?? 0
        let safeStart = max(0, min(start, utf16Length))
        let safeEnd = max(safeStart, min(end, utf16Length))
        let nsRange = NSRange(location: safeStart, length: safeEnd - safeStart)
        let exact = nsText.substring(with: nsRange)
        slices.append([
          "startOffset": safeStart,
          "endOffset": safeEnd,
          "exact": exact,
        ])
      }

      let elapsedMs = (CFAbsoluteTimeGetCurrent() - started) * 1000.0
      return [
        "substrate": "uitextview_native_module",
        "utf16Length": utf16Length,
        "elapsedMs": elapsedMs,
        "slices": slices,
      ]
    }

    View(AlmetiaReaderTextView.self) {
      Events(
        "onSelectionChange",
        "onHighlightAction",
        "onScrollProgress",
        "onRetryMedia",
        "onHighlightTap",
        "onBackgroundTap",
        "onScrollJumpSettled",
        "onInitialProgressSettled",
        "onViewportProgressChange"
      )

      Prop("documentKey") { (view: AlmetiaReaderTextView, value: String?) in
        view.setDocumentKey(value)
      }

      Prop("plainText") { (view: AlmetiaReaderTextView, value: String) in
        view.setPlainText(value)
      }

      Prop("blocks") { (view: AlmetiaReaderTextView, value: [[String: Any]]) in
        view.setBlocks(value)
      }

      Prop("highlights") { (view: AlmetiaReaderTextView, value: [[String: Any]]) in
        view.setHighlights(value)
      }

      Prop("matches") { (view: AlmetiaReaderTextView, value: [[String: Any]]) in
        view.setMatches(value)
      }

      Prop("media") { (view: AlmetiaReaderTextView, value: [[String: Any]]) in
        view.setMedia(value)
      }

      Prop("scrollRequest") { (view: AlmetiaReaderTextView, value: [String: Any]?) in
        view.setScrollRequest(value)
      }

      Prop("initialProgress") { (view: AlmetiaReaderTextView, value: Double?) in
        view.setInitialProgress(value)
      }

      Prop("initialProgressUnit") { (view: AlmetiaReaderTextView, value: String?) in
        view.setInitialProgressUnit(value)
      }

      Prop("legacySavedProgress") { (view: AlmetiaReaderTextView, value: Double?) in
        view.setLegacySavedProgress(value)
      }

      Prop("fontSize") { (view: AlmetiaReaderTextView, value: Double) in
        view.setFontSize(value)
      }

      Prop("lineHeightMultiple") { (view: AlmetiaReaderTextView, value: Double) in
        view.setLineHeightMultiple(value)
      }

      Prop("fontFamily") { (view: AlmetiaReaderTextView, value: String) in
        view.setFontFamily(value)
      }

      Prop("horizontalMargin") { (view: AlmetiaReaderTextView, value: Double) in
        view.setHorizontalMargin(value)
      }

      Prop("maxContentWidth") { (view: AlmetiaReaderTextView, value: Double?) in
        view.setMaxContentWidth(value)
      }

      Prop("textColor") { (view: AlmetiaReaderTextView, value: String) in
        view.setTextColorHex(value)
      }

      Prop("mutedColor") { (view: AlmetiaReaderTextView, value: String) in
        view.setMutedColorHex(value)
      }

      Prop("backgroundColorHex") { (view: AlmetiaReaderTextView, value: String) in
        view.setBackgroundColorHex(value)
      }
    }
  }
}
