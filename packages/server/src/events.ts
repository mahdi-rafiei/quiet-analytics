import { codePointLength, MAX_PROPS, MAX_STRING_PROP_LENGTH, NAME_PATTERN } from './protocol.js';
import type { StoredPropValue } from './types.js';

/** Optional text for admin pickers, in whatever language the app uses. */
export interface Described {
  /** A human name, e.g. `Playback started`. */
  label?: string;
  /** What it means; for an event, when it fires. */
  description?: string;
}

/** A string property whose value must be one of these; the object form can carry text. */
export type EnumPropSpec =
  | readonly string[]
  | (Described & { type: 'enum'; values: readonly string[] });
/** A number property, stored as the range it falls into. */
export interface NumberPropSpec extends Described {
  type: 'number';
  /** Ascending bucket edges, e.g. `[10, 60, 300]` gives `<10`, `10-60`, `60-300`, `300+`. */
  buckets: readonly number[];
}
export interface BooleanPropSpec extends Described {
  type: 'boolean';
}
export type PropSpec = EnumPropSpec | NumberPropSpec | BooleanPropSpec;

export interface EventSpec extends Described {
  props?: Record<string, PropSpec>;
}

export type EventSpecs = Record<string, EventSpec>;

/** A prop as {@link eventCatalog} lists it. `values` are what it is stored as, and what `where` takes. */
export type CatalogProp = Described & { name: string } & (
    | { type: 'enum'; values: string[] }
    | { type: 'number'; buckets: number[]; values: string[] }
    | { type: 'boolean'; values: boolean[] }
  );

/** An event as {@link eventCatalog} lists it. */
export interface CatalogEvent extends Described {
  name: string;
  props: CatalogProp[];
}

type CompiledProp =
  | { kind: 'enum'; values: ReadonlySet<string> }
  | { kind: 'number'; buckets: readonly number[] }
  | { kind: 'boolean' };

type Compiled = ReadonlyMap<string, ReadonlyMap<string, CompiledProp>>;

declare const checked: unique symbol;

/** A checked event allowlist made by {@link defineEvents}, to pass to the handler. */
export interface EventDefinitions {
  readonly [checked]: true;
}

// The checked specs stay private to this module, so callers can't change them.
const checkedSpecs = new WeakMap<
  EventDefinitions,
  { compiled: Compiled; catalog: CatalogEvent[] }
>();

/** The checked specs of `definitions`, or `undefined` if `defineEvents` didn't make it. */
export function compiledEvents(definitions: EventDefinitions): Compiled | undefined {
  return checkedSpecs.get(definitions)?.compiled;
}

/**
 * Every declared event with its text and props, in declaration order, for
 * the pickers of an admin UI. Returns a fresh copy on each call.
 */
export function eventCatalog(definitions: EventDefinitions): CatalogEvent[] {
  const specs = checkedSpecs.get(definitions);
  if (!specs) throw new TypeError('eventCatalog: pass `events` from defineEvents()');
  return structuredClone(specs.catalog);
}

/**
 * Declares the events an app may send, and how each property is checked.
 * Throws on an invalid definition, so mistakes fail at startup.
 */
export function defineEvents(specs: EventSpecs): EventDefinitions {
  const compiled = new Map<string, ReadonlyMap<string, CompiledProp>>();
  const catalog: CatalogEvent[] = [];
  const entries = Object.entries(specs);
  if (entries.length === 0) {
    throw new TypeError('defineEvents: declare at least one event');
  }
  for (const [name, spec] of entries) {
    if (!NAME_PATTERN.test(name)) {
      throw new TypeError(
        `defineEvents: invalid event name "${name}" (use snake_case, up to 64 chars)`,
      );
    }
    const props = new Map<string, CompiledProp>();
    const catalogProps: CatalogProp[] = [];
    const propEntries = Object.entries(spec?.props ?? {});
    if (propEntries.length > MAX_PROPS) {
      throw new TypeError(`defineEvents: event "${name}" declares more than ${MAX_PROPS} props`);
    }
    for (const [prop, propSpec] of propEntries) {
      if (!NAME_PATTERN.test(prop)) {
        throw new TypeError(`defineEvents: invalid prop name "${name}.${prop}" (use snake_case)`);
      }
      const path = `${name}.${prop}`;
      const compiledProp = compileProp(path, propSpec);
      props.set(prop, compiledProp);
      catalogProps.push(catalogProp(prop, compiledProp, text(path, propSpec)));
    }
    compiled.set(name, props);
    catalog.push({ name, ...text(name, spec), props: catalogProps });
  }
  // An opaque key: the checked specs stay in `checkedSpecs`.
  const definitions = Object.freeze({}) as EventDefinitions;
  checkedSpecs.set(definitions, { compiled, catalog });
  return definitions;
}

/** The label and description of a spec, checked to be strings. */
function text(path: string, spec: object | undefined): Described {
  const out: Described = {};
  for (const field of ['label', 'description'] as const) {
    const value = (spec as Described | undefined)?.[field];
    if (value === undefined) continue;
    if (typeof value !== 'string') {
      throw new TypeError(`defineEvents: "${path}" ${field} must be a string`);
    }
    out[field] = value;
  }
  return out;
}

function catalogProp(name: string, prop: CompiledProp, described: Described): CatalogProp {
  switch (prop.kind) {
    case 'enum':
      return { name, ...described, type: 'enum', values: [...prop.values] };
    case 'number':
      return {
        name,
        ...described,
        type: 'number',
        buckets: [...prop.buckets],
        values: bucketLabels(prop.buckets),
      };
    case 'boolean':
      return { name, ...described, type: 'boolean', values: [false, true] };
  }
}

function compileProp(path: string, spec: PropSpec): CompiledProp {
  const objectSpec = (Array.isArray(spec) ? { type: 'enum', values: spec } : spec) as
    | Exclude<PropSpec, readonly string[]>
    | undefined;
  if (objectSpec?.type === 'enum') {
    const { values } = objectSpec;
    if (
      !Array.isArray(values) ||
      values.length === 0 ||
      !values.every(
        (v) => typeof v === 'string' && v !== '' && codePointLength(v) <= MAX_STRING_PROP_LENGTH,
      )
    ) {
      throw new TypeError(
        `defineEvents: "${path}" needs a non-empty list of strings (1-${MAX_STRING_PROP_LENGTH} chars)`,
      );
    }
    return { kind: 'enum', values: new Set(values) };
  }
  if (objectSpec?.type === 'boolean') return { kind: 'boolean' };
  if (objectSpec?.type === 'number') {
    const { buckets } = objectSpec;
    const ok =
      Array.isArray(buckets) &&
      buckets.length > 0 &&
      buckets.every((b, i) => Number.isFinite(b) && (i === 0 || b > (buckets[i - 1] as number)));
    if (!ok) {
      throw new TypeError(`defineEvents: "${path}" needs ascending, finite buckets`);
    }
    return { kind: 'number', buckets: Object.freeze([...buckets]) };
  }
  throw new TypeError(`defineEvents: "${path}" has an unknown prop spec`);
}

/** Labels of every range, in order: `<10`, `10-60`, `60-300`, `300+`. */
function bucketLabels(buckets: readonly number[]): string[] {
  return [(buckets[0] as number) - 1, ...buckets].map((value) => bucketLabel(value, buckets));
}

/** Label of the range `value` falls into. */
export function bucketLabel(value: number, buckets: readonly number[]): string {
  const first = buckets[0] as number;
  if (value < first) return `<${first}`;
  for (let i = 1; i < buckets.length; i++) {
    const edge = buckets[i] as number;
    if (value < edge) return `${buckets[i - 1]}-${edge}`;
  }
  return `${buckets[buckets.length - 1]}+`;
}

/**
 * Checks an event's props against its definition and normalizes them.
 * Returns `null` when the event must be rejected.
 */
export function normalizeProps(
  compiled: Compiled,
  event: string,
  props: Record<string, unknown> | undefined,
): Record<string, StoredPropValue> | null {
  const spec = compiled.get(event);
  if (!spec) return null;
  const out: Record<string, StoredPropValue> = {};
  for (const [key, value] of Object.entries(props ?? {})) {
    const prop = spec.get(key);
    if (!prop) return null;
    switch (prop.kind) {
      case 'enum':
        if (typeof value !== 'string' || !prop.values.has(value)) return null;
        out[key] = value;
        break;
      case 'boolean':
        if (typeof value !== 'boolean') return null;
        out[key] = value;
        break;
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value)) return null;
        out[key] = bucketLabel(value, prop.buckets);
        break;
    }
  }
  return out;
}
