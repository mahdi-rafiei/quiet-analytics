/**
 * Wire protocol v1 rules. `protocol/batch.v1.schema.json` holds the same
 * patterns and limits, and a test keeps the two identical.
 */
const PROTOCOL_VERSION = 1;
export const MAX_EVENTS_PER_BATCH = 50;
export const MAX_BODY_BYTES = 32 * 1024;
export const MAX_PROPS = 8;
/** In Unicode code points, as JSON Schema's `maxLength` counts. */
export const MAX_STRING_PROP_LENGTH = 128;
/** Event and prop names: snake_case, up to 64 characters. */
export const NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
/** `MAJOR.MINOR.PATCH`, numbers only, so it can't carry an identifier. */
export const APP_VERSION_PATTERN = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;
/** `YYYY-MM-DDTHH` of a real calendar day, leap years included. */
export const HOUR_PATTERN =
  /^(\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\d|3[01])|(0[469]|11)-(0[1-9]|[12]\d|30)|02-(0[1-9]|1\d|2[0-8]))|(\d{2}(0[48]|[2468][048]|[13579][26])|([02468][048]|[13579][26])00)-02-29)T([01]\d|2[0-3])$/;

/** Length in code points, so a surrogate pair counts once. */
export function codePointLength(value: string): number {
  let length = 0;
  for (const _ of value) length++;
  return length;
}

export interface WireEvent {
  name: string;
  /** UTC hour, `YYYY-MM-DDTHH`. */
  hour: string;
  props?: Record<string, string | number | boolean>;
}

export interface WireBatch {
  v: 1;
  appVersion?: string;
  events: unknown[];
}

export type EnvelopeResult = { ok: true; batch: WireBatch } | { ok: false; reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

/**
 * Checks the batch envelope. A bad envelope rejects the whole request (400);
 * the events inside are checked one by one with {@link parseEvent}.
 */
export function parseEnvelope(body: unknown): EnvelopeResult {
  if (!isPlainObject(body)) return { ok: false, reason: 'body must be an object' };
  for (const key of Object.keys(body)) {
    if (key !== 'v' && key !== 'appVersion' && key !== 'events') {
      return { ok: false, reason: `unknown field "${key}"` };
    }
  }
  if (body.v !== PROTOCOL_VERSION) return { ok: false, reason: 'unsupported version' };
  if (
    body.appVersion !== undefined &&
    (typeof body.appVersion !== 'string' || !APP_VERSION_PATTERN.test(body.appVersion))
  ) {
    return { ok: false, reason: 'invalid appVersion' };
  }
  const { events } = body;
  if (!Array.isArray(events) || events.length < 1 || events.length > MAX_EVENTS_PER_BATCH) {
    return {
      ok: false,
      reason: `events must hold 1 to ${MAX_EVENTS_PER_BATCH} items`,
    };
  }
  return { ok: true, batch: body as unknown as WireBatch };
}

/** Checks one event's wire shape. Returns `null` when it doesn't match. */
export function parseEvent(raw: unknown): WireEvent | null {
  if (!isPlainObject(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (key !== 'name' && key !== 'hour' && key !== 'props') return null;
  }
  const { name, hour, props } = raw;
  if (typeof name !== 'string' || !NAME_PATTERN.test(name)) return null;
  if (typeof hour !== 'string' || !HOUR_PATTERN.test(hour)) return null;
  if (props !== undefined) {
    if (!isPlainObject(props)) return null;
    const entries = Object.entries(props);
    if (entries.length > MAX_PROPS) return null;
    for (const [key, value] of entries) {
      if (!NAME_PATTERN.test(key)) return null;
      const ok =
        (typeof value === 'string' && codePointLength(value) <= MAX_STRING_PROP_LENGTH) ||
        (typeof value === 'number' && Number.isFinite(value)) ||
        typeof value === 'boolean';
      if (!ok) return null;
    }
  }
  return raw as unknown as WireEvent;
}

/** Milliseconds since epoch at the start of a wire hour. */
export function hourToEpoch(hour: string): number {
  return Date.parse(`${hour}:00:00Z`);
}

export const DAY_MS = 86_400_000;

/** UTC day of a date, `YYYY-MM-DD`. */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** When a UTC day starts. */
export function startOfDay(day: string): Date {
  return new Date(`${day}T00:00:00Z`);
}

/** When a UTC day ends. */
export function endOfDay(day: string): Date {
  return new Date(startOfDay(day).getTime() + DAY_MS);
}
