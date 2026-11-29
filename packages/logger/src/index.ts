import { AsyncLocalStorage } from "node:async_hooks";

export const CORRELATION_ID_HEADER = "x-correlation-id";

export type DoorVia = "portal" | "rest" | "mcp" | "task" | "system";

export interface RequestLogContext {
  readonly correlationId: string;
  readonly via: DoorVia;
  readonly spaceId?: string;
}

const requestStorage = new AsyncLocalStorage<RequestLogContext>();

export function runWithRequestContext<T>(
  context: RequestLogContext,
  fn: () => T,
): T {
  return requestStorage.run(context, fn);
}

export function currentRequestContext(): RequestLogContext | undefined {
  return requestStorage.getStore();
}

const SENSITIVE_KEY_RE =
  /^(authorization|cookie|set-cookie|token|access_token|refresh_token|secret|password|api_key|apikey|client_secret|code_verifier|bearer)$/i;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;

function redactString(value: string): string {
  return value
    .replace(BEARER_RE, "Bearer [REDACTED]")
    .replace(JWT_RE, "[REDACTED_JWT]");
}

export function redactRecord(
  record: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    output[key] = SENSITIVE_KEY_RE.test(key)
      ? "[REDACTED]"
      : redactValue(entry, depth + 1);
  }
  return output;
}

export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED]";
  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value))
    return value.map((item) => redactValue(item, depth + 1));
  if (value instanceof Error) {
    return { name: value.name, message: redactString(value.message) };
  }
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    output[key] = SENSITIVE_KEY_RE.test(key)
      ? "[REDACTED]"
      : redactValue(entry, depth + 1);
  }
  return output;
}

export type LogLevel = "info" | "warn" | "error";

export interface LogRecord {
  readonly level: LogLevel;
  readonly event: string;
  readonly timestamp: string;
  readonly correlationId?: string;
  readonly via?: DoorVia;
  readonly spaceId?: string;
  readonly fields?: Record<string, unknown>;
}

export function formatLogRecord(
  level: LogLevel,
  event: string,
  fields?: Record<string, unknown>,
): string {
  const ctx = currentRequestContext();
  const redactedFields =
    fields === undefined ? undefined : redactRecord(fields);
  const record: LogRecord = {
    level,
    event,
    timestamp: new Date().toISOString(),
    ...(ctx?.correlationId !== undefined
      ? { correlationId: ctx.correlationId }
      : {}),
    ...(ctx?.via !== undefined ? { via: ctx.via } : {}),
    ...(ctx?.spaceId !== undefined ? { spaceId: ctx.spaceId } : {}),
    ...(redactedFields !== undefined ? { fields: redactedFields } : {}),
  };
  return JSON.stringify(record);
}

export function logInfo(event: string, fields?: Record<string, unknown>): void {
  process.stdout.write(`${formatLogRecord("info", event, fields)}\n`);
}

export function logWarn(event: string, fields?: Record<string, unknown>): void {
  process.stderr.write(`${formatLogRecord("warn", event, fields)}\n`);
}

export function logError(
  event: string,
  fields?: Record<string, unknown>,
): void {
  process.stderr.write(`${formatLogRecord("error", event, fields)}\n`);
}
