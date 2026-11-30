import { GEIST_TOKENS, type ThemeTokens } from "../packages/ui/src/tokens";
import {
  type SmokeRoutes,
  type SmokeVerdict,
  smokeRoutes,
} from "./e2e/ui-smoke.spec";
import {
  type ControlHits,
  type ScanTargets,
  scanRawControls,
} from "./ui-controls.test";
import {
  type HexColorViolations,
  renderTokenCss,
  scanTextForHexColors,
  type TokenCss,
} from "./ui-tokens";

export function composeTokenCssAndHexScan(
  tokens: ThemeTokens,
): HexColorViolations {
  const css: TokenCss = renderTokenCss(tokens);
  return scanTextForHexColors(css);
}

export const B04_PROOF_ARROWS = {
  renderTokenCss,
  scanTextForHexColors,
  scanRawControls,
  smokeRoutes,
} as const;

export type B04ProofObjects = {
  readonly tokens: ThemeTokens;
  readonly css: TokenCss;
  readonly hexViolations: HexColorViolations;
  readonly targets: ScanTargets;
  readonly hits: ControlHits;
  readonly routes: SmokeRoutes;
  readonly verdict: SmokeVerdict;
};

export const B04_WITNESS_SAMPLE: HexColorViolations =
  composeTokenCssAndHexScan(GEIST_TOKENS);
