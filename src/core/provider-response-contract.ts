export type ProviderJsonValue =
  | null | boolean | number | string | ProviderJsonValue[]
  | { [key: string]: ProviderJsonValue };

export type ProviderResponseMetadata = {
  modelId?: string;
  providerRequestId?: string;
  latencyMs?: number;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  quota?: { remaining?: number; resetAt?: number };
};

export type ProviderResponse =
  | { status: "success"; content: ProviderJsonValue; metadata?: ProviderResponseMetadata }
  | { status: "partial"; content: ProviderJsonValue; incompleteReason?: string; metadata?: ProviderResponseMetadata }
  | { status: "refusal"; refusal: { reason: string; message?: string }; metadata?: ProviderResponseMetadata };

export class ProviderResponseValidationError extends Error {
  readonly code = "invalid_provider_response";
  constructor() {
    super("invalid_provider_response");
    this.name = "ProviderResponseValidationError";
  }
}

const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_DEPTH = 12;
const MAX_NODES = 10_000;
const MAX_STRING_LENGTH = 65_536;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function ownValue(record: Record<string, unknown>, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor || !("value" in descriptor)) throw new ProviderResponseValidationError();
  return descriptor.value;
}

function assertKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(record).some(key => !allowed.includes(key))) {
    throw new ProviderResponseValidationError();
  }
}

function addSerializedBytes(value: unknown, state: { bytes: number }): void {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new ProviderResponseValidationError();
  state.bytes += new TextEncoder().encode(serialized).byteLength;
  if (state.bytes > MAX_RESPONSE_BYTES) throw new ProviderResponseValidationError();
}

function cloneJsonValue(
  value: unknown, depth: number, state: { nodes: number; bytes: number }
): ProviderJsonValue {
  state.nodes += 1;
  if (state.nodes > MAX_NODES || depth > MAX_DEPTH) throw new ProviderResponseValidationError();
  if (value === null || typeof value === "boolean" || typeof value === "string" || typeof value === "number") {
    if (typeof value === "string" && value.length > MAX_STRING_LENGTH) {
      throw new ProviderResponseValidationError();
    }
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new ProviderResponseValidationError();
    }
    addSerializedBytes(value, state);
    return value;
  }
  if (Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length !== value.length || value.length > MAX_NODES - state.nodes) {
      throw new ProviderResponseValidationError();
    }
    state.bytes += 2;
    if (state.bytes > MAX_RESPONSE_BYTES) throw new ProviderResponseValidationError();
    const cloned: ProviderJsonValue[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) state.bytes += 1;
      if (state.bytes > MAX_RESPONSE_BYTES) throw new ProviderResponseValidationError();
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !("value" in descriptor)) throw new ProviderResponseValidationError();
      cloned.push(cloneJsonValue(descriptor.value, depth + 1, state));
    }
    return cloned;
  }
  if (!isRecord(value)) throw new ProviderResponseValidationError();
  const keys = Object.keys(value);
  if (keys.length > MAX_NODES - state.nodes) throw new ProviderResponseValidationError();
  state.bytes += 2;
  if (state.bytes > MAX_RESPONSE_BYTES) throw new ProviderResponseValidationError();
  const cloned: { [key: string]: ProviderJsonValue } = {};
  for (let index = 0; index < keys.length; index += 1) {
    const key = keys[index]!;
    if (key === "__proto__" || key === "prototype" || key === "constructor" || key.length > 256) {
      throw new ProviderResponseValidationError();
    }
    if (index > 0) state.bytes += 1;
    addSerializedBytes(key, state);
    state.bytes += 1;
    if (state.bytes > MAX_RESPONSE_BYTES) throw new ProviderResponseValidationError();
    Object.defineProperty(cloned, key, {
      value: cloneJsonValue(ownValue(value, key), depth + 1, state),
      enumerable: true, configurable: false, writable: false
    });
  }
  return cloned;
}

function optionalText(record: Record<string, unknown>, key: string, maxLength: number): string | undefined {
  if (!Object.hasOwn(record, key)) return undefined;
  const value = ownValue(record, key);
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new ProviderResponseValidationError();
  }
  return value;
}

function optionalCount(record: Record<string, unknown>, key: string): number | undefined {
  if (!Object.hasOwn(record, key)) return undefined;
  const value = ownValue(record, key);
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ProviderResponseValidationError();
  }
  return value;
}

function validateMetadata(value: unknown): ProviderResponseMetadata | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new ProviderResponseValidationError();
  assertKeys(value, ["modelId", "providerRequestId", "latencyMs", "usage", "quota"]);
  const modelId = optionalText(value, "modelId", 200);
  const providerRequestId = optionalText(value, "providerRequestId", 256);
  let latencyMs: number | undefined;
  if (Object.hasOwn(value, "latencyMs")) {
    const raw = ownValue(value, "latencyMs");
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 600_000) {
      throw new ProviderResponseValidationError();
    }
    latencyMs = raw;
  }
  let usage: ProviderResponseMetadata["usage"];
  if (Object.hasOwn(value, "usage")) {
    const raw = ownValue(value, "usage");
    if (!isRecord(raw)) throw new ProviderResponseValidationError();
    assertKeys(raw, ["inputTokens", "outputTokens", "totalTokens"]);
    const inputTokens = optionalCount(raw, "inputTokens");
    const outputTokens = optionalCount(raw, "outputTokens");
    const totalTokens = optionalCount(raw, "totalTokens");
    if (totalTokens !== undefined && inputTokens !== undefined && outputTokens !== undefined &&
        totalTokens < inputTokens + outputTokens) throw new ProviderResponseValidationError();
    usage = {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {})
    };
  }
  let quota: ProviderResponseMetadata["quota"];
  if (Object.hasOwn(value, "quota")) {
    const raw = ownValue(value, "quota");
    if (!isRecord(raw)) throw new ProviderResponseValidationError();
    assertKeys(raw, ["remaining", "resetAt"]);
    const remaining = optionalCount(raw, "remaining");
    let resetAt: number | undefined;
    if (Object.hasOwn(raw, "resetAt")) {
      const timestamp = ownValue(raw, "resetAt");
      if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) {
        throw new ProviderResponseValidationError();
      }
      resetAt = timestamp;
    }
    quota = {
      ...(remaining !== undefined ? { remaining } : {}),
      ...(resetAt !== undefined ? { resetAt } : {})
    };
  }
  return {
    ...(modelId !== undefined ? { modelId } : {}),
    ...(providerRequestId !== undefined ? { providerRequestId } : {}),
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...(usage !== undefined ? { usage } : {}),
    ...(quota !== undefined ? { quota } : {})
  };
}

/** Normalize bounded untrusted adapter data; content is never executable instruction. */
export function validateProviderResponse(value: unknown): ProviderResponse {
  try {
    if (!isRecord(value)) throw new ProviderResponseValidationError();
    const status = ownValue(value, "status");
    const hasMetadata = Object.hasOwn(value, "metadata");
    if (hasMetadata && ownValue(value, "metadata") === undefined) {
      throw new ProviderResponseValidationError();
    }
    const metadata = validateMetadata(hasMetadata ? ownValue(value, "metadata") : undefined);
    let normalized: ProviderResponse;
    if (status === "success") {
      assertKeys(value, ["status", "content", "metadata"]);
      if (!Object.hasOwn(value, "content")) throw new ProviderResponseValidationError();
      normalized = {
        status, content: cloneJsonValue(ownValue(value, "content"), 0, { nodes: 0, bytes: 0 }),
        ...(metadata ? { metadata } : {})
      };
    } else if (status === "partial") {
      assertKeys(value, ["status", "content", "incompleteReason", "metadata"]);
      if (!Object.hasOwn(value, "content")) throw new ProviderResponseValidationError();
      const incompleteReason = optionalText(value, "incompleteReason", 500);
      normalized = {
        status, content: cloneJsonValue(ownValue(value, "content"), 0, { nodes: 0, bytes: 0 }),
        ...(incompleteReason ? { incompleteReason } : {}), ...(metadata ? { metadata } : {})
      };
    } else if (status === "refusal") {
      assertKeys(value, ["status", "refusal", "metadata"]);
      const rawRefusal = ownValue(value, "refusal");
      if (!isRecord(rawRefusal)) throw new ProviderResponseValidationError();
      assertKeys(rawRefusal, ["reason", "message"]);
      const reason = optionalText(rawRefusal, "reason", 200);
      if (!reason) throw new ProviderResponseValidationError();
      const message = optionalText(rawRefusal, "message", 4_096);
      normalized = { status, refusal: { reason, ...(message ? { message } : {}) },
        ...(metadata ? { metadata } : {}) };
    } else {
      throw new ProviderResponseValidationError();
    }
    if (new TextEncoder().encode(JSON.stringify(normalized)).byteLength > MAX_RESPONSE_BYTES) {
      throw new ProviderResponseValidationError();
    }
    return normalized;
  } catch {
    throw new ProviderResponseValidationError();
  }
}
