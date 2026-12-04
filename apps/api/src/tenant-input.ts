const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readId(value: unknown) {
  if (typeof value !== "string" || !uuid.test(value) || value === "00000000-0000-0000-0000-000000000000") return null;
  return value.toLowerCase();
}

export function readField(body: unknown, key: string): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 ||
      !Object.hasOwn(body, key)) return undefined;
  return (body as Record<string, unknown>)[key];
}

export function readName(body: unknown) {
  const raw = readField(body, "name");
  if (typeof raw !== "string" || /[\p{Cc}\p{Cs}]/u.test(raw)) return null;
  const name = raw.trim().normalize("NFC");
  return name && [...name].length <= 120 ? name : null;
}

export function readMembershipRole(body: unknown) {
  const role = readField(body, "role");
  return role === "owner" || role === "admin" || role === "member" || role === null ? role : undefined;
}

export function page<T extends { id: string }>(entries: T[]) {
  const items = entries.slice(0, 100);
  return { items, nextCursor: entries.length > 100 ? items.at(-1)!.id : null };
}
