import type { BrainState, TriageState } from "@almetia/schemas";
import type { LocalDocumentRow } from "@almetia/sqlite-sync";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { describeDownloadState } from "@/components/reader/geist-theme";
import {
  formatBrainStatusLabel,
  formatDocumentKindLabel,
  formatReadingStatusLabel,
} from "@/lib/mobile-parity";
import { useMobileTheme } from "@/theme/theme-context";
import {
  type ContextMenuAction,
  NativeContextMenu,
} from "@/ui/native/controls";

export interface DocumentRowTriageUpdate {
  readonly readingStatus?: TriageState;
  readonly brainStatus?: BrainState;
}

export interface DocumentRowProps {
  readonly document: LocalDocumentRow;
  readonly isPinnedOffline?: boolean;
  readonly showReadingStatus?: boolean;
  readonly onOpen: (documentId: string) => void;
  readonly onTriage?: (
    documentId: string,
    update: DocumentRowTriageUpdate,
    label: string,
  ) => void;
  readonly onTogglePinOffline?: (
    documentId: string,
    nextPinned: boolean,
  ) => void;
}

export function buildDocumentRowMenuActions(
  doc: Pick<LocalDocumentRow, "reading_status" | "brain_status">,
  options: {
    readonly isPinnedOffline: boolean;
    readonly canPinOffline: boolean;
    readonly canTriage?: boolean;
  },
): readonly ContextMenuAction[] {
  const actions: ContextMenuAction[] = [{ id: "open", title: "Open Reader" }];
  if (options.canTriage !== false) {
    if (doc.reading_status !== "inbox") {
      actions.push({ id: "triage:inbox", title: "Move to Inbox" });
    }
    if (doc.reading_status !== "later") {
      actions.push({ id: "triage:later", title: "Move to Later" });
    }
    if (doc.reading_status !== "archived") {
      actions.push({ id: "triage:archived", title: "Archive" });
    }
    if (doc.reading_status !== "discarded") {
      actions.push({
        id: "triage:discarded",
        title: "Discard",
        destructive: true,
      });
    }
    if (doc.brain_status !== "reference") {
      actions.push({ id: "brain:reference", title: "Mark Reference" });
    }
    if (doc.brain_status !== "evergreen") {
      actions.push({ id: "brain:evergreen", title: "Promote to Evergreen" });
    }
    if (doc.brain_status !== "none") {
      actions.push({ id: "brain:none", title: "Clear Brain state" });
    }
  }
  if (options.canPinOffline) {
    actions.push({
      id: "pin:toggle",
      title: options.isPinnedOffline ? "Remove offline pin" : "Keep offline",
    });
  }
  return actions;
}

export function DocumentRow(props: DocumentRowProps) {
  const {
    document: doc,
    isPinnedOffline = false,
    showReadingStatus = false,
    onOpen,
    onTriage,
    onTogglePinOffline,
  } = props;
  const { scheme, tokens } = useMobileTheme();
  const download = describeDownloadState(doc.download_state, scheme);
  const brainLabel = formatBrainStatusLabel(doc.brain_status);
  const progressPercent = Math.round(doc.reading_progress * 100);
  const actions = buildDocumentRowMenuActions(doc, {
    isPinnedOffline,
    canPinOffline: onTogglePinOffline !== undefined,
    canTriage: onTriage !== undefined,
  });

  const handleMenuAction = (actionId: string) => {
    switch (actionId) {
      case "open":
        onOpen(doc.id);
        return;
      case "triage:inbox":
        onTriage?.(doc.id, { readingStatus: "inbox" }, "Moved to Inbox");
        return;
      case "triage:later":
        onTriage?.(doc.id, { readingStatus: "later" }, "Moved to Later");
        return;
      case "triage:archived":
        onTriage?.(doc.id, { readingStatus: "archived" }, "Archived");
        return;
      case "triage:discarded":
        onTriage?.(doc.id, { readingStatus: "discarded" }, "Discarded");
        return;
      case "brain:reference":
        onTriage?.(doc.id, { brainStatus: "reference" }, "Marked Reference");
        return;
      case "brain:evergreen":
        onTriage?.(doc.id, { brainStatus: "evergreen" }, "Promoted Evergreen");
        return;
      case "brain:none":
        onTriage?.(doc.id, { brainStatus: "none" }, "Cleared Brain state");
        return;
      case "pin:toggle":
        onTogglePinOffline?.(doc.id, !isPinnedOffline);
        return;
      default:
        return;
    }
  };

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: tokens.colors.surface,
          borderColor: tokens.colors.border,
          borderRadius: tokens.radii.medium,
        },
      ]}
    >
      <View style={styles.topRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Open ${doc.title}`}
          onPress={() => onOpen(doc.id)}
          style={styles.cardBody}
        >
          <Text
            style={[styles.title, { color: tokens.colors.text }]}
            numberOfLines={2}
          >
            {doc.title}
          </Text>
          <View style={styles.metaRow}>
            <Text
              style={[styles.metaText, { color: tokens.colors.textMuted }]}
              numberOfLines={1}
            >
              {formatDocumentKindLabel(doc.kind)}
              {doc.author ? ` · ${doc.author}` : ""}
              {progressPercent > 0 ? ` · ${String(progressPercent)}%` : ""}
            </Text>
          </View>
          <View style={styles.pillRow}>
            {showReadingStatus ? (
              <View
                style={[
                  styles.pill,
                  {
                    backgroundColor: tokens.colors.surfaceRaised,
                    borderColor: tokens.colors.border,
                    borderRadius: tokens.radii.small,
                  },
                ]}
              >
                <Text
                  style={[styles.pillText, { color: tokens.colors.textMuted }]}
                >
                  {formatReadingStatusLabel(doc.reading_status)}
                </Text>
              </View>
            ) : null}
            <View
              style={[
                styles.pill,
                {
                  backgroundColor: download.backgroundColor,
                  borderColor: download.borderColor,
                  borderRadius: tokens.radii.small,
                },
              ]}
            >
              <Text style={[styles.pillText, { color: download.textColor }]}>
                {download.label}
              </Text>
            </View>
            {isPinnedOffline ? (
              <View
                style={[
                  styles.pill,
                  {
                    backgroundColor: tokens.colors.surfaceRaised,
                    borderColor: tokens.colors.accent,
                    borderRadius: tokens.radii.small,
                  },
                ]}
              >
                <Text
                  style={[styles.pillText, { color: tokens.colors.accent }]}
                >
                  Pinned
                </Text>
              </View>
            ) : null}
            {brainLabel !== null ? (
              <View
                style={[
                  styles.pill,
                  {
                    backgroundColor: tokens.colors.surfaceRaised,
                    borderColor: tokens.colors.border,
                    borderRadius: tokens.radii.small,
                  },
                ]}
              >
                <Text
                  style={[styles.pillText, { color: tokens.colors.textMuted }]}
                >
                  {brainLabel}
                </Text>
              </View>
            ) : null}
          </View>
        </Pressable>
        <View style={styles.menuColumn}>
          <NativeContextMenu
            label="Actions"
            accessibilityLabel={`Actions for ${doc.title}`}
            actions={actions}
            colorScheme={scheme}
            onAction={handleMenuAction}
          />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    padding: 12,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  cardBody: {
    flex: 1,
    gap: 6,
  },
  title: {
    fontSize: 15,
    fontWeight: "600",
    lineHeight: 20,
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  metaText: {
    fontSize: 12,
  },
  pillRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  pill: {
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  pillText: {
    fontSize: 11,
    fontWeight: "600",
  },
  menuColumn: {
    paddingTop: 2,
  },
});
