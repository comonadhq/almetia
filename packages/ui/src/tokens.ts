export interface ColorPair {
  readonly light: string;
  readonly dark: string;
}

export interface GeistColorTokens {
  readonly "background-100": ColorPair;
  readonly "background-200": ColorPair;
  readonly "gray-100": ColorPair;
  readonly "gray-200": ColorPair;
  readonly "gray-300": ColorPair;
  readonly "gray-400": ColorPair;
  readonly "gray-500": ColorPair;
  readonly "gray-600": ColorPair;
  readonly "gray-700": ColorPair;
  readonly "gray-800": ColorPair;
  readonly "gray-900": ColorPair;
  readonly "gray-1000": ColorPair;
  readonly "gray-alpha-100": ColorPair;
  readonly "gray-alpha-200": ColorPair;
  readonly "gray-alpha-400": ColorPair;
  readonly "blue-100": ColorPair;
  readonly "blue-700": ColorPair;
  readonly "blue-900": ColorPair;
  readonly "red-100": ColorPair;
  readonly "red-700": ColorPair;
  readonly "red-900": ColorPair;
  readonly "amber-100": ColorPair;
  readonly "amber-700": ColorPair;
  readonly "amber-900": ColorPair;
  readonly "green-100": ColorPair;
  readonly "green-700": ColorPair;
  readonly "green-900": ColorPair;
  readonly "teal-700": ColorPair;
  readonly "purple-700": ColorPair;
  readonly "pink-700": ColorPair;
  readonly "focus-color": ColorPair;
  readonly overlay: ColorPair;
  readonly "on-accent": ColorPair;
}

export interface GeistRadiusTokens {
  readonly materialBase: string;
  readonly materialSmall: string;
  readonly materialMedium: string;
  readonly materialLarge: string;
  readonly materialTooltip: string;
  readonly materialMenu: string;
  readonly materialModal: string;
  readonly materialFullscreen: string;
}

export interface GeistShadowTokens {
  readonly border: ColorPair;
  readonly small: ColorPair;
  readonly menu: ColorPair;
}

export interface GeistFontTokens {
  readonly sans: string;
  readonly mono: string;
  readonly serif: string;
}

export interface GeistSpacingTokens {
  readonly unit: string;
  readonly controlSm: string;
  readonly controlMd: string;
  readonly controlLg: string;
}

export interface GeistTypographyTokens {
  readonly fontSize: string;
  readonly lineHeight: string;
}

export interface ExtensionBadgeColors {
  readonly ok: string;
  readonly warn: string;
  readonly error: string;
}

export interface ThemeTokens {
  readonly colors: GeistColorTokens;
  readonly radii: GeistRadiusTokens;
  readonly shadows: GeistShadowTokens;
  readonly fonts: GeistFontTokens;
  readonly spacing: GeistSpacingTokens;
  readonly typography: GeistTypographyTokens;
  readonly badgeColors: ExtensionBadgeColors;
}

export const GEIST_TOKENS = {
  colors: {
    "background-100": { light: "hsl(0 0% 100%)", dark: "hsl(0 0% 4%)" },
    "background-200": { light: "hsl(0 0% 98%)", dark: "hsl(0 0% 0%)" },
    "gray-100": { light: "hsl(0 0% 95%)", dark: "hsl(0 0% 10%)" },
    "gray-200": { light: "hsl(0 0% 92%)", dark: "hsl(0 0% 12%)" },
    "gray-300": { light: "hsl(0 0% 90%)", dark: "hsl(0 0% 16%)" },
    "gray-400": { light: "hsl(0 0% 92%)", dark: "hsl(0 0% 18%)" },
    "gray-500": { light: "hsl(0 0% 79%)", dark: "hsl(0 0% 27%)" },
    "gray-600": { light: "hsl(0 0% 66%)", dark: "hsl(0 0% 53%)" },
    "gray-700": { light: "hsl(0 0% 56%)", dark: "hsl(0 0% 56%)" },
    "gray-800": { light: "hsl(0 0% 49%)", dark: "hsl(0 0% 49%)" },
    "gray-900": { light: "hsl(0 0% 30%)", dark: "hsl(0 0% 63%)" },
    "gray-1000": { light: "hsl(0 0% 9%)", dark: "hsl(0 0% 93%)" },
    "gray-alpha-100": {
      light: "hsl(0 0% 0% / 0.04)",
      dark: "hsl(0 0% 100% / 0.06)",
    },
    "gray-alpha-200": {
      light: "hsl(0 0% 0% / 0.06)",
      dark: "hsl(0 0% 100% / 0.09)",
    },
    "gray-alpha-400": {
      light: "hsl(0 0% 0% / 0.08)",
      dark: "hsl(0 0% 100% / 0.14)",
    },
    "blue-100": { light: "hsl(212 100% 96%)", dark: "hsl(212 100% 12%)" },
    "blue-700": { light: "hsl(212 100% 48%)", dark: "hsl(212 100% 48%)" },
    "blue-900": { light: "hsl(211 100% 42%)", dark: "hsl(210 100% 66%)" },
    "red-100": { light: "hsl(358 100% 96%)", dark: "hsl(358 75% 13%)" },
    "red-700": { light: "hsl(358 75% 59%)", dark: "hsl(358 75% 59%)" },
    "red-900": { light: "hsl(358 66% 48%)", dark: "hsl(358 100% 69%)" },
    "amber-100": { light: "hsl(39 100% 94%)", dark: "hsl(39 80% 14%)" },
    "amber-700": { light: "hsl(39 100% 57%)", dark: "hsl(39 100% 57%)" },
    "amber-900": { light: "hsl(30 100% 32%)", dark: "hsl(39 90% 60%)" },
    "green-100": { light: "hsl(131 41% 95%)", dark: "hsl(131 41% 12%)" },
    "green-700": { light: "hsl(131 41% 46%)", dark: "hsl(131 41% 46%)" },
    "green-900": { light: "hsl(131 43% 32%)", dark: "hsl(131 43% 57%)" },
    "teal-700": { light: "hsl(173 80% 36%)", dark: "hsl(173 80% 36%)" },
    "purple-700": { light: "hsl(272 51% 54%)", dark: "hsl(272 51% 54%)" },
    "pink-700": { light: "hsl(336 80% 58%)", dark: "hsl(336 80% 58%)" },
    "focus-color": { light: "hsl(212 100% 48%)", dark: "hsl(210 100% 66%)" },
    overlay: { light: "hsl(0 0% 0% / 0.45)", dark: "hsl(0 0% 0% / 0.72)" },
    "on-accent": { light: "hsl(0 0% 100%)", dark: "hsl(0 0% 4%)" },
  },
  radii: {
    materialBase: "6px",
    materialSmall: "6px",
    materialMedium: "12px",
    materialLarge: "12px",
    materialTooltip: "6px",
    materialMenu: "12px",
    materialModal: "12px",
    materialFullscreen: "16px",
  },
  shadows: {
    border: {
      light: "0 0 0 1px hsl(0 0% 0% / 0.08)",
      dark: "0 0 0 1px hsl(0 0% 100% / 0.145)",
    },
    small: {
      light: "0px 2px 2px hsl(0 0% 0% / 0.04)",
      dark: "0px 2px 2px hsl(0 0% 0% / 0.35)",
    },
    menu: {
      light:
        "0 0 0 1px hsl(0 0% 0% / 0.08), 0px 1px 1px hsl(0 0% 0% / 0.02), 0px 4px 8px -4px hsl(0 0% 0% / 0.04), 0px 16px 24px -8px hsl(0 0% 0% / 0.06)",
      dark: "0 0 0 1px hsl(0 0% 100% / 0.145), 0px 4px 12px -2px hsl(0 0% 0% / 0.55), 0px 16px 24px -8px hsl(0 0% 0% / 0.7)",
    },
  },
  fonts: {
    sans: "var(--font-geist-sans), ui-sans-serif, system-ui, -apple-system, sans-serif",
    mono: "var(--font-geist-mono), ui-monospace, SFMono-Regular, Menlo, monospace",
    serif: 'var(--font-newsreader), Georgia, Cambria, "Times New Roman", serif',
  },
  spacing: {
    unit: "0.25rem",
    controlSm: "32px",
    controlMd: "36px",
    controlLg: "40px",
  },
  typography: {
    fontSize: "0.875rem",
    lineHeight: "1.5",
  },
  badgeColors: {
    ok: "#2e753b",
    warn: "#a35200",
    error: "#cb2a2f",
  },
} as const satisfies ThemeTokens;

export type GeistColorKey = keyof GeistColorTokens;

export const SEMANTIC_COLOR_ROLES = {
  background: "background-100",
  surface: "background-200",
  surfaceRaised: "gray-100",
  border: "gray-alpha-400",
  separator: "gray-alpha-200",
  text: "gray-1000",
  textMuted: "gray-900",
  textFaint: "gray-700",
  accent: "blue-700",
  onAccent: "on-accent",
  danger: "red-900",
  warning: "amber-900",
  success: "green-900",
  focus: "focus-color",
  scrim: "overlay",
} as const satisfies Record<string, GeistColorKey>;

export type SemanticColorRole = keyof typeof SEMANTIC_COLOR_ROLES;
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

export interface GeneratedMobileTokensModule {
  readonly GEIST_MOBILE_TOKENS: Readonly<
    Record<MobileColorScheme, MobileThemeTokens>
  >;
  readonly GEIST_TOKENS_HASH: string;
}
