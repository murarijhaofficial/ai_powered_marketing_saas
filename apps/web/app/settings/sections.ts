export const settingsSections = {
  organization: "Organization",
  workspaces: "Workspaces",
  account: "Account",
};

export type SettingsSection = keyof typeof settingsSections;

export function isSettingsSection(value: string): value is SettingsSection {
  return Object.hasOwn(settingsSections, value);
}
