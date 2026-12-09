import type { BaseFirestoreDocument } from './document.js';

import { writeBatch } from 'firebase/firestore';

import { runInBatches } from '../shared/batch.js';

/**
 * Saves multiple documents in batches of 500 (Firestore batch limit)
 * Each batch is committed independently; documents in a failed batch are restored to their unsaved state.
 * @param documents - Documents to save
 */
export async function batchSave(documents: BaseFirestoreDocument[]): Promise<void> {
  const dirty = documents.filter((document) => document.isNew || document.isDirty);
  await runInBatches(dirty, writeBatch, (document, batch) => document.save(false, batch));
}

/**
 * Deletes multiple documents in batches of 500 (Firestore batch limit)
 * Each batch is committed independently; documents in a failed batch are restored to their previous state.
 * @param documents - Documents to delete
 */
export async function batchDelete(documents: BaseFirestoreDocument[]): Promise<void> {
  await runInBatches(documents, writeBatch, (document, batch) => document.delete(batch));
}
