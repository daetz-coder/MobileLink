/** Settings pages a Settings row opens. */
export const SETTINGS_PAGE_TARGETS = [
  "SettingsEnvironments",
  "SettingsAppearance",
  "SettingsUsage",
  "SettingsLanguage",
  "SettingsOrganization",
  "SettingsKeyboard",
  "SettingsFollowUp",
  "SettingsProjectGrouping",
  "SettingsOpenSourceLicenses",
] as const;

export type SettingsPageTarget = (typeof SETTINGS_PAGE_TARGETS)[number];
