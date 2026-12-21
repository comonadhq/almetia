import { NativeContextMenu } from "@/ui/native/controls";
import { MobileRemovalSheet } from "@/components/MobileRemovalSheet";
import { focusAccessibilityNode } from "@/components/TabletShell";
import { type ComponentRef } from "react";
import { useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  Platform,
  Pressable,
  StyleSheet,
  Text,
} from "react-native";
import { getMobileSpaceStore } from "@/lib/local-db";
import { formatReadingStatusLabel } from "@/lib/mobile-parity";
import type { ReaderTriage } from "@/lib/mobile-space-view";
import { canUndoArchive, changeReaderArchive } from "@/lib/reader-archive";
import type { GeistMobilePalette } from "./geist-theme";

interface ReaderArchiveProps {
  readonly onDeleted: () => void;
  readonly triage: ReaderTriage;
  readonly palette: GeistMobilePalette;
  readonly sessionUserId: string | null;
}

type Notice = "cancelled" | "stale" | "storage" | null;

function archiveStatus(triage: ReaderTriage, notice: Notice): string | null {
  if (triage.baseSyncSeq <= 0)
    return "Sync this Document before you archive it.";
  if (triage.state === "failed") {
    return "The move did not sync. Check failed changes.";
  }
  if (triage.state === "sent" && triage.readingStatus === "archived") {
    return "Archive sent. Waiting for confirmation.";
  }
  if (triage.state === "stale" || notice === "stale") {
    return `The Document changed. This device shows ${formatReadingStatusLabel(triage.readingStatus)}.`;
  }
  if (triage.state === "current" && triage.readingStatus === "archived") {
    return "In Archive";
  }
  if (notice === "storage") return "Could not save this change. Try again.";
  if (notice === "cancelled" && triage.readingStatus !== "archived") {
    return "Archive cancelled.";
  }
  if (triage.readingStatus !== "archived") return null;
  return "Moved to Archive. Pending sync.";
}

export function ReaderArchiveControls({
  triage,
  palette,
  sessionUserId,
  onDeleted,
}: ReaderArchiveProps) {
  const [removing, setRemoving] = useState(false);
  const trigger = useRef<ComponentRef<typeof Pressable> | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const message = archiveStatus(triage, notice);
  const previousMessage = useRef(message);
  useEffect(() => {
    if (
      Platform.OS === "ios" &&
      message !== null &&
      previousMessage.current !== message
    ) {
      AccessibilityInfo.announceForAccessibility(message);
    }
    previousMessage.current = message;
  }, [message]);

  function change(action: "archive" | "undo") {
    const result = changeReaderArchive({
      sessionUserId,
      getStore: getMobileSpaceStore,
      selection: triage,
      action,
    });
    if (result.ok) {
      setNotice(result.value === "cancelled" ? "cancelled" : null);
    } else if (result.error === "sent") {
      setNotice(null);
    } else if (typeof result.error === "object") {
      setNotice("storage");
    } else {
      setNotice("stale");
    }
  }

  const undo = canUndoArchive(triage);
  const canArchive =
    triage.baseSyncSeq > 0 && triage.readingStatus !== "archived";
  return (
    <>
      {message !== null ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          style={[styles.message, { color: palette.text }]}
        >
          {message}
        </Text>
      ) : null}
      {canArchive || undo ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={undo ? "Undo archive" : "Mark as read"}
          accessibilityHint={
            undo
              ? "Cancels the pending move."
              : "Moves to Archive and keeps your place and practice."
          }
          onPress={() => change(undo ? "undo" : "archive")}
          style={[
            styles.button,
            { backgroundColor: palette.text, borderColor: palette.text },
          ]}
        >
          <Text style={[styles.label, { color: palette.background }]}>
            {undo ? "Undo" : "Mark as read"}
          </Text>
        </Pressable>
      ) : null}
      <NativeContextMenu
        label="More"
        accessibilityLabel="Document actions"
        triggerRef={trigger}
        menuKey={triage.documentId}
        actions={[
          ...(canArchive ? [{ id: "archive", title: "Archive Document" }] : []),
          { id: "delete", title: "Delete Document", destructive: true },
        ]}
        onAction={(id) => {
          if (id === "archive") change("archive");
          if (id === "delete") setRemoving(true);
        }}
      />
      {removing && sessionUserId ? (
        <MobileRemovalSheet
          action={{
            kind: "delete_document",
            documentId: triage.documentId,
            includeHighlights: false,
          }}
          sessionUserId={sessionUserId}
          onClose={() => {
            setRemoving(false);
            focusAccessibilityNode(trigger.current);
          }}
          onSaved={() => {
            setRemoving(false);
            onDeleted();
          }}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  button: {
    minHeight: 44,
    minWidth: 44,
    maxWidth: "100%",
    paddingHorizontal: 10,
    paddingVertical: 6,
    justifyContent: "center",
    borderRadius: 7,
    borderWidth: 1,
  },
  label: { fontSize: 14, fontWeight: "600" },
  message: { flexShrink: 1, fontSize: 14, fontWeight: "500" },
});
