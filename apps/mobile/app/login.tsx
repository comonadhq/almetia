import { useRouter } from "expo-router";
import { useRef, useState } from "react";
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { AppleSignInButton } from "@/components/auth/AppleSignInButton";
import { formatSignedInAccountLabel } from "@/lib/auth/apple-auth";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { sanitizeMobileOtpCode } from "@/lib/auth/secure-storage";
import {
  DEFAULT_MOBILE_API_URL,
  sendMobileEmailOtp,
  signInWithMobileApple,
  signInWithMobileGoogle,
  verifyMobileEmailOtp,
} from "@/lib/auth/supabase";
import {
  confirmPendingSpaceSwitchChanges,
  syncActiveMobileSpace,
} from "@/lib/sync-active-space";
import { useMobileTheme } from "@/theme/theme-context";

export default function MobileLoginScreen() {
  const router = useRouter();
  const { session, userEmail, configured, signOut } = useMobileAuth();
  const { tokens } = useMobileTheme();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [awaitingCode, setAwaitingCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const authInFlightRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function runInitialSync() {
    return syncActiveMobileSpace({
      confirmPendingChanges: confirmPendingSpaceSwitchChanges,
    });
  }

  async function completeSyncAfterSignIn() {
    const outcome = await runInitialSync();
    if (!outcome.ok && outcome.reason === "pending_space_switch_confirmation") {
      setError(
        `Space switch cancelled. ${String(outcome.pendingCount)} local change(s) remain on this device.`,
      );
      return;
    }
    router.back();
  }

  async function handleApple() {
    if (authInFlightRef.current || !configured) return;
    authInFlightRef.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const nextSession = await signInWithMobileApple();
      if (nextSession !== null) {
        await completeSyncAfterSignIn();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Apple sign-in failed");
    } finally {
      authInFlightRef.current = false;
      setBusy(false);
    }
  }

  async function handleGoogle() {
    if (authInFlightRef.current || !configured) return;
    authInFlightRef.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const nextSession = await signInWithMobileGoogle();
      if (nextSession !== null) {
        await completeSyncAfterSignIn();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Google sign-in failed");
    } finally {
      authInFlightRef.current = false;
      setBusy(false);
    }
  }

  async function handleSendCode() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await sendMobileEmailOtp(email);
      setAwaitingCode(true);
      setNotice("Enter the 6-digit code sent to your inbox.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send code");
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyCode() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await verifyMobileEmailOtp(email, code);
      await completeSyncAfterSignIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid code");
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncNow() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const outcome = await runInitialSync();
      if (!outcome.ok) {
        switch (outcome.reason) {
          case "pending_space_switch_confirmation":
            setError(
              `Space switch cancelled. ${String(outcome.pendingCount)} local change(s) remain on this device.`,
            );
            return;
          case "signed_out":
            setError("Sign in to sync your Space.");
            return;
          case "cancelled":
            return;
          default: {
            const unhandled: never = outcome;
            return unhandled;
          }
        }
      }
      if (outcome.result.requiresSignIn) {
        setError("Sign in to sync your Space.");
      } else {
        setNotice("Synced with Almetia.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sync failed");
    } finally {
      setBusy(false);
    }
  }

  async function handleSignOut() {
    setBusy(true);
    setError(null);
    try {
      const outcome = await signOut({
        confirmDiscardPending: (pendingCount) =>
          new Promise<boolean>((resolve) => {
            Alert.alert(
              "Pending changes will be deleted",
              `${String(pendingCount)} local change(s) have not synced yet. Sign out and wipe local data?`,
              [
                {
                  text: "Cancel",
                  style: "cancel",
                  onPress: () => resolve(false),
                },
                {
                  text: "Sign out",
                  style: "destructive",
                  onPress: () => resolve(true),
                },
              ],
            );
          }),
      });
      if (outcome.status === "signed_out") {
        setAwaitingCode(false);
        setCode("");
      }
    } finally {
      setBusy(false);
    }
  }

  const cardStyle = [
    styles.card,
    {
      backgroundColor: tokens.colors.surface,
      borderColor: tokens.colors.border,
      borderRadius: tokens.radii.medium,
    },
  ];
  const primaryButtonStyle = [
    styles.primaryButton,
    {
      backgroundColor: tokens.colors.accent,
      borderRadius: tokens.radii.small,
      minHeight: Math.max(44, tokens.controlHeight.lg),
    },
  ];
  const secondaryButtonStyle = [
    styles.secondaryButton,
    {
      backgroundColor: tokens.colors.surfaceRaised,
      borderColor: tokens.colors.border,
      borderRadius: tokens.radii.small,
      minHeight: Math.max(44, tokens.controlHeight.lg),
    },
  ];
  const inputStyle = [
    styles.input,
    {
      backgroundColor: tokens.colors.background,
      borderColor: tokens.colors.border,
      borderRadius: tokens.radii.small,
      color: tokens.colors.text,
    },
  ];

  if (session !== null) {
    return (
      <ScrollView
        style={[styles.screen, { backgroundColor: tokens.colors.background }]}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={styles.container}
      >
        <View style={cardStyle}>
          <Text
            accessibilityRole="header"
            style={[styles.heading, { color: tokens.colors.text }]}
          >
            Signed in
          </Text>
          <Text style={[styles.subtitle, { color: tokens.colors.textMuted }]}>
            {formatSignedInAccountLabel(
              userEmail,
              typeof session.user.app_metadata.provider === "string"
                ? session.user.app_metadata.provider
                : null,
            )}
          </Text>
          {notice ? (
            <Text
              accessibilityLiveRegion="polite"
              style={[styles.notice, { color: tokens.colors.success }]}
            >
              {notice}
            </Text>
          ) : null}
          {error ? (
            <Text
              accessibilityRole="alert"
              style={[styles.error, { color: tokens.colors.danger }]}
            >
              {error}
            </Text>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Sync Space now"
            style={primaryButtonStyle}
            disabled={busy}
            onPress={() => void handleSyncNow()}
          >
            <Text
              style={[styles.primaryText, { color: tokens.colors.onAccent }]}
            >
              {busy ? "Syncing..." : "Sync Space now"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Sign out"
            style={secondaryButtonStyle}
            disabled={busy}
            onPress={() => void handleSignOut()}
          >
            <Text style={[styles.secondaryText, { color: tokens.colors.text }]}>
              Sign out
            </Text>
          </Pressable>
        </View>
      </ScrollView>
    );
  }

  return (
    <ScrollView
      style={[styles.screen, { backgroundColor: tokens.colors.background }]}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.container}
      keyboardShouldPersistTaps="handled"
    >
      <View style={cardStyle}>
        <Text
          accessibilityRole="header"
          style={[styles.heading, { color: tokens.colors.text }]}
        >
          Sign in to Almetia
        </Text>
        <Text style={[styles.subtitle, { color: tokens.colors.textMuted }]}>
          Sync your offline Library, Safari shares, and Daily Recall cards with{" "}
          {DEFAULT_MOBILE_API_URL.replace(/^https?:\/\//, "")}.
        </Text>

        {!configured ? (
          <Text
            accessibilityRole="alert"
            style={[styles.error, { color: tokens.colors.danger }]}
          >
            Set EXPO_PUBLIC_SUPABASE_URL and
            EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY to sign in.
          </Text>
        ) : null}
        {notice ? (
          <Text
            accessibilityLiveRegion="polite"
            style={[styles.notice, { color: tokens.colors.success }]}
          >
            {notice}
          </Text>
        ) : null}
        {error ? (
          <Text
            accessibilityRole="alert"
            style={[styles.error, { color: tokens.colors.danger }]}
          >
            {error}
          </Text>
        ) : null}

        <AppleSignInButton
          disabled={busy || !configured}
          onPress={() => void handleApple()}
        />

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Continue with Google"
          style={secondaryButtonStyle}
          disabled={busy || !configured}
          onPress={() => void handleGoogle()}
        >
          <Text style={[styles.secondaryText, { color: tokens.colors.text }]}>
            Continue with Google
          </Text>
        </Pressable>

        <Text style={[styles.divider, { color: tokens.colors.textFaint }]}>
          or continue with email
        </Text>

        <TextInput
          value={email}
          onChangeText={setEmail}
          placeholder="you@domain.com"
          placeholderTextColor={tokens.colors.textFaint}
          accessibilityLabel="Email address"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          editable={!busy && !awaitingCode}
          style={inputStyle}
        />

        {awaitingCode ? (
          <>
            <TextInput
              value={code}
              onChangeText={(value) => setCode(sanitizeMobileOtpCode(value))}
              placeholder="6-digit code"
              placeholderTextColor={tokens.colors.textFaint}
              accessibilityLabel="6-digit sign-in code"
              keyboardType="number-pad"
              maxLength={6}
              editable={!busy}
              style={[inputStyle, styles.codeInput]}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Verify and sign in"
              style={primaryButtonStyle}
              disabled={busy || code.length !== 6}
              onPress={() => void handleVerifyCode()}
            >
              <Text
                style={[styles.primaryText, { color: tokens.colors.onAccent }]}
              >
                {busy ? "Verifying..." : "Verify & sign in"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Use a different email"
              style={styles.ghostButton}
              disabled={busy}
              onPress={() => {
                setAwaitingCode(false);
                setCode("");
                setNotice(null);
              }}
            >
              <Text style={[styles.ghostText, { color: tokens.colors.accent }]}>
                Use a different email
              </Text>
            </Pressable>
          </>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Send 6-digit sign-in code"
            style={primaryButtonStyle}
            disabled={busy || !configured || email.trim().length === 0}
            onPress={() => void handleSendCode()}
          >
            <Text
              style={[styles.primaryText, { color: tokens.colors.onAccent }]}
            >
              {busy ? "Sending..." : "Send 6-digit sign-in code"}
            </Text>
          </Pressable>
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  container: { padding: 18 },
  card: {
    borderWidth: 1,
    padding: 20,
    gap: 12,
  },
  heading: { fontSize: 20, fontWeight: "600" },
  subtitle: { fontSize: 14, lineHeight: 20 },
  divider: {
    textAlign: "center",
    fontSize: 12,
    marginVertical: 4,
  },
  input: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 15,
  },
  codeInput: {
    textAlign: "center",
    fontSize: 20,
    fontWeight: "600",
    letterSpacing: 6,
  },
  primaryButton: {
    paddingVertical: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryText: { fontWeight: "600", fontSize: 15 },
  secondaryButton: {
    borderWidth: 1,
    paddingVertical: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryText: { fontWeight: "600", fontSize: 15 },
  ghostButton: { paddingVertical: 8, alignItems: "center" },
  ghostText: { fontSize: 13, fontWeight: "500" },
  notice: { fontSize: 13 },
  error: { fontSize: 13 },
});
