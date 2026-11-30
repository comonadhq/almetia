import { useRouter } from "expo-router";
import { useState } from "react";
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { sanitizeMobileOtpCode } from "@/lib/auth/secure-storage";
import {
  DEFAULT_MOBILE_API_URL,
  sendMobileEmailOtp,
  signInWithMobileGoogle,
  verifyMobileEmailOtp,
} from "@/lib/auth/supabase";
import {
  confirmPendingSpaceSwitchChanges,
  syncActiveMobileSpace,
} from "@/lib/sync-active-space";

export default function MobileLoginScreen() {
  const router = useRouter();
  const { userEmail, configured, signOut } = useMobileAuth();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [awaitingCode, setAwaitingCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function runInitialSync() {
    return syncActiveMobileSpace({
      confirmPendingChanges: confirmPendingSpaceSwitchChanges,
    });
  }

  async function handleGoogle() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const session = await signInWithMobileGoogle();
      if (session !== null) {
        const outcome = await runInitialSync();
        if (
          !outcome.ok &&
          outcome.reason === "pending_space_switch_confirmation"
        ) {
          setError(
            `Space switch cancelled. ${String(outcome.pendingCount)} local change(s) remain on this device.`,
          );
          return;
        }
        router.back();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Google sign-in failed");
    } finally {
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
      const outcome = await runInitialSync();
      if (
        !outcome.ok &&
        outcome.reason === "pending_space_switch_confirmation"
      ) {
        setError(
          `Space switch cancelled. ${String(outcome.pendingCount)} local change(s) remain on this device.`,
        );
        return;
      }
      router.back();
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

  if (userEmail !== null) {
    return (
      <ScrollView
        style={styles.screen}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={styles.container}
      >
        <View style={styles.card}>
          <Text style={styles.heading}>Signed in</Text>
          <Text style={styles.subtitle}>{userEmail}</Text>
          {notice ? <Text style={styles.notice}>{notice}</Text> : null}
          {error ? <Text style={styles.error}>{error}</Text> : null}
          <Pressable
            style={styles.primaryButton}
            disabled={busy}
            onPress={() => void handleSyncNow()}
          >
            <Text style={styles.primaryText}>
              {busy ? "Syncing..." : "Sync Space now"}
            </Text>
          </Pressable>
          <Pressable
            style={styles.secondaryButton}
            disabled={busy}
            onPress={() => void handleSignOut()}
          >
            <Text style={styles.secondaryText}>Sign out</Text>
          </Pressable>
        </View>
      </ScrollView>
    );
  }

  return (
    <ScrollView
      style={styles.screen}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={styles.container}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.card}>
        <Text style={styles.heading}>Sign in to Almetia</Text>
        <Text style={styles.subtitle}>
          Sync your offline Library, Safari shares, and Daily Recall cards with{" "}
          {DEFAULT_MOBILE_API_URL.replace(/^https?:\/\//, "")}.
        </Text>

        {!configured ? (
          <Text style={styles.error}>
            Set EXPO_PUBLIC_SUPABASE_URL and
            EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY to sign in.
          </Text>
        ) : null}
        {notice ? <Text style={styles.notice}>{notice}</Text> : null}
        {error ? <Text style={styles.error}>{error}</Text> : null}

        <Pressable
          style={styles.secondaryButton}
          disabled={busy || !configured}
          onPress={() => void handleGoogle()}
        >
          <Text style={styles.secondaryText}>Continue with Google</Text>
        </Pressable>

        <Text style={styles.divider}>or continue with email</Text>

        <TextInput
          value={email}
          onChangeText={setEmail}
          placeholder="you@domain.com"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          editable={!busy && !awaitingCode}
          style={styles.input}
        />

        {awaitingCode ? (
          <>
            <TextInput
              value={code}
              onChangeText={(value) => setCode(sanitizeMobileOtpCode(value))}
              placeholder="6-digit code"
              keyboardType="number-pad"
              maxLength={6}
              editable={!busy}
              style={[styles.input, styles.codeInput]}
            />
            <Pressable
              style={styles.primaryButton}
              disabled={busy || code.length !== 6}
              onPress={() => void handleVerifyCode()}
            >
              <Text style={styles.primaryText}>
                {busy ? "Verifying..." : "Verify & sign in"}
              </Text>
            </Pressable>
            <Pressable
              style={styles.ghostButton}
              disabled={busy}
              onPress={() => {
                setAwaitingCode(false);
                setCode("");
                setNotice(null);
              }}
            >
              <Text style={styles.ghostText}>Use a different email</Text>
            </Pressable>
          </>
        ) : (
          <Pressable
            style={styles.primaryButton}
            disabled={busy || !configured || email.trim().length === 0}
            onPress={() => void handleSendCode()}
          >
            <Text style={styles.primaryText}>
              {busy ? "Sending..." : "Send 6-digit sign-in code"}
            </Text>
          </Pressable>
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#faf8f4" },
  container: { padding: 18 },
  card: {
    backgroundColor: "#ffffff",
    borderRadius: 14,
    borderWidth: 1,
    borderColor: "#e4ded2",
    padding: 20,
    gap: 12,
  },
  heading: { fontSize: 20, fontWeight: "600", color: "#1a1c1e" },
  subtitle: { fontSize: 14, lineHeight: 20, color: "#5f6368" },
  divider: {
    textAlign: "center",
    fontSize: 12,
    color: "#5f6368",
    marginVertical: 4,
  },
  input: {
    borderWidth: 1,
    borderColor: "#e4ded2",
    borderRadius: 8,
    backgroundColor: "#faf8f4",
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 15,
    color: "#1a1c1e",
  },
  codeInput: {
    textAlign: "center",
    fontSize: 20,
    fontWeight: "600",
    letterSpacing: 6,
  },
  primaryButton: {
    backgroundColor: "#1d5b79",
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: "center",
  },
  primaryText: { color: "#ffffff", fontWeight: "600", fontSize: 15 },
  secondaryButton: {
    backgroundColor: "#faf8f4",
    borderWidth: 1,
    borderColor: "#e4ded2",
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: "center",
  },
  secondaryText: { color: "#1a1c1e", fontWeight: "600", fontSize: 15 },
  ghostButton: { paddingVertical: 8, alignItems: "center" },
  ghostText: { color: "#1d5b79", fontSize: 13, fontWeight: "500" },
  notice: { fontSize: 13, color: "#2d6a4f" },
  error: { fontSize: 13, color: "#b91c1c" },
});
