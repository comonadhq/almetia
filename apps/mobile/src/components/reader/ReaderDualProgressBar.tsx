import {
  canMoveResumeHere,
  type DualReadingProgressState,
  isResumeDiverged,
} from "@almetia/schemas";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { GeistMobilePalette } from "./geist-theme";

export interface ReaderDualProgressBarProps {
  readonly state: DualReadingProgressState;
  readonly chromeVisible: boolean;
  readonly explicitError: boolean;
  readonly palette: GeistMobilePalette;
  readonly onReturnToSaved: () => void;
  readonly onSetSavedHere: () => void;
}

export function ReaderDualProgressBar(props: ReaderDualProgressBarProps) {
  const {
    state,
    chromeVisible,
    explicitError,
    palette,
    onReturnToSaved,
    onSetSavedHere,
  } = props;

  const currentPercent = Math.round(state.currentProgress * 100);
  const savedPercent = Math.round(state.savedProgress * 100);
  const diverged = isResumeDiverged(state);
  const canSetHere = canMoveResumeHere(state);
  const showControls =
    chromeVisible && (diverged || canSetHere || explicitError);

  return (
    <View>
      <View
        accessibilityRole="progressbar"
        accessibilityLabel="Reading progress"
        accessibilityValue={{ min: 0, max: 100, now: currentPercent }}
        style={[
          styles.progressTrack,
          { backgroundColor: palette.surfaceSubtle },
        ]}
      >
        <View
          style={[
            styles.savedFill,
            {
              width: `${String(savedPercent)}%`,
              backgroundColor: palette.border,
            },
          ]}
        />
        <View
          style={[
            styles.progressFill,
            {
              width: `${String(currentPercent)}%`,
              backgroundColor: palette.accent,
            },
          ]}
        />
      </View>

      {showControls ? (
        <View
          style={[
            styles.controlRow,
            {
              backgroundColor: palette.surface,
              borderBottomColor: palette.border,
            },
          ]}
        >
          <View style={styles.metaGroup}>
            <Text style={[styles.metaText, { color: palette.textMuted }]}>
              Saved {String(savedPercent)}%
            </Text>
            {explicitError ? (
              <Text
                accessibilityRole="alert"
                style={[styles.errorText, { color: palette.accent }]}
              >
                Save failed
              </Text>
            ) : null}
          </View>
          <View style={styles.actionGroup}>
            {diverged ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Return to saved position"
                onPress={onReturnToSaved}
                style={[
                  styles.button,
                  {
                    borderColor: palette.border,
                    backgroundColor: palette.surfaceSubtle,
                  },
                ]}
              >
                <Text style={[styles.buttonText, { color: palette.text }]}>
                  Return to {String(savedPercent)}%
                </Text>
              </Pressable>
            ) : null}
            {canSetHere || explicitError ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Set saved position here"
                onPress={onSetSavedHere}
                style={[
                  styles.button,
                  {
                    borderColor: palette.accent,
                    backgroundColor: palette.accent,
                  },
                ]}
              >
                <Text style={[styles.buttonText, { color: palette.onAccent }]}>
                  Set here
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  progressTrack: {
    height: 2,
    width: "100%",
    position: "relative",
  },
  savedFill: {
    position: "absolute",
    left: 0,
    top: 0,
    height: 2,
  },
  progressFill: {
    position: "absolute",
    left: 0,
    top: 0,
    height: 2,
  },
  controlRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderBottomWidth: 1,
    gap: 8,
  },
  metaGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  metaText: {
    fontSize: 12,
    fontWeight: "500",
  },
  errorText: {
    fontSize: 12,
    fontWeight: "600",
  },
  actionGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  button: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  buttonText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
