export const probeJobType = "internal.probe";

export type ProbePayload = {
  result: "success" | "retry" | "permanent";
  delayMs: number;
};

export type JobPayloads = { [probeJobType]: ProbePayload };
export type JobType = keyof JobPayloads;

const registry = {
  [probeJobType]: {
    version: 1,
    parse(value: unknown): ProbePayload | null {
      if (value === null || typeof value !== "object" || Object.keys(value).length !== 2 ||
          !("result" in value) || !("delayMs" in value)) return null;
      const { result, delayMs } = value;
      if (result !== "success" && result !== "retry" && result !== "permanent") return null;
      if (typeof delayMs !== "number" || !Number.isInteger(delayMs) || delayMs < 0 || delayMs > 30_000) return null;
      return { result, delayMs };
    },
  },
} satisfies { [T in JobType]: { version: number; parse(value: unknown): JobPayloads[T] | null } };

export type RegisteredJob = { [T in JobType]: { type: T; version: number; payload: JobPayloads[T] } }[JobType];

export function parseJob(type: string, version: number, payload: unknown): RegisteredJob | null {
  if (!Object.hasOwn(registry, type)) return null;
  const registered = type as JobType;
  const definition = registry[registered];
  if (version !== definition.version) return null;
  const parsed = definition.parse(payload);
  return parsed ? { type: registered, version, payload: parsed } : null;
}
