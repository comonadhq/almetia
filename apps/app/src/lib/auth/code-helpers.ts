export const CODE_INPUT_LENGTH = 6;
export const RESEND_COOLDOWN_SECONDS = 60;
export const PREFERRED_PROVIDER_COOKIE = "almetia_last_provider";
export type PreferredSignInProvider = "google" | "email";

export function codeDigits(raw: string): string {
  return raw.replace(/\D/gu, "");
}

export function sanitiseCode(raw: string): string {
  return codeDigits(raw).slice(0, CODE_INPUT_LENGTH);
}

export function completesCode(previous: string, next: string): boolean {
  return next.length === CODE_INPUT_LENGTH && previous !== next;
}

export function cooldownRemaining(
  sentAt: number,
  now: number,
  cooldownSeconds: number,
): number {
  return Math.max(0, Math.ceil((sentAt + cooldownSeconds * 1000 - now) / 1000));
}

export function formatCooldown(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeEmail(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!SIMPLE_EMAIL_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}
