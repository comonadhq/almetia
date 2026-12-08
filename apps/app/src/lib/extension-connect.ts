import {
  type ExtensionAuthorizeInput,
  ExtensionAuthorizeInputSchema,
} from "@almetia/schemas";

function readSingleQueryParam(
  params: Record<string, string | string[] | undefined>,
  key: string,
):
  | { readonly ok: true; readonly value: string | undefined }
  | { readonly ok: false } {
  const raw = params[key];
  if (Array.isArray(raw)) {
    return { ok: false };
  }
  return { ok: true, value: raw };
}

export function parseExtensionConnectParams(
  params: Record<string, string | string[] | undefined>,
):
  | { readonly ok: true; readonly data: ExtensionAuthorizeInput }
  | { readonly ok: false } {
  const browser = readSingleQueryParam(params, "browser");
  const redirectUri = readSingleQueryParam(params, "redirect_uri");
  const codeChallenge = readSingleQueryParam(params, "code_challenge");
  const codeChallengeMethod = readSingleQueryParam(
    params,
    "code_challenge_method",
  );
  const state = readSingleQueryParam(params, "state");
  const deviceLabel = readSingleQueryParam(params, "device_label");

  if (
    !browser.ok ||
    !redirectUri.ok ||
    !codeChallenge.ok ||
    !codeChallengeMethod.ok ||
    !state.ok ||
    !deviceLabel.ok
  ) {
    return { ok: false };
  }

  const parsed = ExtensionAuthorizeInputSchema.safeParse({
    browser: browser.value,
    redirectUri: redirectUri.value,
    codeChallenge: codeChallenge.value,
    codeChallengeMethod: codeChallengeMethod.value,
    state: state.value,
    ...(deviceLabel.value !== undefined && deviceLabel.value.length > 0
      ? { deviceLabel: deviceLabel.value }
      : {}),
  });

  if (!parsed.success) {
    return { ok: false };
  }
  return { ok: true, data: parsed.data };
}
