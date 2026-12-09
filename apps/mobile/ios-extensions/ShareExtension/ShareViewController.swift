import Foundation
import ImageIO
import SwiftUI
import UIKit
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
  private static let maxMediaBytes = 10_485_760
  private static let maxDecodedPixels = 40_000_000
  private static let maxTranscodeDimension = 4096
  private static let fallbackTranscodeDimension = 2048
  private static let previewThumbnailMaxPixelSize = 480
  private static let jpegQualitySteps: [CGFloat] = [0.85, 0.75, 0.65, 0.50]

  private var hostingController: UIHostingController<ShareExtensionView>?
  private var stagedTempImageUrl: URL?

  deinit {
    cleanupTempImage()
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = GeistTokens.uiBackground

    let snapshot = ShareAppGroupStore.loadSnapshot()
    extractSharedPayload { [weak self] payload in
      DispatchQueue.main.async {
        guard let self = self else { return }
        if case .image(let draft) = payload {
          self.stagedTempImageUrl = draft.tempFileUrl
        }
        self.mountSwiftUI(payload: payload, snapshot: snapshot)
      }
    }
  }

  private func mountSwiftUI(
    payload: SharedDraftPayload,
    snapshot: ShareProjectsSnapshot?
  ) {
    let rootView = ShareExtensionView(
      payload: payload,
      snapshot: snapshot,
      onSaved: { [weak self] in
        self?.finishExtension()
      },
      onCancel: { [weak self] in
        self?.cancelExtension()
      }
    )

    let controller = UIHostingController(rootView: rootView)
    addChild(controller)
    controller.view.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(controller.view)
    NSLayoutConstraint.activate([
      controller.view.topAnchor.constraint(equalTo: view.topAnchor),
      controller.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
      controller.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      controller.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
    ])
    controller.didMove(toParent: self)
    hostingController = controller
  }

  private func cleanupTempImage() {
    if let tempUrl = stagedTempImageUrl {
      try? FileManager.default.removeItem(at: tempUrl)
      stagedTempImageUrl = nil
    }
  }

  private func finishExtension() {
    cleanupTempImage()
    extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
  }

  private func cancelExtension() {
    cleanupTempImage()
    let cancelError = NSError(
      domain: "com.almetia.app.share-extension",
      code: NSUserCancelledError,
      userInfo: nil
    )
    extensionContext?.cancelRequest(withError: cancelError)
  }

  private func extractSharedPayload(completion: @escaping (SharedDraftPayload) -> Void) {
    guard let inputItems = extensionContext?.inputItems as? [NSExtensionItem] else {
      completion(.empty)
      return
    }

    let providers = inputItems.flatMap { $0.attachments ?? [] }
    let attributedTitle = inputItems
      .compactMap { $0.attributedTitle?.string ?? $0.attributedContentText?.string }
      .first?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

    if let imageProvider = providers.first(where: {
      $0.hasItemConformingToTypeIdentifier(UTType.image.identifier)
    }) {
      Self.loadImagePayload(
        provider: imageProvider,
        fallbackTitle: attributedTitle,
        completion: completion
      )
      return
    }

    if let urlProvider = providers.first(where: {
      $0.hasItemConformingToTypeIdentifier(UTType.url.identifier)
    }) {
      urlProvider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { item, _ in
        if let url = Self.extractHttpUrl(from: item) {
          completion(.url(url: url.absoluteString, title: attributedTitle))
          return
        }
        Self.loadFallbackText(providers: providers, fallbackTitle: attributedTitle, completion: completion)
      }
      return
    }

    Self.loadFallbackText(
      providers: providers,
      fallbackTitle: attributedTitle,
      completion: completion
    )
  }

  private static func loadImagePayload(
    provider: NSItemProvider,
    fallbackTitle: String,
    completion: @escaping (SharedDraftPayload) -> Void
  ) {
    provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { fileUrl, error in
      guard let fileUrl = fileUrl, error == nil else {
        completion(.unsupported(message: "Could not load the shared image."))
        return
      }
      let result: SharedDraftPayload = autoreleasepool {
        Self.prepareImageDraft(from: fileUrl, fallbackTitle: fallbackTitle)
      }
      completion(result)
    }
  }

  private static func prepareImageDraft(
    from sourceUrl: URL,
    fallbackTitle: String
  ) -> SharedDraftPayload {
    let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
    guard let imageSource = CGImageSourceCreateWithURL(sourceUrl as CFURL, sourceOptions as CFDictionary) else {
      return .unsupported(message: "Could not read this image format.")
    }

    let sourceUti = CGImageSourceGetType(imageSource) as String?
    if sourceUti == UTType.svg.identifier {
      return .unsupported(message: "SVG images are not supported.")
    }

    let properties = CGImageSourceCopyPropertiesAtIndex(imageSource, 0, nil) as? [CFString: Any]
    let rawWidth = (properties?[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
    let rawHeight = (properties?[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
    let orientation = (properties?[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1
    let rotated = orientation >= 5 && orientation <= 8
    let pixelWidth = rotated ? rawHeight : rawWidth
    let pixelHeight = rotated ? rawWidth : rawHeight

    if pixelWidth <= 1 && pixelHeight <= 1 && (pixelWidth > 0 || pixelHeight > 0) {
      return .unsupported(message: "1x1 tracking images cannot be saved.")
    }

    let previewImage = Self.makePreviewImage(from: imageSource)
    let suggestedTitle = fallbackTitle.isEmpty
      ? sourceUrl.deletingPathExtension().lastPathComponent
      : fallbackTitle

    if let direct = Self.directMimeAndExtension(for: sourceUti),
       let attrs = try? FileManager.default.attributesOfItem(atPath: sourceUrl.path),
       let fileSize = (attrs[.size] as? NSNumber)?.intValue,
       fileSize > 0,
       fileSize <= maxMediaBytes,
       pixelWidth > 0,
       pixelHeight > 0,
       pixelWidth * pixelHeight <= maxDecodedPixels {
      if let tempFileUrl = Self.copySourceToTemp(sourceUrl: sourceUrl, fileExtension: direct.fileExtension) {
        return .image(
          SharedImageDraft(
            tempFileUrl: tempFileUrl,
            fileExtension: direct.fileExtension,
            mimeType: direct.mimeType,
            byteSize: fileSize,
            width: pixelWidth,
            height: pixelHeight,
            suggestedTitle: suggestedTitle,
            previewImage: previewImage
          )
        )
      }
      return .unsupported(message: "Could not stage image for saving.")
    }

    guard let transcoded = Self.transcodeToBoundedJpeg(imageSource: imageSource) else {
      return .unsupported(message: "Image exceeds the 10 MB upload limit.")
    }
    guard let tempFileUrl = Self.writeDataToTemp(data: transcoded.data, fileExtension: "jpg") else {
      return .unsupported(message: "Could not stage transcoded image.")
    }

    return .image(
      SharedImageDraft(
        tempFileUrl: tempFileUrl,
        fileExtension: "jpg",
        mimeType: "image/jpeg",
        byteSize: transcoded.data.count,
        width: transcoded.width,
        height: transcoded.height,
        suggestedTitle: suggestedTitle,
        previewImage: previewImage
      )
    )
  }

  private static func directMimeAndExtension(
    for uti: String?
  ) -> (mimeType: String, fileExtension: String)? {
    guard let uti = uti else { return nil }
    switch uti {
    case UTType.jpeg.identifier:
      return ("image/jpeg", "jpg")
    case UTType.png.identifier:
      return ("image/png", "png")
    case UTType.webP.identifier:
      return ("image/webp", "webp")
    case UTType.gif.identifier:
      return ("image/gif", "gif")
    case "public.avif":
      return ("image/avif", "avif")
    default:
      return nil
    }
  }

  private static func makePreviewImage(from imageSource: CGImageSource) -> UIImage? {
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: false,
      kCGImageSourceThumbnailMaxPixelSize: previewThumbnailMaxPixelSize,
    ]
    guard let cgImage = CGImageSourceCreateThumbnailAtIndex(imageSource, 0, options as CFDictionary) else {
      return nil
    }
    return UIImage(cgImage: cgImage)
  }

  private static func transcodeToBoundedJpeg(
    imageSource: CGImageSource
  ) -> (data: Data, width: Int, height: Int)? {
    let attempts: [(maxDim: Int, qualities: [CGFloat])] = [
      (maxTranscodeDimension, jpegQualitySteps),
      (fallbackTranscodeDimension, [0.70, 0.55]),
    ]
    for attempt in attempts {
      let thumbOptions: [CFString: Any] = [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceShouldCacheImmediately: false,
        kCGImageSourceThumbnailMaxPixelSize: attempt.maxDim,
      ]
      guard let cgImage = CGImageSourceCreateThumbnailAtIndex(
        imageSource,
        0,
        thumbOptions as CFDictionary
      ) else {
        continue
      }
      if cgImage.width <= 1 && cgImage.height <= 1 {
        return nil
      }
      for quality in attempt.qualities {
        let outputData = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
          outputData,
          UTType.jpeg.identifier as CFString,
          1,
          nil
        ) else {
          continue
        }
        let destOptions: [CFString: Any] = [
          kCGImageDestinationLossyCompressionQuality: quality,
        ]
        CGImageDestinationAddImage(destination, cgImage, destOptions as CFDictionary)
        if CGImageDestinationFinalize(destination),
           outputData.length > 0,
           outputData.length <= maxMediaBytes {
          return (outputData as Data, cgImage.width, cgImage.height)
        }
      }
    }
    return nil
  }

  private static func copySourceToTemp(sourceUrl: URL, fileExtension: String) -> URL? {
    let tempUrl = FileManager.default.temporaryDirectory.appendingPathComponent(
      "almetia-share-\(UUID().uuidString.lowercased()).\(fileExtension)",
      isDirectory: false
    )
    do {
      try FileManager.default.copyItem(at: sourceUrl, to: tempUrl)
      return tempUrl
    } catch {
      try? FileManager.default.removeItem(at: tempUrl)
      return nil
    }
  }

  private static func writeDataToTemp(data: Data, fileExtension: String) -> URL? {
    let tempUrl = FileManager.default.temporaryDirectory.appendingPathComponent(
      "almetia-share-\(UUID().uuidString.lowercased()).\(fileExtension)",
      isDirectory: false
    )
    do {
      try data.write(to: tempUrl, options: [.atomic])
      return tempUrl
    } catch {
      try? FileManager.default.removeItem(at: tempUrl)
      return nil
    }
  }

  private static func loadFallbackText(
    providers: [NSItemProvider],
    fallbackTitle: String,
    completion: @escaping (SharedDraftPayload) -> Void
  ) {
    guard let textProvider = providers.first(where: {
      $0.hasItemConformingToTypeIdentifier(UTType.plainText.identifier)
    }) else {
      completion(.empty)
      return
    }

    textProvider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { item, _ in
      let rawText = (item as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      switch classifySharedText(rawText) {
      case .empty:
        completion(.empty)
      case .url(let url, let title):
        let effectiveTitle = (title?.isEmpty == false ? title : nil) ?? fallbackTitle
        completion(.url(url: url, title: effectiveTitle))
      case .passage(let text, let sourceUrl):
        completion(.passage(text: text, sourceTitle: fallbackTitle, sourceUrl: sourceUrl))
      }
    }
  }

  private static func extractHttpUrl(from item: NSSecureCoding?) -> URL? {
    if let url = item as? URL, isHttpScheme(url) {
      return url
    }
    if let string = item as? String,
       let url = URL(string: string.trimmingCharacters(in: .whitespacesAndNewlines)),
       isHttpScheme(url) {
      return url
    }
    if let data = item as? Data,
       let string = String(data: data, encoding: .utf8),
       let url = URL(string: string.trimmingCharacters(in: .whitespacesAndNewlines)),
       isHttpScheme(url) {
      return url
    }
    return nil
  }

  private static func isHttpScheme(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased() else {
      return false
    }
    return scheme == "http" || scheme == "https"
  }
}
