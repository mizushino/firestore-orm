import { getApp } from 'firebase/app';
import { type Firestore, deleteField, getFirestore } from 'firebase/firestore';

/**
 * Map of Firestore instances by database ID
 */
const _firestores = new Map<string, Firestore>();

/**
 * Sets a Firestore instance for a specific database ID
 *
 * This function should be called to register Firestore instances for each database you want to use.
 *
 * @param db - Firestore instance to use
 * @param databaseId - Database ID (default: '')
 *
 * @example
 * ```typescript
 * import { getFirestore } from 'firebase/firestore';
 * import { setupFirestore } from '@mzsn/firestore/web';
 *
 * const db = getFirestore(app);
 * setupFirestore(db); // Register default database
 *
 * const dbSub = getFirestore(app, 'sub');
 * setupFirestore(dbSub, 'sub'); // Register secondary database
 * ```
 */
export function setupFirestore(db: Firestore, databaseId = ''): void {
  _firestores.set(databaseId, db);
}

/**
 * Gets or initializes the Firestore instance for a specific database ID
 *
 * If no instance was registered with setupFirestore(), the database with the given ID
 * of the default app is used.
 *
 * @param databaseId - Database ID (default: '')
 * @returns Firestore instance
 */
export function firestore(databaseId = ''): Firestore {
  let db = _firestores.get(databaseId);
  if (!db) {
    // Auto-initialize from the default app (named database if databaseId is given)
    db = databaseId ? getFirestore(getApp(), databaseId) : getFirestore();
    _firestores.set(databaseId, db);
  }
  return db;
}

/**
 * Shared DELETE_FIELD sentinel value for marking fields to be deleted
 */
export const DELETE_FIELD = deleteField();
