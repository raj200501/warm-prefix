/**
 * Provider profiles: validation and access to the JSON files shipped in profiles/.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PROFILE_SCHEMA, type ModelPrices, type Profile } from './types.js';

export class ProfileError extends Error {
  override readonly name = 'ProfileError';
}

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function price(x: unknown, where: string): number {
  if (typeof x !== 'number' || !Number.isSafeInteger(x) || x < 0) {
    throw new ProfileError(`${where} must be a non-negative integer (micro-dollars per MTok)`);
  }
  return x;
}

/** Checks an untrusted value and returns it typed as a Profile. Throws ProfileError. */
export function validateProfile(raw: unknown): Profile {
  if (!isObject(raw)) throw new ProfileError('profile must be a JSON object');
  if (raw['schema'] !== PROFILE_SCHEMA) {
    throw new ProfileError(`profile schema must be "${PROFILE_SCHEMA}"`);
  }
  for (const key of ['id', 'description', 'asOf'] as const) {
    if (typeof raw[key] !== 'string' || raw[key] === '') {
      throw new ProfileError(`profile.${key} must be a non-empty string`);
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw['asOf'] as string)) {
    throw new ProfileError('profile.asOf must be an ISO date (YYYY-MM-DD)');
  }
  if (typeof raw['synthetic'] !== 'boolean') {
    throw new ProfileError('profile.synthetic must be a boolean');
  }
  const sources = raw['sources'];
  if (
    sources !== undefined &&
    (!Array.isArray(sources) || sources.some((u) => typeof u !== 'string' || u === ''))
  ) {
    throw new ProfileError('profile.sources must be an array of non-empty strings');
  }
  // Recorded prices are only as good as the page they were read from.
  if (!raw['synthetic'] && (!Array.isArray(sources) || sources.length === 0)) {
    throw new ProfileError('a profile with "synthetic": false must list its sources');
  }
  const cache = raw['cache'];
  if (!isObject(cache)) throw new ProfileError('profile.cache must be an object');
  if (cache['mode'] !== 'explicit' && cache['mode'] !== 'automatic') {
    throw new ProfileError('cache.mode must be "explicit" or "automatic"');
  }
  if (cache['ttlAnchor'] !== 'start' && cache['ttlAnchor'] !== 'end') {
    throw new ProfileError('cache.ttlAnchor must be "start" or "end"');
  }
  if (typeof cache['refreshOnRead'] !== 'boolean') {
    throw new ProfileError('cache.refreshOnRead must be a boolean');
  }
  for (const key of [
    'minCacheableTokens',
    'maxBreakpoints',
    'lookbackBlocks',
    'readGranularityTokens',
  ]) {
    const v = cache[key];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
      throw new ProfileError(`cache.${key} must be a non-negative integer`);
    }
  }
  if ((cache['readGranularityTokens'] as number) < 1) {
    throw new ProfileError('cache.readGranularityTokens must be at least 1');
  }
  if (cache['mode'] === 'explicit') {
    if ((cache['maxBreakpoints'] as number) < 1) {
      throw new ProfileError('cache.maxBreakpoints must be at least 1 in explicit mode');
    }
    if ((cache['lookbackBlocks'] as number) < 1) {
      throw new ProfileError('cache.lookbackBlocks must be at least 1 in explicit mode');
    }
  }
  const lifetimes = cache['lifetimes'];
  if (!Array.isArray(lifetimes) || lifetimes.length === 0) {
    throw new ProfileError('cache.lifetimes must be a non-empty array');
  }
  const ids = new Set<string>();
  for (const l of lifetimes) {
    if (!isObject(l) || typeof l['id'] !== 'string' || l['id'] === '') {
      throw new ProfileError('every lifetime needs a non-empty id');
    }
    const ttl = l['ttlMs'];
    if (typeof ttl !== 'number' || !Number.isSafeInteger(ttl) || ttl <= 0) {
      throw new ProfileError(`lifetime "${l['id']}": ttlMs must be a positive integer`);
    }
    if (ids.has(l['id'])) throw new ProfileError(`duplicate lifetime id "${l['id']}"`);
    ids.add(l['id']);
  }
  if (typeof cache['defaultLifetime'] !== 'string' || !ids.has(cache['defaultLifetime'])) {
    throw new ProfileError('cache.defaultLifetime must name one of cache.lifetimes');
  }
  const models = raw['models'];
  if (!Array.isArray(models) || models.length === 0) {
    throw new ProfileError('profile.models must be a non-empty array');
  }
  const modelIds = new Set<string>();
  for (const m of models) {
    if (!isObject(m) || typeof m['id'] !== 'string' || m['id'] === '') {
      throw new ProfileError('every model needs a non-empty id');
    }
    const where = `model "${m['id']}"`;
    if (modelIds.has(m['id'])) throw new ProfileError(`duplicate model id "${m['id']}"`);
    modelIds.add(m['id']);
    if (typeof m['tier'] !== 'number' || !Number.isSafeInteger(m['tier'])) {
      throw new ProfileError(`${where}: tier must be an integer`);
    }
    const input = price(m['input'], `${where}: input`);
    const read = price(m['cacheRead'], `${where}: cacheRead`);
    price(m['output'], `${where}: output`);
    if (read > input) throw new ProfileError(`${where}: cacheRead must not exceed input`);
    const writes = m['cacheWrite'];
    if (!isObject(writes)) throw new ProfileError(`${where}: cacheWrite must be an object`);
    for (const id of ids) {
      const w = price(writes[id], `${where}: cacheWrite["${id}"]`);
      // The scheduler relies on a warmer cache never costing more.
      if (w < read) throw new ProfileError(`${where}: cacheWrite["${id}"] must be >= cacheRead`);
    }
    const min = m['minCacheableTokens'];
    if (min !== undefined && (typeof min !== 'number' || !Number.isSafeInteger(min) || min < 0)) {
      throw new ProfileError(`${where}: minCacheableTokens must be a non-negative integer`);
    }
  }
  return raw as unknown as Profile;
}

export function parseProfile(json: string): Profile {
  let raw: unknown;
  try {
    // A leading byte order mark is not JSON; hand-edited files sometimes carry one.
    raw = JSON.parse(json.charCodeAt(0) === 0xfeff ? json.slice(1) : json);
  } catch (err) {
    throw new ProfileError(`profile is not valid JSON: ${(err as Error).message}`);
  }
  return validateProfile(raw);
}

const PROFILE_DIR = new URL('../profiles/', import.meta.url);

/** Ids of the profiles shipped with the package. */
export function listProfiles(): string[] {
  return readdirSync(fileURLToPath(PROFILE_DIR))
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -'.json'.length))
    .sort();
}

/** Loads a shipped profile by id, or any profile by file path. */
export function loadProfile(idOrPath: string): Profile {
  const shipped = listProfiles();
  const path = shipped.includes(idOrPath)
    ? fileURLToPath(new URL(`${idOrPath}.json`, PROFILE_DIR))
    : idOrPath;
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    throw new ProfileError(
      `no profile "${idOrPath}"; shipped profiles are: ${shipped.join(', ')} (or pass a path to a JSON file)`,
    );
  }
  try {
    return parseProfile(text);
  } catch (err) {
    // What is wrong with a profile file is reported with the name it was asked for by.
    if (err instanceof ProfileError) throw new ProfileError(`${idOrPath}: ${err.message}`);
    throw err;
  }
}

export function findModel(profile: Profile, id: string): ModelPrices {
  const m = profile.models.find((x) => x.id === id);
  if (!m) {
    throw new ProfileError(
      `model "${id}" is not in profile "${profile.id}" (it has: ${profile.models.map((x) => x.id).join(', ')})`,
    );
  }
  return m;
}

export function lifetimeTtl(profile: Profile, id: string): number {
  const l = profile.cache.lifetimes.find((x) => x.id === id);
  if (!l) {
    throw new ProfileError(
      `lifetime "${id}" is not in profile "${profile.id}" (it has: ${profile.cache.lifetimes.map((x) => x.id).join(', ')})`,
    );
  }
  return l.ttlMs;
}
