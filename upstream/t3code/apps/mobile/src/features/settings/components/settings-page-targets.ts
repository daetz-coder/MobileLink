/** Settings pages a Settings row opens. */
export const SETTINGS_PAGE_TARGETS = [
  "SettingsEnvironments",
  "SettingsMacAdmin",
  "SettingsAppearance",
  "SettingsUsage",
  "SettingsLanguage",
  "SettingsOrganization",
  "SettingsKeyboard",
  "SettingsVoice",
  "SettingsFollowUp",
  "SettingsProjectGrouping",
  "SettingsOpenSourceLicenses",
] as const;

export type SettingsPageTarget = (typeof SETTINGS_PAGE_TARGETS)[number];
