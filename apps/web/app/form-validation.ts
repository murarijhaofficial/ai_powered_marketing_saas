export function emailError(email: string) {
  if (email.length > 254 || email.indexOf("@") > 64 ||
      !/^[^\s@]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(email)) {
    return "Enter a valid email address.";
  }
  return "";
}

export function passwordError(password: string, isNew: boolean) {
  if (!password) return "Enter your password.";
  if (isNew && [...password].length < 15) return "Use at least 15 characters.";
  if (new TextEncoder().encode(password).length > 256 || /[\uD800-\uDFFF]/u.test(password)) return "Use a shorter password.";
  return "";
}

export function normalizeName(raw: string) {
  const name = raw.trim().normalize("NFC");
  return name && [...name].length <= 120 && !/[\p{Cc}\p{Cs}]/u.test(raw) ? name : null;
}
