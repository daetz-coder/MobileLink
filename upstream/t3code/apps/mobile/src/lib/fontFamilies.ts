import { Platform } from "react-native";

export type MobileFontId = "system" | "dm-sans";

export interface MobileFontFamilies {
  readonly regular: string;
  readonly medium: string;
  readonly bold: string;
}

const SYSTEM_FAMILY = Platform.OS === "ios" ? "System" : "sans-serif";
export const SYSTEM_MONO_FAMILY = Platform.OS === "ios" ? "ui-monospace" : "monospace";

// A system family has one name for every weight, so text picks its weight with fontWeight.
export const MOBILE_FONT_FAMILIES: Readonly<Record<MobileFontId, MobileFontFamilies>> = {
  system: { regular: SYSTEM_FAMILY, medium: SYSTEM_FAMILY, bold: SYSTEM_FAMILY },
  "dm-sans": { regular: "DMSans-Regular", medium: "DMSans-Medium", bold: "DMSans-Bold" },
};

export const DEFAULT_MOBILE_FONT_ID: MobileFontId = Platform.OS === "ios" ? "system" : "dm-sans";

export function resolveMobileFontId(value: unknown): MobileFontId {
  return value === "system" || value === "dm-sans" ? value : DEFAULT_MOBILE_FONT_ID;
}

export function resolveFontFamilyVariables(fontId: MobileFontId): Record<string, string> {
  const families = MOBILE_FONT_FAMILIES[fontId];
  return {
    "--font-sans": families.regular,
    "--font-medium": families.medium,
    "--font-bold": families.bold,
    "--font-mono": SYSTEM_MONO_FAMILY,
  };
}
