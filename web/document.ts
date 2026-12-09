import {
  type DocumentData,
  type Transaction,
  type WriteBatch,
  deleteDoc,
  doc,
  DocumentReference,
  DocumentSnapshot,
  FieldValue,
  getDoc,
  onSnapshot,
  setDoc,
  updateDoc,
  Timestamp,
  VectorValue,
} from 'firebase/firestore';

import { firestore, DELETE_FIELD } from './firestore.js';
import {
  type DocumentSaveState,
  type FirestoreData,
  type FirestoreKey,
  type FirestoreObject,
  type FirestoreValue,
  FirestoreDocumentError,
} from './types.js';
import { RealtimeListener } from '../shared/realtime.js';
import { deepClone, deepEqual, isPlainObject, parseKey, buildPath } from '../shared/utils.js';

/**
 * Checks whether a value is the DELETE_FIELD sentinel
 */
function isDeleteField(value: unknown): boolean {
  return value !== null && typeof value === 'object' && DELETE_FIELD.isEqual(value as FieldValue);
}

/**
 * Checks whether a value contains a FieldValue transform (serverTimestamp, increment, arrayUnion, ...)
 * whose result is only known after reading the document again
 */
function containsTransform(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(containsTransform);
  }
  if (isPlainObject(value)) {
    return Object.values(value).some(containsTransform);
  }
  return value instanceof FieldValue && !isDeleteField(value);
}

/**
 * A write sent to Firestore whose completion has not been recorded yet
 */
interface PendingWrite {
  /** Written values as stored (undefined for removed fields) */
  readonly sent: FirestoreData;
  /** Values in data when the write was sent, to tell whether they were changed meanwhile */
  readonly refs: FirestoreData;
  /** Written fields, or undefined when the whole document was overwritten */
  readonly fields?: string[];
  /** Snapshot counter when the write was sent */
  readonly seq: number;
}

/**
 * Abstract base class for Firestore documents
 * Used for type-safe batch operations
 */
export abstract class BaseFirestoreDocument {
  public abstract reference?: DocumentReference;
  public abstract readonly isNew: boolean;
  public abstract readonly isDirty: boolean;
  public abstract save(force?: boolean, transaction?: Transaction | WriteBatch): Promise<void>;
  public abstract delete(transaction?: Transaction | WriteBatch): Promise<void>;
  public abstract captureState(): DocumentSaveState;
  public abstract restoreState(state: DocumentSaveState): void;
}

/**
 * ActiveRecord-style Firestore document class with change tracking
 * @template Key - Document key type (object with key fields or string array)
 * @template Data - Document data type extending FirestoreData
 */
export class FirestoreDocument<Key = FirestoreKey, Data = FirestoreData> extends BaseFirestoreDocument {
  public get static(): typeof FirestoreDocument {
    return this.constructor as typeof FirestoreDocument;
  }

  /**
   * Path template for building document paths (e.g., "users/{userId}/posts/{postId}")
   * Override in subclasses to define the document path structure
   */
  public static pathTemplate = '';

  /**
   * Database ID to use for this document class
   * Override in subclasses to use a specific database (default: '')
   */
  public static databaseId = '';

  /**
   * Default key for new documents
   * Override in subclasses to provide custom default key (e.g., using newId() or timeId())
   * Use getter to generate new IDs on each access
   */
  public static get defaultKey(): FirestoreKey | string[] | object | undefined {
    return undefined;
  }

  /**
   * Default data for new documents
   * Override in subclasses to provide custom default values
   * Use getter to generate fresh default values on each access (e.g., new Date())
   */
  public static get defaultData(): FirestoreData | object | undefined {
    return {};
  }

  public reference?: DocumentReference;

  private _key?: Key | string[];
  /** `_id` assigned to data while the document has no reference */
  private _localId?: string;
  /** Document data; `_id` is a non-enumerable accessor returning the document ID */
  private readonly _data: FirestoreData = Object.defineProperty({}, '_id', {
    get: () => this.reference?.id || this._localId,
    set: (value: string | undefined) => {
      this._localId = value;
    },
  });
  private _exists = false;
  private _isLoaded = false;

  /** Data as last loaded from or saved to Firestore; changes are detected against it */
  private _original: FirestoreData = {};
  /** Indicates if all fields should be saved (set operation) */
  private _updatedAll = false;
  /** Fields written with FieldValue transforms: their stored value is unknown until reloaded */
  private readonly _staleFields = new Set<string>();
  /** Write in flight (a listener snapshot may arrive before it completes) */
  private _pending?: PendingWrite;
  /** Number of snapshots applied, to tell whether server data arrived during a write */
  private _snapshotSeq = 0;
  /** Last queued read/write: reads and writes of this document run one at a time */
  private _queueTail?: Promise<void>;

  /** Real-time listener shared by watch() and snapshot */
  private readonly _realtime = new RealtimeListener<FirestoreDocument<Key, Data>, Data | undefined>(
    (next, error) => {
      if (!this.reference) {
        throw new FirestoreDocumentError('Document reference is not set');
      }
      return onSnapshot(
        this.reference,
        (snapshot) => {
          this.setDataFromSnapshot(snapshot);
          next(this._exists ? this.data : undefined);
        },
        error,
      );
    },
    () => this,
  );

  /**
   * Document key used to identify this document
   */
  public get key(): Key | undefined {
    return this._key as Key | undefined;
  }

  /**
   * Document ID from Firestore
   */
  public get id(): string {
    return this.reference?.id || '';
  }

  /**
   * Document data
   * Changes, including in-place changes to nested objects, arrays and Dates, are detected on save.
   * Assign undefined (or `delete`) to remove a field.
   */
  public get data(): Data {
    return this._data as Data;
  }

  /**
   * Whether this document exists in Firestore
   */
  public get exists(): boolean {
    return this._exists;
  }

  /**
   * Whether this document is new (not yet saved to Firestore)
   */
  public get isNew(): boolean {
    return !this._exists;
  }

  /**
   * Whether this document has unsaved changes
   */
  public get isDirty(): boolean {
    return this._updatedAll || this.changedFields().length > 0;
  }

  /**
   * Whether this document has been loaded from Firestore
   */
  public get isLoaded(): boolean {
    return this._isLoaded;
  }

  constructor(
    keyOrRef?: Key | string | DocumentReference,
    data: Partial<Data> | DocumentSnapshot | null = null,
    exists = false,
  ) {
    super();

    if (keyOrRef instanceof DocumentReference) {
      this.setReference(keyOrRef);
    } else if (keyOrRef !== undefined) {
      this.setKey(keyOrRef);
    } else if (this.static.defaultKey !== undefined) {
      this.setKey(this.static.defaultKey as Key);
    }

    this._exists = exists;
    if (data instanceof DocumentSnapshot) {
      this._isLoaded = true;
      this.setData(data, !exists);
    } else {
      this.setData({ ...(this.static.defaultData as Data), ...(data ?? {}) }, !exists);
    }
  }

  /**
   * Loads document data from Firestore
   * @param transaction - Optional transaction to use for the read
   * @param cache - If true and document already loaded, skip loading
   * @returns This document instance
   */
  public async get(transaction?: Transaction, cache = false): Promise<this> {
    if (cache && this.isLoaded) {
      return this;
    }

    if (!this.reference) {
      throw new FirestoreDocumentError('Document reference is not set');
    }

    const reference = this.reference;
    // Queued: a read overlapping a write could return data from before the write
    return this.enqueue(async () => {
      if (cache && this.isLoaded) {
        return this;
      }
      const snapshot = await (transaction ? transaction.get(reference) : getDoc(reference));
      this.setDataFromSnapshot(snapshot);
      return this;
    });
  }

  /**
   * Overwrites the entire document in Firestore
   * @param data - Optional data to set (uses current data if undefined)
   * @param transaction - Optional transaction or batch to use
   */
  public async set(data?: Data, transaction?: Transaction | WriteBatch): Promise<void> {
    return this.enqueue(() => this.writeSet(data, transaction));
  }

  private async writeSet(data?: Data, transaction?: Transaction | WriteBatch): Promise<void> {
    if (!this.reference) {
      throw new FirestoreDocumentError('Document reference is not set');
    }

    if (data !== undefined) {
      this.setData(data, true);
    }

    this.beforeSave();

    if (this._staleFields.size > 0) {
      const unknown = [...this._staleFields].filter((key) => this._data[key] === undefined);
      if (unknown.length > 0) {
        throw new FirestoreDocumentError(
          `Reload the document before set(): fields written with FieldValue transforms are unknown (${unknown.join(', ')})`,
        );
      }
    }

    const sent = this.toObject() as FirestoreData;
    delete sent._id;
    const saveData = this.serialize(this._data);
    const pending = this.beginWrite(sent);

    // Not `instanceof`: it fails when the caller uses another copy of the SDK.
    // Transaction and WriteBatch share the set()/update() signature used here.
    try {
      if (transaction) {
        (transaction as WriteBatch).set(this.reference, saveData);
      } else {
        await setDoc(this.reference, saveData);
      }
    } catch (error) {
      this.abortWrite(pending);
      throw error;
    }

    this.markSaved(pending);
    this.afterSave();
  }

  /**
   * Updates only changed fields in Firestore
   * @param transaction - Optional transaction or batch to use
   */
  public async update(transaction?: Transaction | WriteBatch): Promise<void> {
    return this.enqueue(() => this.writeUpdate(transaction));
  }

  private async writeUpdate(transaction?: Transaction | WriteBatch): Promise<void> {
    if (!this.reference) {
      throw new FirestoreDocumentError('Document reference is not set');
    }

    if (this.changedFields().length === 0) {
      return;
    }

    this.beforeSave();

    const fields = this.changedFields();
    if (fields.length === 0) {
      return;
    }
    const sent: FirestoreData = {};
    for (const key of fields) {
      sent[key] = deepClone(this.storedValue(this._data[key]));
    }
    const saveData = this.serialize(this._data, fields);
    const pending = this.beginWrite(sent, fields);

    try {
      if (transaction) {
        (transaction as WriteBatch).update(this.reference, saveData);
      } else {
        await updateDoc(this.reference, saveData);
      }
    } catch (error) {
      this.abortWrite(pending);
      throw error;
    }

    this.markSaved(pending);
    this.afterSave();
  }

  /**
   * Saves document to Firestore (auto-detects whether to set or update)
   *
   * Note: a document that has not been loaded with `get()` is treated as new and saved with
   * `set()`, which overwrites the whole document. Call `get()` first to update only changed fields.
   * Reads and writes of a document run one at a time: a save started while another is in progress
   * waits for it, so it only sends what is still unsaved.
   *
   * @param force - If true, always uses set() instead of update()
   * @param transaction - Optional transaction or batch to use
   */
  public async save(force = false, transaction?: Transaction | WriteBatch): Promise<void> {
    if (!this.reference) {
      throw new FirestoreDocumentError('Document reference is not set');
    }

    return this.enqueue(() =>
      this._exists && !force && !this._updatedAll
        ? this.writeUpdate(transaction)
        : this.writeSet(undefined, transaction),
    );
  }

  /**
   * Runs a read or write after the previous one of this document has finished
   * Runs immediately (synchronously up to its first await) when nothing is in progress,
   * so `doc.save(false, batch)` adds its write to the batch right away.
   */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this._queueTail ? this._queueTail.then(task) : task();
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this._queueTail = tail;
    void tail.then(() => {
      if (this._queueTail === tail) {
        this._queueTail = undefined;
      }
    });
    return result;
  }

  /**
   * Captures the change-tracking state
   *
   * Writes through a Transaction or WriteBatch mark the document as saved before the commit.
   * Capture the state beforehand and pass it to `restoreState()` if the commit fails or is retried.
   */
  public captureState(): DocumentSaveState {
    const transforms: FirestoreData = {};
    for (const key of Object.keys(this._data)) {
      if (containsTransform(this._data[key])) {
        transforms[key] = deepClone(this._data[key]);
      }
    }
    return {
      snapshotSeq: this._snapshotSeq,
      transforms,
      original: { ...this._original },
      staleFields: [...this._staleFields],
      updatedAll: this._updatedAll,
      exists: this._exists,
    };
  }

  /**
   * Restores change-tracking state captured by `captureState()`
   * Current data is kept (it is compared with the restored baseline again), except that
   * FieldValue transforms removed by the failed save are put back.
   * Does nothing if a listener delivered server data since the capture: that data is newer.
   * @param state - State returned by `captureState()`
   */
  public restoreState(state: DocumentSaveState): void {
    if (state.snapshotSeq !== this._snapshotSeq) {
      return;
    }
    for (const [key, value] of Object.entries(state.transforms)) {
      if (!(key in this._data)) {
        this._data[key] = deepClone(value) as FirestoreValue;
      }
    }
    const prevStale = new Set(state.staleFields);
    for (const key of this._staleFields) {
      if (!prevStale.has(key) && !(key in this._data) && key in state.original) {
        this._data[key] = deepClone(state.original[key]) as FirestoreValue;
      }
    }
    this._original = { ...(state.original as FirestoreData) };
    this._staleFields.clear();
    for (const key of state.staleFields) {
      this._staleFields.add(key);
    }
    this._updatedAll = state.updatedAll;
    this._exists = state.exists;
  }

  /**
   * Lists top-level fields that differ from the last loaded/saved data
   * @returns Names of changed fields
   */
  protected changedFields(): string[] {
    const keys = new Set([...Object.keys(this._data), ...Object.keys(this._original)]);
    return [...keys].filter(
      (key) => key !== '_id' && !deepEqual(this.storedValue(this._data[key]), this._original[key]),
    );
  }

  /**
   * Normalizes a local value to what Firestore stores (DELETE_FIELD means no value)
   */
  private storedValue(value: FirestoreValue): FirestoreValue {
    return isDeleteField(value) ? undefined : value;
  }

  /**
   * Records a write that is about to be sent
   * @param sent - Values to write as stored (undefined for removed fields)
   * @param fields - Fields to write, or undefined for a full overwrite
   */
  private beginWrite(sent: FirestoreData, fields?: string[]): PendingWrite {
    const refs: FirestoreData = {};
    for (const key of fields ?? Object.keys(this._data)) {
      refs[key] = this._data[key];
    }
    const pending: PendingWrite = { sent, refs, fields, seq: this._snapshotSeq };
    this._pending = pending;
    return pending;
  }

  /**
   * Forgets a write that failed
   */
  private abortWrite(pending: PendingWrite): void {
    if (this._pending === pending) {
      this._pending = undefined;
    }
  }

  /**
   * Whether a field still holds the value that was sent with a write
   * Compares identity too, so a new but equal FieldValue (e.g. a second increment(1)) counts as a change.
   */
  private isUnchangedSince(pending: PendingWrite, key: string): boolean {
    if (pending.fields !== undefined && !pending.fields.includes(key)) {
      return false;
    }
    return this._data[key] === pending.refs[key] && deepEqual(this.storedValue(this._data[key]), pending.sent[key]);
  }

  /**
   * Records a completed write: the written values become the new baseline and the document exists
   * @param pending - Write returned by beginWrite()
   */
  private markSaved(pending: PendingWrite): void {
    this.abortWrite(pending);
    // A listener snapshot applied during the write already set the baseline and exists from server data
    if (this._snapshotSeq !== pending.seq) {
      return;
    }

    const { sent, fields } = pending;

    if (fields === undefined) {
      this._original = {};
      this._staleFields.clear();
    }

    for (const key of fields ?? [...new Set([...Object.keys(sent), ...Object.keys(pending.refs)])]) {
      const value = sent[key];
      const unchanged = this.isUnchangedSince(pending, key);

      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete this._original[key];
      this._staleFields.delete(key);

      if (value === undefined) {
        // Removed field: drop the leftover key (undefined or DELETE_FIELD) unless it was changed meanwhile
        if (unchanged && key in this._data) {
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          delete this._data[key];
        }
      } else if (containsTransform(value)) {
        // The stored value is computed by the server: drop it unless it was changed meanwhile
        this._staleFields.add(key);
        if (unchanged) {
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          delete this._data[key];
        }
      } else {
        this._original[key] = value;
      }
    }

    this._updatedAll = false;
    this._exists = true;
  }

  /**
   * Recursively serializes a plain object for Firestore storage
   * Iterates through all properties and serializes each value
   * @param obj - Plain object to serialize
   * @returns Serialized object ready for Firestore
   */
  protected serializeObject(obj: FirestoreObject): FirestoreObject {
    const serialized: FirestoreObject = {};
    for (const key in obj) {
      const value = this.serializeValue(obj[key]);
      if (value !== undefined) {
        serialized[key] = value;
      }
    }
    return serialized;
  }

  /**
   * Recursively serializes a value for Firestore storage
   * Converts Date objects to Timestamp and recursively processes nested structures
   * Override this method in subclasses to add custom type conversions
   * @param value - The value to serialize
   * @returns The serialized value ready for Firestore
   */
  protected serializeValue(value: FirestoreValue): FirestoreValue {
    if (value === null || value === undefined) {
      return value;
    }

    if (typeof value === 'object') {
      if (value instanceof Array) {
        return value.map((v) => this.serializeValue(v));
      }
      if (value instanceof Date) {
        return Timestamp.fromDate(value);
      }
      if (value instanceof Timestamp || value instanceof VectorValue) {
        return value;
      }
      if (isPlainObject(value)) {
        return this.serializeObject(value as FirestoreObject);
      }
      return value;
    }

    return value;
  }

  /**
   * Recursively unserializes a plain object from Firestore
   * Iterates through all properties and unserializes each value
   * @param obj - Plain object to unserialize
   * @returns Unserialized object with JavaScript types
   */
  protected unserializeObject(obj: FirestoreObject): FirestoreObject {
    const unserialized: FirestoreObject = {};
    for (const key in obj) {
      unserialized[key] = this.unserializeValue(obj[key]);
    }
    return unserialized;
  }

  /**
   * Recursively unserializes a value from Firestore
   * Converts Timestamp objects to Date and recursively processes nested structures
   * Override this method in subclasses to add custom type conversions
   * @param value - The value to unserialize
   * @returns The unserialized value with JavaScript types
   */
  protected unserializeValue(value: FirestoreValue): FirestoreValue {
    if (value === null || value === undefined) {
      return value;
    }

    if (typeof value === 'object') {
      if (value instanceof Array) {
        return value.map((v) => this.unserializeValue(v));
      }
      if (value instanceof Timestamp) {
        return value.toDate();
      }
      if (value instanceof VectorValue) {
        return value;
      }
      if (isPlainObject(value)) {
        return this.unserializeObject(value as FirestoreObject);
      }
      return value;
    }

    return value;
  }

  /**
   * Serializes document data for Firestore storage
   * @param data - Document data to serialize
   * @param fields - Fields to serialize for update(); missing fields become DELETE_FIELD
   * @returns Serialized data ready for Firestore
   */
  protected serialize(data: FirestoreObject, fields?: string[]): FirestoreObject {
    if (fields !== undefined) {
      const serializedData: FirestoreObject = {};
      for (const key of fields) {
        const value = this.storedValue(data[key]);
        serializedData[key] = value === undefined ? DELETE_FIELD : this.serializeValue(value);
      }
      return serializedData;
    }

    // set() cannot contain DELETE_FIELD: removed fields are simply omitted
    const rest: FirestoreObject = {};
    for (const key of Object.keys(data)) {
      if (key !== '_id' && !isDeleteField(data[key])) {
        rest[key] = data[key];
      }
    }
    return this.serializeObject(rest);
  }

  /**
   * Unserializes document data from Firestore
   * @param data - Firestore data to unserialize
   * @returns Unserialized data with JavaScript types
   */
  protected unserialize(data: FirestoreObject): FirestoreObject {
    return this.unserializeObject(data);
  }

  /**
   * Called before saving document to Firestore
   * Override this method in subclasses to add validation or data transformation
   * @throws Error if validation fails - the save operation will be aborted
   */
  protected beforeSave(): void {
    // Override in subclasses
  }

  /**
   * Called after the document was saved to Firestore
   * Override this method in subclasses to add custom post-save logic
   */
  protected afterSave(): void {
    // Override in subclasses
  }

  /**
   * Sets a single field value
   * @param key - Field name
   * @param value - New value (undefined or DELETE_FIELD removes the field)
   */
  protected setValue(key: string, value: unknown): void {
    if (value === undefined || isDeleteField(value)) {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete this._data[key];
    } else {
      this._data[key] = value as FirestoreValue;
    }
  }

  /**
   * Replaces document data
   * @param data - New data or snapshot
   * @param updatedAll - Whether to mark all fields as updated (false: data is the stored state)
   * @returns true if data was changed, false if identical
   */
  protected setData(data: Data | DocumentSnapshot | undefined, updatedAll = true): boolean {
    let next: FirestoreObject;
    if (data instanceof DocumentSnapshot) {
      const snapshotData = data.data();
      if (snapshotData === undefined) {
        return false;
      }
      next = this.unserialize(snapshotData as FirestoreObject);
    } else {
      next = deepClone((data ?? {}) as FirestoreObject);
      if (!this.reference && typeof next._id === 'string') {
        this._localId = next._id;
      }
      delete next._id;
      for (const key of Object.keys(next)) {
        if (isDeleteField(next[key])) {
          // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
          delete next[key];
        }
      }
    }

    const changed = !deepEqual(next, this._data);
    if (changed) {
      for (const key of Object.keys(this._data)) {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete this._data[key];
      }
      Object.assign(this._data, next);
    }

    if (!updatedAll) {
      this._original = deepClone(next);
    }
    this._updatedAll = updatedAll;
    this._staleFields.clear();
    return changed;
  }

  /**
   * Deletes document from Firestore (works without loading it first)
   * @param transaction - Optional transaction or batch to use
   */
  public async delete(transaction?: Transaction | WriteBatch): Promise<void> {
    return this.enqueue(() => this.writeDelete(transaction));
  }

  private async writeDelete(transaction?: Transaction | WriteBatch): Promise<void> {
    if (!this.reference) {
      throw new FirestoreDocumentError('Document reference is not set');
    }

    const seq = this._snapshotSeq;
    if (transaction) {
      transaction.delete(this.reference);
    } else {
      await deleteDoc(this.reference);
    }

    if (this._snapshotSeq === seq) {
      this._exists = false;
      this._original = {};
      this._staleFields.clear();
      this._updatedAll = true;
    }
  }

  /**
   * Returns a deep copy of the document data including _id
   * @returns Deep cloned document data with _id from reference
   */
  public toObject(): Data {
    const cloned: FirestoreData = {};
    for (const key of Object.keys(this._data)) {
      if (this.storedValue(this._data[key]) !== undefined) {
        cloned[key] = deepClone(this._data[key]);
      }
    }
    if (this._data._id) {
      cloned._id = this._data._id;
    }
    return cloned as Data;
  }

  /**
   * Watches document for real-time updates
   * Calling watch() again replaces the previous callback.
   * @param callback - Called with the data on each change, or undefined when the document
   *                   does not exist (or was deleted) or the listener failed
   * @returns Function to cancel this watch
   */
  public watch(callback?: (data?: Data) => void): () => void {
    if (!this.reference) {
      throw new FirestoreDocumentError('Document reference is not set');
    }
    return this._realtime.watch(callback);
  }

  /**
   * Cancels all active snapshot listeners and ends running `snapshot` generators
   */
  public unwatch(): void {
    this._realtime.close();
  }

  /**
   * Gets an async generator for document snapshots
   * Returns the same generator instance while it is running.
   * Yields on each change, including when the document does not exist (check `exists`).
   * The generator ends on `break`, `unwatch()` or a listener error.
   * @yields Document instances on each change
   */
  public get snapshot(): AsyncGenerator<FirestoreDocument<Key, Data>> {
    return this._realtime.snapshot;
  }

  /**
   * Sets the document key from a Key object or path string
   * @param keyOrPath - Document key object or path string
   */
  protected setKey(keyOrPath: Key | string): void {
    if (typeof keyOrPath === 'string') {
      this._key = parseKey<Key>(keyOrPath, this.static.pathTemplate);
    } else {
      this._key = keyOrPath;
    }

    const path = buildPath(this._key, this.static.pathTemplate);
    if (path !== undefined) {
      this.reference = doc(firestore(this.static.databaseId), path);
    }
  }

  /**
   * Sets the document reference and extracts the key from its path
   * @param ref - Firestore document reference
   */
  protected setReference(ref: DocumentReference): void {
    this.reference = ref;
    this._key = parseKey<Key>(ref.path, this.static.pathTemplate);
  }

  /**
   * Updates document data and metadata from a Firestore snapshot
   * Replaces local data, including unsaved changes.
   * @param snapshot - Firestore document snapshot
   */
  public setDataFromSnapshot(snapshot: DocumentSnapshot<DocumentData>): void {
    const exists = snapshot.exists();
    if (!exists && !this._exists && this._pending && this._pending.fields === undefined) {
      // Taken before the set() in flight created the document: a later snapshot will include it
      return;
    }

    this._snapshotSeq++;
    this._exists = exists;
    this._isLoaded = true;

    if (this._exists) {
      this.setReference(snapshot.ref);
      this.setData(snapshot, false);
    } else {
      this.setData(this.static.defaultData as Data);
      this._original = {};
    }
  }
}
