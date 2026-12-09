import { type FirestoreKey, FirestoreDocumentError } from './types.js';

/**
 * Performs deep equality comparison for objects, arrays, and primitives
 * @param a - First value to compare
 * @param b - Second value to compare
 * @returns true if values are deeply equal, false otherwise
 * @example
 * deepEqual({ a: 1 }, { a: 1 }) // true
 * deepEqual([1, 2], [1, 2]) // true
 * deepEqual(new Date('2023-01-01'), new Date('2023-01-01')) // true
 * deepEqual(new Date(0), {}) // false (different prototypes)
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a == null || b == null) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;

  if (a instanceof Date) {
    return Object.is(a.getTime(), (b as Date).getTime());
  }

  if (a instanceof Uint8Array) {
    const bytesB = b as Uint8Array;
    if (a.byteLength !== bytesB.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) {
      if (a[i] !== bytesB[i]) return false;
    }
    return true;
  }

  if (Array.isArray(a)) {
    const arrayB = b as unknown[];
    if (a.length !== arrayB.length) return false;
    return a.every((val, i) => deepEqual(val, arrayB[i]));
  }

  // Firestore values (Timestamp, DocumentReference, GeoPoint, FieldValue, ...) define isEqual()
  if (!isPlainObject(a)) {
    const isEqual = (a as { isEqual?: unknown }).isEqual;
    if (typeof isEqual === 'function') {
      return Boolean(isEqual.call(a, b));
    }
  }

  const keysA = Object.keys(a);
  const keysB = Object.keys(b);

  if (keysA.length !== keysB.length) return false;

  return keysA.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(b, key) &&
      deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
  );
}

/**
 * Checks whether a value is a plain object (created by `{}` or `Object.create(null)`)
 * @param value - Value to check
 * @returns true if value is a plain object
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Deep clones plain objects, arrays and Dates
 *
 * Unlike `structuredClone`, class instances (Timestamp, DocumentReference, GeoPoint,
 * FieldValue sentinels, etc.) are kept by reference so their prototype and identity survive.
 * Those Firestore values are immutable, so sharing them is safe.
 *
 * @param value - Value to clone
 * @returns Cloned value
 */
export function deepClone<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((v: unknown) => deepClone(v)) as T;
  }
  if (value instanceof Date) {
    return new Date(value.getTime()) as T;
  }
  if (value instanceof Uint8Array) {
    return (typeof Buffer !== 'undefined' && Buffer.isBuffer(value) ? Buffer.from(value) : new Uint8Array(value)) as T;
  }
  if (isPlainObject(value)) {
    const cloned: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      cloned[key] = deepClone(value[key]);
    }
    return cloned as T;
  }
  return value;
}

/**
 * Parses a Firestore path into a structured key
 *
 * If pathTemplate is provided, extracts key components based on template placeholders.
 * Otherwise, returns path segments as a string array.
 *
 * @param path - Firestore path to parse
 * @param pathTemplate - Optional path template with placeholders (e.g., "users/{userId}/posts/{postId}")
 * @returns Parsed key object matching template placeholders, or string array of path segments
 * @throws {FirestoreDocumentError} If path doesn't match the pathTemplate structure
 * @example
 * // With template
 * parseKey('users/123/posts/456', 'users/{userId}/posts/{postId}')
 * // => { userId: '123', postId: '456' }
 *
 * // Without template
 * parseKey('users/123/posts/456')
 * // => ['users', '123', 'posts', '456']
 */
export function parseKey<Key = FirestoreKey>(path: string, pathTemplate?: string): Key | string[] {
  const pathParts = path.split('/').filter((p) => p);

  if (!pathTemplate) {
    return pathParts;
  }

  const templateParts = pathTemplate.split('/').filter((p) => p);

  if (templateParts.length !== pathParts.length) {
    throw new FirestoreDocumentError(`Path "${path}" does not match template "${pathTemplate}": length mismatch`);
  }

  const key: Record<string, string> = {};

  for (let i = 0; i < templateParts.length; i++) {
    const template = templateParts[i];
    if (template.startsWith('{') && template.endsWith('}')) {
      const keyName = template.slice(1, -1);
      key[keyName] = pathParts[i];
    } else if (template !== pathParts[i]) {
      throw new FirestoreDocumentError(
        `Path "${path}" does not match template "${pathTemplate}": segment mismatch at position ${i}`,
      );
    }
  }

  return key as Key;
}

/** Matches `{keyName}` placeholders in path templates */
const PLACEHOLDER = /\{([^{}/]+)\}/g;

/**
 * Checks whether a path template contains `{keyName}` placeholders
 * @param pathTemplate - Path template
 */
export function hasPlaceholder(pathTemplate: string): boolean {
  return pathTemplate.search(PLACEHOLDER) >= 0;
}

/**
 * Builds a Firestore path from a key object or array
 *
 * @param key - Key object with named properties, or string array of path segments
 * @param pathTemplate - Optional path template with placeholders (e.g., "users/{userId}/posts/{postId}")
 * @returns Generated path string, or undefined if key is object but no template provided
 * @throws {FirestoreDocumentError} If a key value is missing, empty, `.`/`..`, or contains `/`
 * @example
 * // With object key and template
 * buildPath({ userId: '123', postId: '456' }, 'users/{userId}/posts/{postId}')
 * // => 'users/123/posts/456'
 *
 * // With number values (auto-converted to strings)
 * buildPath({ userId: 123, postId: 456 }, 'users/{userId}/posts/{postId}')
 * // => 'users/123/posts/456'
 *
 * // With bigint values (auto-converted to strings)
 * buildPath({ id: 1234567890123456789n }, 'tweets/{id}')
 * // => 'tweets/1234567890123456789'
 *
 * // With array key
 * buildPath(['users', '123', 'posts', '456'])
 * // => 'users/123/posts/456'
 */
export function buildPath<Key = FirestoreKey>(key: Key | string[], pathTemplate?: string): string | undefined {
  if (Array.isArray(key)) {
    return key.join('/');
  }

  if (!pathTemplate || pathTemplate === '') {
    return undefined;
  }

  return pathTemplate.replace(PLACEHOLDER, (_, keyName: string) => {
    const value = Object.prototype.hasOwnProperty.call(key, keyName)
      ? (key as Record<string, string | number | bigint | null | undefined>)[keyName]
      : undefined;
    if (value === undefined || value === null) {
      throw new FirestoreDocumentError(`Key "${keyName}" is required by path template "${pathTemplate}"`);
    }
    const segment = String(value);
    // Reject values that would change the path structure (e.g. 'a/b' or '..') or are invalid IDs
    if (segment === '' || segment === '.' || segment === '..' || segment.includes('/')) {
      throw new FirestoreDocumentError(`Invalid value for key "${keyName}": "${segment}"`);
    }
    return segment;
  });
}

const ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/** Largest multiple of ID_CHARS.length below 256, used to avoid modulo bias */
const ID_BYTE_LIMIT = 256 - (256 % ID_CHARS.length);

/**
 * Generates a random alphanumeric ID using a cryptographically secure random source
 *
 * @param n - Length of the generated ID (default: 20)
 * @returns Random alphanumeric string containing A-Z, a-z, and 0-9
 * @example
 * newId() // => 'aBcDeFgHiJkLmNoPqRsT' (20 chars)
 * newId(10) // => 'aBcDeFgHiJ' (10 chars)
 */
export function newId(n = 20): string {
  let id = '';
  const bytes = new Uint8Array(Math.min(Math.max(n, 16), 65536));
  while (id.length < n) {
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte < ID_BYTE_LIMIT) {
        id += ID_CHARS[byte % ID_CHARS.length];
        if (id.length === n) break;
      }
    }
  }
  return id;
}

/**
 * Generates a time-based ID with timestamp prefix and random suffix
 *
 * The first 13 characters are the timestamp in milliseconds (decimal),
 * making IDs naturally sortable by creation time and verifiable in Firestore Rules.
 * Remaining characters are random alphanumeric.
 *
 * Firestore Rules can validate the timestamp part to reject spoofed IDs. Note that
 * `timestamp <= request.time.toMillis()` only rejects future timestamps; to also reject
 * old (backdated) timestamps, add a lower bound such as
 * `timestamp > request.time.toMillis() - 60000`.
 *
 * @param n - Total length of the generated ID (default: 26)
 * @returns Time-based string (13 chars timestamp + random suffix)
 * @example
 * timeId() // => '1730764800123aBcDeFgHiJkLm' (26 chars: 13 timestamp + 13 random)
 * timeId(20) // => '1730764800123aBcDeFg' (20 chars: 13 timestamp + 7 random)
 *
 * // Firestore Rules validation example:
 * // match /posts/{postId} {
 * //   allow create: if postId.size() == 26 &&
 * //                    int(postId.substring(0, 13)) <= request.time.toMillis() &&
 * //                    int(postId.substring(0, 13)) > request.time.toMillis() - 60000;
 * // }
 */
export function timeId(n = 26): string {
  const now = new Date();
  const timestamp = now.getTime().toString().padStart(13, '0');
  if (n <= 13) {
    return timestamp.substring(0, n);
  }
  return timestamp + newId(n - 13);
}
