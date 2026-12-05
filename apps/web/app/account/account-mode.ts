const modes = ["register", "forgot-password", "reset-password", "verify-email", "accept-invitation"] as const;
export type Mode = typeof modes[number];

export function isAccountMode(value: string): value is Mode {
  return modes.some((mode) => mode === value);
}
