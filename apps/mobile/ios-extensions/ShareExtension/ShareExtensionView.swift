import Darwin
import Foundation
import SwiftUI
import UIKit

struct ShareProjectOption: Identifiable, Codable, Hashable {
  let id: String
  let name: String
}

struct ShareProjectsSnapshot: Codable {
  let version: Int
  let spaceId: String
  let updatedAt: String
  let projects: [ShareProjectOption]
}

struct ShareRecentProjectsRecord: Codable {
  let version: Int
  let spaceId: String
  let updatedAt: String
  let projectIds: [String]
}

struct SharedImageDraft: Equatable {
  let tempFileUrl: URL
  let fileExtension: String
  let mimeType: String
  let byteSize: Int
  let width: Int?
  let height: Int?
  let suggestedTitle: String
  let previewImage: UIImage?

  static func == (lhs: SharedImageDraft, rhs: SharedImageDraft) -> Bool {
    lhs.tempFileUrl == rhs.tempFileUrl &&
      lhs.fileExtension == rhs.fileExtension &&
      lhs.mimeType == rhs.mimeType &&
      lhs.byteSize == rhs.byteSize &&
      lhs.width == rhs.width &&
      lhs.height == rhs.height &&
      lhs.suggestedTitle == rhs.suggestedTitle
  }
}

enum SharedDraftPayload: Equatable {
  case url(url: String, title: String)
  case passage(text: String, sourceTitle: String, sourceUrl: String?)
  case image(SharedImageDraft)
  case unsupported(message: String)
  case empty
}

struct PendingUrlCaptureRecord: Encodable {
  let version: Int = 1
  let captureId: String
  let spaceId: String
  let kind: String = "url"
  let url: String
  let title: String?
  let projectId: String?
  let createdAt: String
}

struct PendingPassageCaptureRecord: Encodable {
  let version: Int = 1
  let captureId: String
  let spaceId: String
  let kind: String = "passage"
  let text: String
  let note: String?
  let sourceTitle: String?
  let sourceUrl: String?
  let projectId: String?
  let createdAt: String
}

struct PendingImageCaptureRecord: Encodable {
  let version: Int = 1
  let captureId: String
  let spaceId: String
  let kind: String = "image"
  let mediaFileName: String
  let mimeType: String
  let byteSize: Int
  let width: Int?
  let height: Int?
  let title: String?
  let caption: String?
  let projectId: String?
  let createdAt: String
}

enum ShareAppGroupStore {
  static let appGroupId = "group.com.almetia.shared"
  static let projectsSnapshotFile = "projects-snapshot.json"
  static let recentProjectsFile = "recent-projects.json"
  static let maxRecentProjects = 4
  static let pendingCapturesDir = "pending-captures"
  static let pendingMediaDir = "pending-media"
  static let maxMediaBytes = 10_485_760

  static func containerUrl() -> URL? {
    FileManager.default.containerURL(
      forSecurityApplicationGroupIdentifier: appGroupId
    )
  }

  static func loadSnapshot() -> ShareProjectsSnapshot? {
    guard let root = containerUrl() else {
      return nil
    }
    let snapshotUrl = root.appendingPathComponent(
      projectsSnapshotFile,
      isDirectory: false
    )
    guard let data = try? Data(contentsOf: snapshotUrl) else {
      return nil
    }
    guard let decoded = try? JSONDecoder().decode(ShareProjectsSnapshot.self, from: data) else {
      return nil
    }
    let trimmedSpaceId = decoded.spaceId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard decoded.version == 1, !trimmedSpaceId.isEmpty else {
      return nil
    }
    return decoded
  }

  static func loadRecentProjectIds(
    for spaceId: String,
    validProjectIds: Set<String>
  ) -> [String] {
    guard let root = containerUrl() else {
      return []
    }
    let recentsUrl = root.appendingPathComponent(
      recentProjectsFile,
      isDirectory: false
    )
    guard let data = try? Data(contentsOf: recentsUrl) else {
      return []
    }
    guard let decoded = try? JSONDecoder().decode(ShareRecentProjectsRecord.self, from: data) else {
      return []
    }
    guard decoded.version == 1, decoded.spaceId == spaceId else {
      return []
    }
    var seen = Set<String>()
    var filtered: [String] = []
    for projectId in decoded.projectIds {
      if validProjectIds.contains(projectId), !seen.contains(projectId) {
        seen.insert(projectId)
        filtered.append(projectId)
        if filtered.count >= maxRecentProjects {
          break
        }
      }
    }
    return filtered
  }

  static func recordRecentProject(spaceId: String, projectId: String) {
    guard let root = containerUrl() else {
      return
    }
    let recentsUrl = root.appendingPathComponent(
      recentProjectsFile,
      isDirectory: false
    )
    var existingIds: [String] = []
    if let data = try? Data(contentsOf: recentsUrl),
       let decoded = try? JSONDecoder().decode(ShareRecentProjectsRecord.self, from: data),
       decoded.version == 1,
       decoded.spaceId == spaceId {
      existingIds = decoded.projectIds
    }
    var nextIds: [String] = [projectId]
    var seen = Set<String>([projectId])
    for candidate in existingIds {
      if !seen.contains(candidate) {
        seen.insert(candidate)
        nextIds.append(candidate)
        if nextIds.count >= maxRecentProjects {
          break
        }
      }
    }
    let record = ShareRecentProjectsRecord(
      version: 1,
      spaceId: spaceId,
      updatedAt: isoNow(),
      projectIds: Array(nextIds.prefix(maxRecentProjects))
    )
    try? writeJsonAtomically(record: record, to: recentsUrl)
  }

  static func enqueueUrlCapture(
    spaceId: String,
    url: String,
    title: String?,
    projectId: String?
  ) throws {
    let captureId = UUID().uuidString.lowercased()
    let record = PendingUrlCaptureRecord(
      captureId: captureId,
      spaceId: spaceId,
      url: url,
      title: normalizedOptional(title, maxUtf16Units: 500),
      projectId: projectId,
      createdAt: isoNow()
    )
    try writeCaptureAtomically(captureId: captureId, record: record)
  }

  static func enqueuePassageCapture(
    spaceId: String,
    text: String,
    note: String?,
    sourceTitle: String?,
    sourceUrl: String? = nil,
    projectId: String? = nil
  ) throws {
    let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
    let boundedText = truncateUtf16(trimmedText, maxUtf16Units: 20_000)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard !boundedText.isEmpty else {
      throw NSError(
        domain: "com.almetia.app.share-extension",
        code: 2,
        userInfo: [NSLocalizedDescriptionKey: "Cannot save an empty passage."]
      )
    }
    let captureId = UUID().uuidString.lowercased()
    let normalizedSourceUrl = sourceUrl.flatMap { parseBareHttpUrl($0) }
    let record = PendingPassageCaptureRecord(
      captureId: captureId,
      spaceId: spaceId,
      text: boundedText,
      note: normalizedOptional(note, maxUtf16Units: 20_000),
      sourceTitle: normalizedOptional(sourceTitle, maxUtf16Units: 512),
      sourceUrl: normalizedSourceUrl,
      projectId: projectId,
      createdAt: isoNow()
    )
    try writeCaptureAtomically(captureId: captureId, record: record)
  }

  static func enqueueImageCapture(
    spaceId: String,
    draft: SharedImageDraft,
    title: String?,
    caption: String?,
    projectId: String?
  ) throws {
    guard let root = containerUrl() else {
      throw NSError(
        domain: "com.almetia.app.share-extension",
        code: 1,
        userInfo: [NSLocalizedDescriptionKey: "App Group container unavailable."]
      )
    }
    let allowedExtensions: Set<String> = ["jpg", "png", "webp", "gif", "avif"]
    guard allowedExtensions.contains(draft.fileExtension),
          draft.byteSize > 0,
          draft.byteSize <= maxMediaBytes else {
      throw NSError(
        domain: "com.almetia.app.share-extension",
        code: 3,
        userInfo: [NSLocalizedDescriptionKey: "Unsupported or oversized image."]
      )
    }

    let captureId = UUID().uuidString.lowercased()
    let mediaFileName = "\(captureId).\(draft.fileExtension)"
    let mediaDir = root.appendingPathComponent(pendingMediaDir, isDirectory: true)
    try FileManager.default.createDirectory(
      at: mediaDir,
      withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
    )
    let finalMediaUrl = mediaDir.appendingPathComponent(mediaFileName, isDirectory: false)
    let tmpMediaUrl = mediaDir.appendingPathComponent(
      "\(mediaFileName).\(UUID().uuidString).tmp",
      isDirectory: false
    )

    let imageData = try Data(contentsOf: draft.tempFileUrl, options: [.mappedIfSafe])
    guard imageData.count > 0, imageData.count <= maxMediaBytes else {
      throw NSError(
        domain: "com.almetia.app.share-extension",
        code: 3,
        userInfo: [NSLocalizedDescriptionKey: "Image exceeds the 10 MB upload limit."]
      )
    }

    do {
      try imageData.write(to: tmpMediaUrl, options: [.completeFileProtectionUntilFirstUserAuthentication])
    } catch {
      try? FileManager.default.removeItem(at: tmpMediaUrl)
      throw error
    }

    if Darwin.rename(tmpMediaUrl.path, finalMediaUrl.path) != 0 {
      try? FileManager.default.removeItem(at: tmpMediaUrl)
      throw NSError(
        domain: NSPOSIXErrorDomain,
        code: Int(errno),
        userInfo: [NSLocalizedDescriptionKey: "Could not commit image file atomically."]
      )
    }

    let record = PendingImageCaptureRecord(
      captureId: captureId,
      spaceId: spaceId,
      mediaFileName: mediaFileName,
      mimeType: draft.mimeType,
      byteSize: imageData.count,
      width: draft.width,
      height: draft.height,
      title: normalizedOptional(title, maxUtf16Units: 500),
      caption: normalizedOptional(caption, maxUtf16Units: 20_000),
      projectId: projectId,
      createdAt: isoNow()
    )
    do {
      try writeCaptureAtomically(captureId: captureId, record: record)
    } catch {
      try? FileManager.default.removeItem(at: finalMediaUrl)
      throw error
    }
  }

  private static func writeCaptureAtomically<T: Encodable>(
    captureId: String,
    record: T
  ) throws {
    guard let root = containerUrl() else {
      throw NSError(
        domain: "com.almetia.app.share-extension",
        code: 1,
        userInfo: [NSLocalizedDescriptionKey: "App Group container unavailable."]
      )
    }
    let pendingDir = root.appendingPathComponent(pendingCapturesDir, isDirectory: true)
    let finalUrl = pendingDir.appendingPathComponent("\(captureId).json", isDirectory: false)
    try writeJsonAtomically(record: record, to: finalUrl)
  }

  private static func writeJsonAtomically<T: Encodable>(
    record: T,
    to finalUrl: URL
  ) throws {
    let parentDir = finalUrl.deletingLastPathComponent()
    try FileManager.default.createDirectory(
      at: parentDir,
      withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
    )

    let data = try JSONEncoder().encode(record)
    let tmpUrl = parentDir.appendingPathComponent(
      "\(finalUrl.lastPathComponent).\(UUID().uuidString).tmp",
      isDirectory: false
    )

    do {
      try data.write(to: tmpUrl, options: [.completeFileProtectionUntilFirstUserAuthentication])
    } catch {
      try? FileManager.default.removeItem(at: tmpUrl)
      throw error
    }

    if Darwin.rename(tmpUrl.path, finalUrl.path) != 0 {
      try? FileManager.default.removeItem(at: tmpUrl)
      throw NSError(
        domain: NSPOSIXErrorDomain,
        code: Int(errno),
        userInfo: [NSLocalizedDescriptionKey: "Could not commit capture file atomically."]
      )
    }
  }

  static func truncateUtf16(_ value: String, maxUtf16Units: Int) -> String {
    guard maxUtf16Units > 0 else {
      return ""
    }
    if value.utf16.count <= maxUtf16Units {
      return value
    }
    var utf16Used = 0
    var endIndex = value.startIndex
    for index in value.indices {
      let charUtf16Count = value[index].utf16.count
      if utf16Used + charUtf16Count > maxUtf16Units {
        break
      }
      utf16Used += charUtf16Count
      endIndex = value.index(after: index)
    }
    return String(value[..<endIndex])
  }

  private static func normalizedOptional(_ value: String?, maxUtf16Units: Int) -> String? {
    guard let raw = value else {
      return nil
    }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      return nil
    }
    let bounded = truncateUtf16(trimmed, maxUtf16Units: maxUtf16Units)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return bounded.isEmpty ? nil : bounded
  }

  private static func isoNow() -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.string(from: Date())
  }
}

struct ShareExtensionView: View {
  let payload: SharedDraftPayload
  let snapshot: ShareProjectsSnapshot?
  let recentProjects: [ShareProjectOption]
  let onSaved: () -> Void
  let onCancel: () -> Void

  @State private var editableTitle: String
  @State private var passageNote: String = ""
  @State private var imageCaption: String = ""
  @State private var selectedProjectId: String? = nil
  @State private var errorMessage: String? = nil
  @State private var isSaving: Bool = false

  init(
    payload: SharedDraftPayload,
    snapshot: ShareProjectsSnapshot?,
    onSaved: @escaping () -> Void,
    onCancel: @escaping () -> Void
  ) {
    self.payload = payload
    self.snapshot = snapshot
    self.onSaved = onSaved
    self.onCancel = onCancel
    if let activeSnapshot = snapshot {
      let projectsById = Dictionary(
        uniqueKeysWithValues: activeSnapshot.projects.map { ($0.id, $0) }
      )
      let recentIds = ShareAppGroupStore.loadRecentProjectIds(
        for: activeSnapshot.spaceId,
        validProjectIds: Set(projectsById.keys)
      )
      self.recentProjects = recentIds.compactMap { projectsById[$0] }
    } else {
      self.recentProjects = []
    }
    switch payload {
    case .url(_, let title):
      _editableTitle = State(initialValue: title)
    case .passage(_, let sourceTitle, _):
      _editableTitle = State(initialValue: sourceTitle)
    case .image(let draft):
      _editableTitle = State(initialValue: draft.suggestedTitle)
    case .unsupported, .empty:
      _editableTitle = State(initialValue: "")
    }
  }

  var body: some View {
    NavigationStack {
      Group {
        if let activeSnapshot = snapshot {
          signedInForm(snapshot: activeSnapshot)
        } else {
          signedOutNotice
        }
      }
      .navigationTitle("Save to Almetia")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") {
            onCancel()
          }
          .disabled(isSaving)
        }
        if let activeSnapshot = snapshot, canSavePayload {
          ToolbarItem(placement: .confirmationAction) {
            Button(isSaving ? "Saving…" : "Save") {
              saveCapture(snapshot: activeSnapshot)
            }
            .fontWeight(.semibold)
            .disabled(isSaving)
          }
        }
      }
    }
  }

  private var canSavePayload: Bool {
    switch payload {
    case .url, .passage, .image:
      return true
    case .unsupported, .empty:
      return false
    }
  }

  private var signedOutNotice: some View {
    VStack(spacing: 14) {
      Spacer()
      Image(systemName: "person.crop.circle.badge.exclamationmark")
        .font(.system(size: 40))
        .foregroundStyle(GeistTokens.textMuted)
      Text("Sign in to Almetia first")
        .font(.headline)
        .foregroundStyle(GeistTokens.text)
      Text("Open Almetia and sign in to your Space before saving links or passages from the Share Sheet.")
        .font(.subheadline)
        .foregroundStyle(GeistTokens.textMuted)
        .multilineTextAlignment(.center)
        .padding(.horizontal, 24)
      Button("Done") {
        onCancel()
      }
      .buttonStyle(.borderedProminent)
      .tint(GeistTokens.accent)
      .padding(.top, 8)
      Spacer()
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  @ViewBuilder
  private func destinationSection(snapshot: ShareProjectsSnapshot) -> some View {
    if !recentProjects.isEmpty {
      Section("Recent Projects") {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 8) {
            ForEach(recentProjects) { project in
              let isSelected = selectedProjectId == project.id
              Button {
                selectedProjectId = isSelected ? nil : project.id
              } label: {
                Text(project.name)
                  .font(.subheadline)
                  .lineLimit(1)
              }
              .buttonStyle(.bordered)
              .tint(isSelected ? GeistTokens.accent : GeistTokens.textMuted)
              .accessibilityLabel("Save to \(project.name)")
            }
          }
          .padding(.vertical, 2)
        }
      }
    }
    Section("Destination") {
      Picker("Save to", selection: $selectedProjectId) {
        Text("Inbox").tag(Optional<String>.none)
        ForEach(snapshot.projects) { project in
          Text(project.name).tag(Optional<String>.some(project.id))
        }
      }
      .pickerStyle(.inline)
    }
  }

  @ViewBuilder
  private func signedInForm(snapshot: ShareProjectsSnapshot) -> some View {
    Form {
      switch payload {
      case .url(let urlString, _):
        Section("Link") {
          Text(urlString)
            .font(.footnote)
            .foregroundStyle(GeistTokens.textMuted)
            .lineLimit(3)
          TextField("Title (optional)", text: $editableTitle)
        }
        destinationSection(snapshot: snapshot)

      case .passage(let text, _, let sourceUrl):
        Section("Passage") {
          Text(text)
            .font(.body)
            .lineLimit(8)
          if let urlText = sourceUrl, !urlText.isEmpty {
            Text(urlText)
              .font(.caption)
              .foregroundStyle(GeistTokens.textMuted)
              .lineLimit(2)
          }
          Text("Saves as Standalone Highlight (unverified)")
            .font(.caption)
            .foregroundStyle(GeistTokens.textMuted)
        }
        Section("Details") {
          TextField("Source title (optional)", text: $editableTitle)
          TextField("Note (optional)", text: $passageNote, axis: .vertical)
            .lineLimit(2...4)
        }
        destinationSection(snapshot: snapshot)

      case .image(let draft):
        Section("Image") {
          if let preview = draft.previewImage {
            Image(uiImage: preview)
              .resizable()
              .scaledToFit()
              .frame(maxWidth: .infinity, maxHeight: 200)
              .clipShape(RoundedRectangle(cornerRadius: 8))
          }
          Text(Self.describeImageDraft(draft))
            .font(.caption)
            .foregroundStyle(GeistTokens.textMuted)
        }
        Section("Details") {
          TextField("Title (optional)", text: $editableTitle)
          TextField("Caption (optional)", text: $imageCaption, axis: .vertical)
            .lineLimit(2...4)
        }
        destinationSection(snapshot: snapshot)

      case .unsupported(let message):
        Section {
          Text(message)
            .foregroundStyle(GeistTokens.danger)
        }

      case .empty:
        Section {
          Text("Nothing supported to save from this share item.")
            .foregroundStyle(GeistTokens.textMuted)
        }
      }

      if let message = errorMessage {
        Section {
          Text(message)
            .font(.footnote)
            .foregroundStyle(GeistTokens.danger)
        }
      }
    }
  }

  private func saveCapture(snapshot: ShareProjectsSnapshot) {
    guard !isSaving else { return }
    isSaving = true
    errorMessage = nil

    do {
      switch payload {
      case .url(let urlString, _):
        try ShareAppGroupStore.enqueueUrlCapture(
          spaceId: snapshot.spaceId,
          url: urlString,
          title: editableTitle,
          projectId: selectedProjectId
        )
      case .passage(let text, _, let sourceUrl):
        try ShareAppGroupStore.enqueuePassageCapture(
          spaceId: snapshot.spaceId,
          text: text,
          note: passageNote,
          sourceTitle: editableTitle,
          sourceUrl: sourceUrl,
          projectId: selectedProjectId
        )
      case .image(let draft):
        try ShareAppGroupStore.enqueueImageCapture(
          spaceId: snapshot.spaceId,
          draft: draft,
          title: editableTitle,
          caption: imageCaption,
          projectId: selectedProjectId
        )
      case .unsupported, .empty:
        isSaving = false
        return
      }
      if let chosenProjectId = selectedProjectId {
        ShareAppGroupStore.recordRecentProject(
          spaceId: snapshot.spaceId,
          projectId: chosenProjectId
        )
      }
      onSaved()
    } catch {
      isSaving = false
      errorMessage = error.localizedDescription
    }
  }

  private static func describeImageDraft(_ draft: SharedImageDraft) -> String {
    let kb = max(1, draft.byteSize / 1024)
    let sizeText = kb >= 1024
      ? String(format: "%.1f MB", Double(draft.byteSize) / 1_048_576.0)
      : "\(kb) KB"
    if let w = draft.width, let h = draft.height {
      return "\(w) × \(h) · \(sizeText) · Uploads when Almetia syncs"
    }
    return "\(sizeText) · Uploads when Almetia syncs"
  }
}
