import { type DocumentSaveState, FirestoreDocumentError } from './types.js';

/** Firestore limit of writes per batch */
const BATCH_SIZE = 500;

interface BatchDocument<Db> {
  readonly reference?: { readonly firestore: Db };
  captureState(): DocumentSaveState;
  restoreState(state: DocumentSaveState): void;
}

/**
 * Splits an array into chunks of specified size
 * @example
 * chunk([1, 2, 3, 4, 5], 2) // => [[1, 2], [3, 4], [5]]
 */
function chunk<T>(array: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(array.length / size) }, (_, i) => array.slice(i * size, (i + 1) * size));
}

/**
 * Runs an operation for every document using write batches
 *
 * Documents are grouped per database and split into batches of 500.
 * Each batch is committed independently (the whole operation is not atomic);
 * documents in a batch that fails are restored to their previous state.
 * All batches are attempted, then the first error (if any) is thrown.
 *
 * @param documents - Documents to process
 * @param createBatch - Creates a write batch for a database
 * @param operation - Adds a write for the document to the batch
 */
export async function runInBatches<Db, Batch extends { commit(): Promise<unknown> }, Doc extends BatchDocument<Db>>(
  documents: Doc[],
  createBatch: (db: Db) => Batch,
  operation: (document: Doc, batch: Batch) => Promise<void>,
): Promise<void> {
  const groups = new Map<Db, Doc[]>();
  for (const document of documents) {
    if (!document.reference) {
      throw new FirestoreDocumentError('Document reference is not set');
    }
    const db = document.reference.firestore;
    const group = groups.get(db);
    if (group) {
      group.push(document);
    } else {
      groups.set(db, [document]);
    }
  }

  const commits: Promise<void>[] = [];
  for (const [db, group] of groups) {
    for (const docs of chunk(group, BATCH_SIZE)) {
      commits.push(
        (async () => {
          const states = docs.map((document) => document.captureState());
          try {
            const batch = createBatch(db);
            for (const document of docs) {
              await operation(document, batch);
            }
            await batch.commit();
          } catch (error) {
            docs.forEach((document, i) => document.restoreState(states[i]));
            throw error;
          }
        })(),
      );
    }
  }

  const failure = (await Promise.allSettled(commits)).find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failure) {
    throw failure.reason;
  }
}
