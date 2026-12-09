import type { BaseFirestoreDocument } from './document.js';

import {
  type CollectionReference,
  type DocumentChange,
  type DocumentReference,
  type DocumentSnapshot,
  type Query,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
  type Transaction,
} from 'firebase-admin/firestore';

import { FirestoreDocument } from './document.js';
import { firestore } from './firestore.js';
import { buildQuery, type Condition } from './query.js';
import { type FirestoreData, type FirestoreKey, FirestoreDocumentError } from './types.js';
import { RealtimeListener } from '../shared/realtime.js';
import { hasPlaceholder, newId, parseKey, buildPath } from '../shared/utils.js';

/** Fields that identify a Condition passed as the first constructor argument */
const CONDITION_FIELDS = ['where', 'orderBy', 'limit', 'limitToLast', 'startAt', 'startAfter', 'endAt', 'endBefore'];

export class FirestoreCollection<
  CollectionKey = FirestoreKey,
  Key = FirestoreKey,
  Data = FirestoreData,
  Document extends FirestoreDocument<Key, Data> = FirestoreDocument<Key, Data>,
> {
  public get static(): typeof FirestoreCollection {
    return this.constructor as typeof FirestoreCollection;
  }

  /**
   * Path template for building collection paths (e.g., "users/{userId}/posts")
   * Override in subclasses to define the collection path structure
   */
  public static pathTemplate = '';

  /**
   * Database ID to use for this collection class
   * Override in subclasses to use a specific database (default: '')
   */
  public static databaseId = '';

  /**
   * Document class constructor for creating document instances
   * Override in subclasses to define the document type
   */
  public static documentClass: typeof BaseFirestoreDocument = FirestoreDocument;

  /**
   * Collection key used to identify this collection
   */
  public get key(): CollectionKey | undefined {
    return this._key as CollectionKey | undefined;
  }

  public set key(key: Readonly<CollectionKey | string[]> | undefined) {
    if (key !== undefined) {
      // Clone array to remove readonly
      const mutableKey: CollectionKey | string[] = Array.isArray(key) ? [...key] : (key as CollectionKey);
      this.setKey(mutableKey);
    } else {
      this._key = undefined;
      this.reference = undefined;
      this.initializeQuery();
    }
  }

  /**
   * Query condition for filtering documents
   */
  public get condition(): Readonly<Condition> | undefined {
    return this._condition;
  }

  public set condition(condition: Readonly<Condition> | undefined) {
    this._condition = condition;
    this.initializeQuery();
  }

  /**
   * Map of loaded documents keyed by document ID
   */
  public get documents(): Map<string, Document> {
    return this._documents;
  }

  /**
   * Converts the documents map to an array
   * @returns Array of all documents in this collection
   */
  public toArray(): Document[] {
    return Array.from(this.documents.values());
  }

  /**
   * Returns an iterator for the documents in this collection
   * Enables for...of iteration
   * @returns Iterator of documents
   */
  public [Symbol.iterator](): Iterator<Document> {
    return this.documents.values();
  }

  protected _ctor: {
    new (
      key?: Key | string | DocumentReference,
      data?: Data | QueryDocumentSnapshot<Data> | null,
      exists?: boolean,
    ): Document;
    readonly defaultData: FirestoreData;
    readonly defaultKey?: FirestoreKey | string[];
  };
  protected _key?: CollectionKey | string[];
  protected _condition: Condition | undefined;
  protected _documents: Map<string, Document> = new Map<string, Document>();

  protected _cachedDocuments?: Document[];
  protected _preparing = 0;
  /** Real-time listener shared by watch() and snapshot */
  protected readonly _realtime = new RealtimeListener<Document[], QuerySnapshot<Data>>(
    (next, error) => {
      let initial = true;
      return this.query?.onSnapshot((snapshot) => {
        if (initial) {
          initial = false;
          const activeIds = new Set(snapshot.docs.map((doc) => doc.id));
          for (const id of this._documents.keys()) {
            if (!activeIds.has(id)) {
              this._documents.delete(id);
            }
          }
        }
        this.applyDocChanges(snapshot.docChanges());
        this.syncDocumentOrder(snapshot.docs);
        next(snapshot);
      }, error);
    },
    () => this._cachedDocuments ?? this.toArray(),
    async () => {
      this._preparing++;
      try {
        return (await this.prepare()) ? undefined : [];
      } finally {
        this._preparing--;
      }
    },
  );

  public reference?: CollectionReference<Data>;
  protected query?: Query<Data>;

  public isLoaded = false;

  /**
   * Initializes query from reference and condition
   * Stops listeners and discards loaded documents, since they belong to the previous query
   */
  protected initializeQuery(): void {
    if (this._preparing > 0) {
      this._realtime.reset();
    } else {
      this.unwatch();
    }

    if (this.reference !== undefined) {
      if (this._condition !== undefined) {
        this.query = buildQuery(this.reference, this._condition) as Query<Data>;
      } else {
        this.query = this.reference;
      }
    } else {
      delete this.query;
    }

    this.resetDocuments();
  }

  /**
   * Discards loaded documents and cached results
   */
  protected resetDocuments(): void {
    this._documents.clear();
    this._cachedDocuments = undefined;
    this.isLoaded = false;
  }

  /**
   * Refreshes the cached document array after the documents map changed
   */
  protected refreshCache(): void {
    if (this._cachedDocuments !== undefined) {
      this._cachedDocuments = this.toArray();
    }
  }

  constructor(keyOrCondition?: CollectionKey | string[] | string | Condition, condition?: Condition) {
    this._ctor = this.static.documentClass as unknown as typeof this._ctor;

    // Type guard: Check if first argument is a Condition (has any Condition field)
    const isCondition = (obj: unknown): obj is Condition => {
      return (
        obj !== null && typeof obj === 'object' && !Array.isArray(obj) && CONDITION_FIELDS.some((field) => field in obj)
      );
    };

    // If first argument is a Condition, convert it to the standard pattern
    if (condition === undefined && keyOrCondition && isCondition(keyOrCondition)) {
      condition = keyOrCondition;
      keyOrCondition = undefined;
    }

    // Now handle as standard key + condition pattern
    const key = keyOrCondition as CollectionKey | string[] | string | undefined;

    if (typeof key === 'string') {
      // If key is a simple string path, use it directly as collection path
      this.reference = firestore(this.static.databaseId).collection(key) as CollectionReference<Data>;
    } else if (key === undefined && this.static.pathTemplate && !hasPlaceholder(this.static.pathTemplate)) {
      // If no key provided and pathTemplate has no placeholders, use pathTemplate directly
      this.reference = firestore(this.static.databaseId).collection(
        this.static.pathTemplate,
      ) as CollectionReference<Data>;
    } else {
      // Standard key-based initialization
      this.key = key as CollectionKey | string[] | undefined;
      this.condition = condition;
      return;
    }

    // Set condition and initialize query for reference-based initialization
    this._condition = condition;
    this.initializeQuery();
  }

  /**
   * Initializes collection with reference and query
   * @param reference - Collection reference
   * @param query - Optional query
   */
  public initialize(reference?: CollectionReference<Data>, query?: Query<Data>): void {
    this.reference = reference;
    if (query !== undefined) {
      this.query = query;
      if (this._preparing > 0) {
        this._realtime.reset();
      } else {
        this.unwatch();
      }
      this.resetDocuments();
    } else {
      this.initializeQuery();
    }
  }

  /**
   * Applies query snapshot documents to the collection
   * @param docs - Query document snapshots
   * @param replace - When true, removes documents missing from `docs` and preserves query order
   */
  protected applyDocs(docs: QueryDocumentSnapshot<Data>[], replace = false): void {
    const previous = replace ? new Map(this._documents) : this._documents;
    if (replace) {
      this._documents.clear();
    }
    for (const doc of docs) {
      const existing = previous.get(doc.id);
      if (existing) {
        (existing as FirestoreDocument<Key, Data>).setDataFromSnapshot(doc as unknown as DocumentSnapshot);
        if (replace) {
          this._documents.set(doc.id, existing);
        }
      } else {
        const created = new this._ctor(doc.ref as unknown as Key, doc, true);
        this._documents.set(doc.id, created);
      }
    }
    this.isLoaded = true;
    this._cachedDocuments = this.toArray();
  }

  /**
   * Applies document changes from snapshot listener
   * @param docChanges - Document changes
   */
  protected applyDocChanges(docChanges: DocumentChange<Data>[]): void {
    for (const docChange of docChanges) {
      const doc = docChange.doc;
      if (docChange.type === 'added' || docChange.type === 'modified') {
        const existing = this._documents.get(doc.id);
        if (existing) {
          (existing as FirestoreDocument<Key, Data>).setDataFromSnapshot(doc as unknown as DocumentSnapshot);
        } else {
          const created = new this._ctor(doc.ref as unknown as Key, doc, true);
          this._documents.set(doc.id, created);
        }
      } else if (docChange.type === 'removed') {
        this._documents.delete(doc.id);
      }
    }
    this.isLoaded = true;
    this._cachedDocuments = this.toArray();
  }

  /**
   * Reorders `_documents` to match the query result order when needed
   */
  protected syncDocumentOrder(docs: QueryDocumentSnapshot<Data>[]): void {
    let inOrder = this._documents.size === docs.length;
    if (inOrder) {
      let i = 0;
      for (const id of this._documents.keys()) {
        if (id !== docs[i++]?.id) {
          inOrder = false;
          break;
        }
      }
    }
    if (inOrder) {
      return;
    }

    const previous = new Map(this._documents);
    this._documents.clear();
    for (const doc of docs) {
      const existing = previous.get(doc.id);
      if (existing) {
        this._documents.set(doc.id, existing);
        previous.delete(doc.id);
      }
    }
    for (const [id, doc] of previous) {
      this._documents.set(id, doc);
    }
    this._cachedDocuments = this.toArray();
  }

  /**
   * Prepares collection for snapshot
   * Override in subclasses to add custom preparation logic
   * @param cache - Whether to use cached data
   * @returns true if ready, false otherwise
   */
  protected async prepare(_cache = false): Promise<boolean> {
    return true;
  }

  /**
   * Gets documents from Firestore
   * @param transaction - Optional transaction to use for the read
   *                      (a boolean is accepted as `cache` for backward compatibility)
   * @param cache - If true and already loaded, skip loading
   * @returns Array of documents
   */
  public async get(transaction?: Transaction | boolean, cache = false): Promise<Document[]> {
    if (typeof transaction === 'boolean') {
      cache = transaction;
      transaction = undefined;
    }

    if (cache && this.isLoaded && this._cachedDocuments) {
      return this._cachedDocuments;
    }

    if (!this.query) {
      return [];
    }

    const query = this.query;
    const snapshot = await (transaction ? transaction.get(query) : query.get());
    if (this.query !== query || !snapshot.docs) {
      return [];
    }

    this.applyDocs(snapshot.docs, true);

    return this._cachedDocuments || [];
  }

  /**
   * Saves all documents in the collection
   * Without a transaction, saves them in a new transaction and restores their state if it fails.
   * @param transaction - Optional transaction to use
   */
  public async save(transaction?: Transaction): Promise<void> {
    if (transaction) {
      for (const document of this._documents.values()) {
        await document.save(false, transaction);
      }
      return;
    }

    const documents = this.toArray().filter((document) => document.isNew || document.isDirty);
    if (documents.length === 0) {
      return;
    }
    const states = documents.map((document) => document.captureState());
    const restore = (): void => {
      documents.forEach((document, i) => document.restoreState(states[i]));
    };

    const db = this.reference?.firestore ?? firestore(this.static.databaseId);
    try {
      await db.runTransaction(async (transaction) => {
        restore(); // a retried attempt starts from the unsaved state
        for (const document of documents) {
          await document.save(false, transaction);
        }
      });
    } catch (error) {
      restore();
      throw error;
    }
  }

  /**
   * Returns the first document in the collection
   * @returns First document or undefined if empty
   */
  public first(): Document | undefined {
    for (const document of this.documents.values()) {
      return document;
    }
    return undefined;
  }

  /**
   * Finds a document by ID from the loaded documents (cache only)
   * @param id - Document ID
   * @returns Document or undefined if not found
   */
  public find(id: string): Document | undefined {
    return this.documents.get(id);
  }

  /**
   * Sets a document with a specific ID
   * @param id - Document ID
   * @param data - Document data
   * @param transaction - Optional transaction to use
   * @returns Created document or undefined if no reference
   */
  public async set(id: string, data: Data, transaction?: Transaction): Promise<Document | undefined> {
    if (this.reference === undefined) {
      return undefined;
    }

    const reference = this.reference.doc(id);
    const document = new this._ctor(reference as unknown as Key, data, false);
    await document.save(true, transaction);

    this._documents.set(reference.id, document);
    this.refreshCache();
    return document;
  }

  /**
   * Generates a new document ID
   * Override in subclasses to customize ID generation (e.g., use timeId)
   * @param _data - Document data (unused in default implementation)
   * @returns Generated document ID
   */
  protected generateNewId(_data: Data): string {
    return newId();
  }

  /**
   * Adds a new document with auto-generated ID
   * @param data - Document data (uses defaultData if not provided)
   * @param transaction - Optional transaction to use
   * @returns Created document or undefined if no reference
   */
  public async add(data?: Data, transaction?: Transaction): Promise<Document | undefined> {
    if (!this.reference) {
      return undefined;
    }
    if (!data) {
      data = this._ctor.defaultData as Data;
    }
    return this.set(this.generateNewId(data), data, transaction);
  }

  /**
   * Deletes a document by ID
   * @param id - Document ID
   * @param transaction - Optional transaction to use
   */
  public async delete(id: string, transaction?: Transaction): Promise<void> {
    if (!this.reference) {
      return;
    }

    const existing = this._documents.get(id);
    if (existing) {
      await existing.delete(transaction);
    } else {
      const reference = this.reference.doc(id);
      if (transaction) {
        transaction.delete(reference);
      } else {
        await reference.delete();
      }
    }
    this._documents.delete(id);
    this.refreshCache();
  }

  /**
   * Gets all documents as an array, loading if necessary
   * @param force - If true, reload even if already loaded
   * @param transaction - Optional transaction to use for the read
   * @returns Array of all documents
   */
  public async docs(force = false, transaction?: Transaction): Promise<Document[]> {
    if (this.isLoaded && !force) {
      return this.toArray();
    }

    await this.get(transaction);
    return this.toArray();
  }

  /**
   * Gets an async generator for real-time document updates
   * Returns the same generator instance while it is running.
   * The generator ends on `break`, `unwatch()`, a change of key/condition or a listener error.
   * @yields Array of documents on each change
   */
  public get snapshot(): AsyncGenerator<Document[]> {
    return this._realtime.snapshot;
  }

  /**
   * Watches collection for real-time updates (can be used together with `snapshot`)
   * @param callback - Called on each snapshot update, or with undefined when the listener failed
   * @returns Function to cancel this watch
   * @throws {FirestoreDocumentError} If watch is already active
   */
  public watch(callback: (snapshot?: QuerySnapshot<Data>) => void): () => void {
    if (this._realtime.isWatching) {
      throw new FirestoreDocumentError('watch is already called');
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
   * Sets the collection key from a Key object, string array, or path string
   * @param keyOrPath - Collection key object, string array, or path string
   */
  protected setKey(keyOrPath: CollectionKey | string[] | string): void {
    if (typeof keyOrPath === 'string') {
      this._key = parseKey<CollectionKey>(keyOrPath, this.static.pathTemplate);
    } else {
      this._key = keyOrPath as CollectionKey | string[];
    }

    const path = buildPath(this._key, this.static.pathTemplate);
    this.reference =
      path !== undefined
        ? (firestore(this.static.databaseId).collection(path) as CollectionReference<Data>)
        : undefined;
    this.initializeQuery();
  }

  /**
   * Sets the collection reference and extracts the key from its path
   * @param ref - Firestore collection reference
   */
  protected setReference(ref: CollectionReference<Data>): void {
    this.reference = ref;
    this._key = parseKey<CollectionKey>(ref.path, this.static.pathTemplate);
    this.initializeQuery();
  }
}
