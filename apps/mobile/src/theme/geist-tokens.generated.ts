export type SemanticColorRole =
  | "background"
  | "surface"
  | "surfaceRaised"
  | "border"
  | "separator"
  | "text"
  | "textMuted"
  | "textFaint"
  | "accent"
  | "onAccent"
  | "danger"
  | "warning"
  | "success"
  | "focus"
  | "scrim";

export type HexColor = `#${string}`;
export type MobileColorScheme = "light" | "dark";

export interface MobileThemeTokens {
  readonly colors: Readonly<Record<SemanticColorRole, HexColor>>;
  readonly radii: {
    readonly small: number;
    readonly medium: number;
    readonly large: number;
  };
  readonly spacingUnit: number;
  readonly controlHeight: {
    readonly sm: number;
    readonly md: number;
    readonly lg: number;
  };
}

export const GEIST_TOKENS_HASH = "769c07cbb2b16d5561f8f9f46235086439ff311e3bfe137653c73ca1c53a30fe" as const;

export const GEIST_MOBILE_TOKENS: Readonly<
  Record<MobileColorScheme, MobileThemeTokens>
> = {
  light: {
    colors: {
      background: "#ffffff",
      surface: "#fafafa",
      surfaceRaised: "#f2f2f2",
      border: "#00000014",
      separator: "#0000000f",
      text: "#171717",
      textMuted: "#4d4d4d",
      textFaint: "#8f8f8f",
      accent: "#0072f5",
      onAccent: "#ffffff",
      danger: "#cb2a2f",
      warning: "#a35200",
      success: "#2f753b",
      focus: "#0072f5",
      scrim: "#00000073",
    },
    radii: {
      small: 6,
      medium: 12,
      large: 12,
    },
    spacingUnit: 4,
    controlHeight: {
      sm: 32,
      md: 36,
      lg: 40,
    },
  },
  dark: {
    colors: {
      background: "#0a0a0a",
      surface: "#000000",
      surfaceRaised: "#1a1a1a",
      border: "#ffffff24",
      separator: "#ffffff17",
      text: "#ededed",
      textMuted: "#a1a1a1",
      textFaint: "#8f8f8f",
      accent: "#0072f5",
      onAccent: "#0a0a0a",
      danger: "#ff6166",
      warning: "#f5b53d",
      success: "#62c073",
      focus: "#52a8ff",
      scrim: "#000000b8",
    },
    radii: {
      small: 6,
      medium: 12,
      large: 12,
    },
    spacingUnit: 4,
    controlHeight: {
      sm: 32,
      md: 36,
      lg: 40,
    },
  },
} as const;
