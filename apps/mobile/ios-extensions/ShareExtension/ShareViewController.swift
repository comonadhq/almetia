import Foundation
import SwiftUI
import UIKit
import UniformTypeIdentifiers

@objc(ShareViewController)
final class ShareViewController: UIViewController {
  private var hostingController: UIHostingController<ShareExtensionView>?

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground

    let snapshot = ShareAppGroupStore.loadSnapshot()
    extractSharedPayload { [weak self] payload in
      DispatchQueue.main.async {
        guard let self = self else { return }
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

  private func finishExtension() {
    extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
  }

  private func cancelExtension() {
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
      guard !rawText.isEmpty else {
        completion(.empty)
        return
      }
      if let embeddedUrl = Self.detectFirstHttpUrl(in: rawText) {
        let remainder = rawText
          .replacingOccurrences(of: embeddedUrl.absoluteString, with: "")
          .trimmingCharacters(in: .whitespacesAndNewlines)
        let title = remainder.isEmpty ? fallbackTitle : remainder
        completion(.url(url: embeddedUrl.absoluteString, title: title))
        return
      }
      completion(.passage(text: rawText, sourceTitle: fallbackTitle))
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

  private static func detectFirstHttpUrl(in text: String) -> URL? {
    guard let detector = try? NSDataDetector(
      types: NSTextCheckingResult.CheckingType.link.rawValue
    ) else {
      return nil
    }
    let range = NSRange(text.startIndex..<text.endIndex, in: text)
    for match in detector.matches(in: text, options: [], range: range) {
      if let url = match.url, isHttpScheme(url) {
        return url
      }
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
