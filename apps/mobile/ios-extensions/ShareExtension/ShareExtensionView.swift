import Darwin
import Foundation
import SwiftUI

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

enum SharedDraftPayload: Equatable {
  case url(url: String, title: String)
  case passage(text: String, sourceTitle: String)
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
  let createdAt: String
}

enum ShareAppGroupStore {
  static let appGroupId = "group.com.almetia.shared"
  static let projectsSnapshotFile = "projects-snapshot.json"
  static let pendingCapturesDir = "pending-captures"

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
    sourceTitle: String?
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
    let record = PendingPassageCaptureRecord(
      captureId: captureId,
      spaceId: spaceId,
      text: boundedText,
      note: normalizedOptional(note, maxUtf16Units: 20_000),
      sourceTitle: normalizedOptional(sourceTitle, maxUtf16Units: 512),
      createdAt: isoNow()
    )
    try writeCaptureAtomically(captureId: captureId, record: record)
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
    try FileManager.default.createDirectory(
      at: pendingDir,
      withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
    )

    let data = try JSONEncoder().encode(record)
    let finalUrl = pendingDir.appendingPathComponent("\(captureId).json", isDirectory: false)
    let tmpUrl = pendingDir.appendingPathComponent(
      "\(captureId).json.\(UUID().uuidString).tmp",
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
  let onSaved: () -> Void
  let onCancel: () -> Void

  @State private var editableTitle: String
  @State private var passageNote: String = ""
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
    switch payload {
    case .url(_, let title):
      _editableTitle = State(initialValue: title)
    case .passage(_, let sourceTitle):
      _editableTitle = State(initialValue: sourceTitle)
    case .empty:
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
    case .url, .passage:
      return true
    case .empty:
      return false
    }
  }

  private var signedOutNotice: some View {
    VStack(spacing: 14) {
      Spacer()
      Image(systemName: "person.crop.circle.badge.exclamationmark")
        .font(.system(size: 40))
        .foregroundStyle(.secondary)
      Text("Sign in to Almetia first")
        .font(.headline)
      Text("Open Almetia and sign in to your Space before saving links or passages from the Share Sheet.")
        .font(.subheadline)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)
        .padding(.horizontal, 24)
      Button("Done") {
        onCancel()
      }
      .buttonStyle(.borderedProminent)
      .padding(.top, 8)
      Spacer()
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  @ViewBuilder
  private func signedInForm(snapshot: ShareProjectsSnapshot) -> some View {
    Form {
      switch payload {
      case .url(let urlString, _):
        Section("Link") {
          Text(urlString)
            .font(.footnote)
            .foregroundStyle(.secondary)
            .lineLimit(3)
          TextField("Title (optional)", text: $editableTitle)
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

      case .passage(let text, _):
        Section("Passage") {
          Text(text)
            .font(.body)
            .lineLimit(8)
          Text("Saves as Standalone Highlight (unverified)")
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        Section("Details") {
          TextField("Source title (optional)", text: $editableTitle)
          TextField("Note (optional)", text: $passageNote, axis: .vertical)
            .lineLimit(2...4)
        }

      case .empty:
        Section {
          Text("Nothing supported to save from this share item.")
            .foregroundStyle(.secondary)
        }
      }

      if let message = errorMessage {
        Section {
          Text(message)
            .font(.footnote)
            .foregroundStyle(.red)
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
      case .passage(let text, _):
        try ShareAppGroupStore.enqueuePassageCapture(
          spaceId: snapshot.spaceId,
          text: text,
          note: passageNote,
          sourceTitle: editableTitle
        )
      case .empty:
        isSaving = false
        return
      }
      onSaved()
    } catch {
      isSaving = false
      errorMessage = error.localizedDescription
    }
  }
}
