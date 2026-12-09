import { initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';

import {
  FirestoreDocument,
  FirestoreCollection,
  setupFirestore,
  batchSave,
  batchDelete,
  DELETE_FIELD,
  FirestoreDocumentError,
  newId,
} from '../../admin';

// Initialize Firebase Admin with emulator
const app = initializeApp({
  projectId: 'demo-firestore-orm',
});

const db = getFirestore(app);

// Connect to Firestore Emulator
// Set environment variables or use settings
process.env.FIRESTORE_EMULATOR_HOST = 'localhost:8080';
db.settings({
  host: 'localhost:8080',
  ssl: false,
});

console.log('✓ Connected to Firestore Emulator at localhost:8080');

// Initialize Firestore ORM
setupFirestore(db);

// Define your key and data types
interface UserKey {
  uid: string;
}

interface UserData {
  name: string;
  email: string;
  age: number;
  createdAt: Date;
  updatedAt: Date;
}

// Create Document class with path template
class UserDocument extends FirestoreDocument<UserKey, UserData> {
  public static pathTemplate = 'test/{uid}';

  public static get defaultKey(): UserKey {
    return { uid: newId() };
  }

  public static get defaultData(): UserData {
    return {
      name: '',
      email: '',
      age: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }

  protected override beforeSave(): void {
    // Update timestamp on every save
    this.data.updatedAt = new Date();

    // Validation
    if (!this.data.name || this.data.name.trim() === '') {
      throw new Error('Name is required');
    }
    if (!this.data.email || !this.data.email.includes('@')) {
      throw new Error('Valid email is required');
    }
    if (this.data.age < 0) {
      throw new Error('Age must be non-negative');
    }
  }
}

// Create Collection class with inheritance pattern
class UserCollection extends FirestoreCollection<never, UserKey, UserData, UserDocument> {
  public static pathTemplate = 'test';
  public static documentClass = UserDocument;
}

// Test functions
async function testCRUD(): Promise<void> {
  console.log('\n=== Testing CRUD Operations ===');

  // Create with manual ID
  const user = new UserDocument({ uid: 'user123' });
  user.data.name = 'John Doe';
  user.data.email = 'john@example.com';
  user.data.age = 30;
  user.data.createdAt = new Date();

  console.log('Creating user with manual ID...');
  await user.save();
  console.log('✓ User created:', user.toObject());

  // Create with auto-generated ID
  const autoUser = new UserDocument();
  autoUser.data.name = 'Auto User';
  autoUser.data.email = 'auto@example.com';
  autoUser.data.age = 25;
  autoUser.data.createdAt = new Date();

  console.log('\nCreating user with auto-generated ID...');
  await autoUser.save();
  console.log('✓ Auto user created:', autoUser.toObject());
  const autoUserKey = autoUser.key as UserKey;
  console.log(`✓ Auto-generated uid: ${autoUserKey.uid}`);

  // Read
  console.log('\nReading user...');
  const userRead = new UserDocument({ uid: 'user123' });
  await userRead.get();
  console.log('✓ User loaded:', userRead.toObject());

  // Assert user exists and has correct data
  if (!userRead.exists) {
    throw new Error('User should exist after creation');
  }
  if (userRead.data.name !== 'John Doe') {
    throw new Error(`Expected name to be "John Doe", got "${userRead.data.name}"`);
  }
  if (userRead.data.age !== 30) {
    throw new Error(`Expected age to be 30, got ${userRead.data.age}`);
  }

  // Update
  console.log('\nUpdating user...');
  userRead.data.age = 31;
  userRead.data.name = 'Jane Doe';
  await userRead.save();
  console.log('✓ User updated (only changed fields)');

  // Verify update
  const userVerify = new UserDocument({ uid: 'user123' });
  await userVerify.get();
  console.log('✓ Verified:', userVerify.toObject());

  // Assert updates were saved
  if (userVerify.data.name !== 'Jane Doe') {
    throw new Error(`Expected name to be "Jane Doe", got "${userVerify.data.name}"`);
  }
  if (userVerify.data.age !== 31) {
    throw new Error(`Expected age to be 31, got ${userVerify.data.age}`);
  }

  // Delete
  console.log('\nDeleting user...');
  await userVerify.delete();
  console.log('✓ User deleted');

  // Verify deletion
  const userDeleted = new UserDocument({ uid: 'user123' });
  await userDeleted.get();
  console.log('✓ User exists:', userDeleted.exists);

  // Assert user doesn't exist
  if (userDeleted.exists) {
    throw new Error('User should not exist after deletion');
  }

  // Clean up auto-generated user
  await autoUser.delete();
  console.log('✓ Auto user deleted');

  console.log('✓ CRUD test completed');
}

async function testCollection(): Promise<void> {
  console.log('\n=== Testing Collection Operations ===');

  const users = new UserCollection();

  // Add multiple users
  console.log('Adding multiple users...');
  await users.add({
    name: 'Alice',
    email: 'alice@example.com',
    age: 25,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  await users.add({
    name: 'Bob',
    email: 'bob@example.com',
    age: 35,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  await users.add({
    name: 'Charlie',
    email: 'charlie@example.com',
    age: 28,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  console.log('✓ Added 3 users');

  // Query users
  console.log('\nQuerying users (age >= 25)...');
  const queryUsers = new UserCollection({
    where: [['age', '>=', 25]],
    orderBy: ['age', 'asc'],
  });

  await queryUsers.get();
  console.log(`✓ Found ${queryUsers.documents.size} users:`);
  for (const [id, user] of queryUsers.documents) {
    console.log(`  - ${user.data.name} (${user.data.age}) [${id}]`);
  }

  // Assert correct number of users
  if (queryUsers.documents.size !== 3) {
    throw new Error(`Expected 3 users, got ${queryUsers.documents.size}`);
  }

  console.log('✓ Collection test completed (data preserved for inspection)');
}

async function testChangeTracking(): Promise<void> {
  console.log('\n=== Testing Change Tracking ===');

  const user = new UserDocument({ uid: 'tracking-test' });
  user.data.name = 'Test User';
  user.data.email = 'test@example.com';
  user.data.age = 30;
  user.data.createdAt = new Date();

  await user.save();
  console.log('✓ User created');

  // Load and check dirty state
  const userLoad = new UserDocument({ uid: 'tracking-test' });
  await userLoad.get();
  console.log('Is dirty after load:', userLoad.isDirty); // false

  // Assert not dirty after load
  if (userLoad.isDirty) {
    throw new Error('User should not be dirty after load');
  }

  // Make changes
  userLoad.data.name = 'Updated Name';
  console.log('Is dirty after change:', userLoad.isDirty); // true

  // Assert dirty after change
  if (!userLoad.isDirty) {
    throw new Error('User should be dirty after change');
  }

  // Save and check
  await userLoad.save();
  console.log('Is dirty after save:', userLoad.isDirty); // false

  // Assert not dirty after save
  if (userLoad.isDirty) {
    throw new Error('User should not be dirty after save');
  }

  console.log('✓ Change tracking works correctly (data preserved for inspection)');
}

async function testRealtime(): Promise<void> {
  console.log('\n=== Testing Real-time Updates ===');

  const user = new UserDocument({ uid: 'realtime-test' });
  user.data.name = 'Realtime User';
  user.data.email = 'realtime@example.com';
  user.data.age = 30;
  user.data.createdAt = new Date();

  await user.save();
  console.log('✓ User created');

  // Watch for changes
  let updateCount = 0;
  const unsubscribe = user.watch((data?: UserData) => {
    updateCount++;
    console.log(`✓ Update ${updateCount} received:`, data?.name);
  });

  // Make some updates
  await new Promise((resolve) => setTimeout(resolve, 100));
  user.data.name = 'Updated 1';
  await user.save();

  await new Promise((resolve) => setTimeout(resolve, 100));
  user.data.name = 'Updated 2';
  await user.save();

  await new Promise((resolve) => setTimeout(resolve, 100));

  // Stop watching
  unsubscribe();
  console.log('✓ Stopped watching');

  // Assert we received the expected number of updates
  if (updateCount !== 3) {
    throw new Error(`Expected 3 updates, got ${updateCount}`);
  }

  console.log('✓ Realtime test completed (data preserved for inspection)');
}

async function testCollectionInheritance(): Promise<void> {
  console.log('\n=== Testing Collection Inheritance Pattern ===');

  // Test 1: Create collection without key (all documents)
  console.log('\nTest 1: Collection without key');
  const allUsers = new UserCollection();

  await allUsers.add({
    name: 'Inheritance Test 1',
    email: 'test1@example.com',
    age: 20,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  await allUsers.add({
    name: 'Inheritance Test 2',
    email: 'test2@example.com',
    age: 22,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  await allUsers.get();
  console.log(`✓ Created ${allUsers.documents.size} users via inherited collection`);

  // Test 2: Query with condition
  console.log('\nTest 2: Collection with query condition');
  const filteredUsers = new UserCollection({
    where: [['age', '>=', 21]],
  });

  await filteredUsers.get();
  console.log(`✓ Found ${filteredUsers.documents.size} users with age >= 21`);
  for (const [id, user] of filteredUsers.documents) {
    console.log(`  - ${user.data.name} (age: ${user.data.age}) [${id}]`);
  }

  // Assert at least one user matches
  if (filteredUsers.documents.size === 0) {
    throw new Error('Expected at least one user with age >= 21');
  }

  // Test 3: Direct usage without inheritance (using default documentClass)
  console.log('\nTest 3: Direct usage without inheritance');
  class DirectCollection extends FirestoreCollection<never, UserKey, UserData, UserDocument> {
    // Only pathTemplate is defined, documentClass uses default FirestoreDocument
    public static pathTemplate = 'test';
  }

  const directUsers = new DirectCollection();
  await directUsers.get();
  console.log(`✓ Direct usage with minimal inheritance works: Found ${directUsers.documents.size} users`);

  // Test 4: No inheritance at all - using string path (simplest)
  console.log('\nTest 4: No inheritance - using string path');
  const noInheritanceUsers = new FirestoreCollection<never, UserKey, UserData, UserDocument>('test');
  await noInheritanceUsers.get();
  console.log(`✓ String path works: Found ${noInheritanceUsers.documents.size} users`);

  // Test 5: No inheritance - using string[] for key (also supported)
  console.log('\nTest 5: No inheritance - using string[] key');
  const arrayKeyUsers = new FirestoreCollection<never, UserKey, UserData, UserDocument>(['test']);
  await arrayKeyUsers.get();
  console.log(`✓ String array key works: Found ${arrayKeyUsers.documents.size} users`);

  console.log('\n✓ Collection inheritance test completed');
}

// Test collection get within a transaction
async function testCollectionTransaction(): Promise<void> {
  console.log('\n=== Testing Collection get with Transaction ===');

  const expected = new UserCollection();
  await expected.get();

  const count = await db.runTransaction(async (transaction) => {
    const users = new UserCollection();
    const docs = await users.get(transaction);

    // Write within the same transaction (reads must come before writes)
    for (const user of docs) {
      user.data.age += 1;
      await user.save(false, transaction);
    }
    return docs.length;
  });

  if (count !== expected.documents.size) {
    throw new Error(`Expected ${expected.documents.size} documents in transaction, got ${count}`);
  }
  console.log(`✓ Read ${count} documents within transaction`);

  const verify = new UserCollection();
  await verify.get();
  for (const [id, user] of verify.documents) {
    const before = expected.documents.get(id);
    if (!before || user.data.age !== before.data.age + 1) {
      throw new Error(`Transactional update failed for ${id}`);
    }
  }
  console.log('✓ Transactional updates applied');

  // Backward compatibility: boolean first argument is treated as cache
  const cached = await verify.get(true);
  if (cached.length !== verify.documents.size) {
    throw new Error('get(true) should return cached documents');
  }
  console.log('✓ get(true) still works as cache flag');
}

interface RichData {
  count: number | FieldValue;
  nickname?: string | FieldValue;
  meta: { note: string; extra?: string };
  tags: string[];
  updatedAt: Date | FieldValue;
}

class RichDocument extends FirestoreDocument<{ id: string }, RichData> {
  public static pathTemplate = 'test_rich/{id}';

  public static get defaultData(): RichData {
    return {
      count: 0,
      meta: { note: 'init' },
      tags: [],
      updatedAt: new Date(),
    };
  }
}

async function testFieldValueAndDeleteField(): Promise<void> {
  console.log('\n=== Testing FieldValue, DELETE_FIELD & Nested Change Tracking ===');

  const doc = new RichDocument({ id: 'rich-1' });
  doc.data.meta = { note: 'hello', extra: undefined };
  doc.data.tags = ['a'];
  doc.data.nickname = 'nick';
  await doc.save();

  if (doc.isDirty) {
    throw new Error('Nested undefined property should not leave document dirty after save');
  }

  // In-place nested object, array, and Date mutations
  doc.data.meta.note = 'world';
  doc.data.tags.push('b');
  (doc.data.updatedAt as Date).setTime(1700000000000);
  if (!doc.isDirty) {
    throw new Error('In-place nested/array/Date mutations should mark document dirty');
  }
  await doc.save();

  const check1 = new RichDocument({ id: 'rich-1' });
  await check1.get();
  if (
    check1.data.meta.note !== 'world' ||
    check1.data.tags.length !== 2 ||
    (check1.data.updatedAt as Date).getTime() !== 1700000000000
  ) {
    throw new Error('In-place mutations did not persist properly');
  }

  // FieldValue transforms: increment and serverTimestamp
  check1.data.count = FieldValue.increment(5);
  check1.data.updatedAt = FieldValue.serverTimestamp();
  await check1.save();

  if ('count' in check1.data || 'updatedAt' in check1.data) {
    throw new Error('Transform fields should be removed from data after save');
  }

  let threwOnSet = false;
  try {
    await check1.set();
  } catch (err) {
    if (err instanceof FirestoreDocumentError) {
      threwOnSet = true;
    }
  }
  if (!threwOnSet) {
    throw new Error('set() without arguments should throw FirestoreDocumentError for stale transform fields');
  }

  await check1.get();
  if (check1.data.count !== 5 || !(check1.data.updatedAt instanceof Date)) {
    throw new Error(`Expected count=5 and Date updatedAt after reload, got ${String(check1.data.count)}`);
  }

  // set() succeeds after reload
  await check1.set();

  // DELETE_FIELD and undefined field removal
  check1.data.nickname = DELETE_FIELD;
  await check1.save();
  if ('nickname' in check1.data) {
    throw new Error('Field deleted with DELETE_FIELD should be dropped from data');
  }

  const check2 = new RichDocument({ id: 'rich-1' });
  await check2.get();
  if ('nickname' in check2.data) {
    throw new Error('Field deleted with DELETE_FIELD should not exist in Firestore');
  }

  check2.data.nickname = 'temp';
  await check2.save();
  check2.data.nickname = undefined;
  await check2.save();
  const check3 = new RichDocument({ id: 'rich-1' });
  await check3.get();
  if ('nickname' in check3.data) {
    throw new Error('Field deleted with undefined should not exist in Firestore');
  }

  await check3.delete();
  console.log('✓ FieldValue, DELETE_FIELD & nested change tracking passed');
}

async function testSnapshotAndRealtimeOrdering(): Promise<void> {
  console.log('\n=== Testing Snapshot Generator & Realtime Ordering ===');

  const doc = new UserDocument({ uid: 'snap-doc-1' });
  doc.data.name = 'Snap Initial';
  doc.data.email = 'snap@example.com';
  doc.data.age = 20;
  await doc.save();

  const seenNames: string[] = [];
  const consumer = (async (): Promise<void> => {
    for await (const current of doc.snapshot) {
      if (current.exists) {
        seenNames.push(current.data.name);
        if (current.data.name === 'Snap Updated') {
          break;
        }
      }
    }
  })();

  await new Promise((resolve) => setTimeout(resolve, 100));
  doc.data.name = 'Snap Updated';
  await doc.save();
  await consumer;

  if (seenNames[0] !== 'Snap Initial' || !seenNames.includes('Snap Updated')) {
    throw new Error(`Unexpected doc.snapshot sequence: ${seenNames.join(', ')}`);
  }
  console.log('✓ doc.snapshot generator works and cleans up on break');

  class OrderedUserDocument extends UserDocument {
    public static override pathTemplate = 'test_order/{uid}';
  }

  class OrderedUserCollection extends FirestoreCollection<never, UserKey, UserData, OrderedUserDocument> {
    public static pathTemplate = 'test_order';
    public static documentClass = OrderedUserDocument;
  }

  const seed = new OrderedUserCollection();
  const existing = await seed.get();
  if (existing.length > 0) {
    await batchDelete(existing);
  }

  await seed.set('u-mid', {
    name: 'Mid',
    email: 'mid@example.com',
    age: 30,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await seed.set('u-old', {
    name: 'Old',
    email: 'old@example.com',
    age: 50,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const ordered = new OrderedUserCollection({ orderBy: ['age', 'asc'] });
  const yieldedOrders: number[][] = [];
  let watchCount = 0;

  const unsubscribe = ordered.watch(() => {
    watchCount++;
  });

  const colConsumer = (async (): Promise<void> => {
    for await (const docs of ordered.snapshot) {
      yieldedOrders.push(docs.map((d) => d.data.age));
    }
  })();

  await new Promise((resolve) => setTimeout(resolve, 150));
  await seed.set('u-young', {
    name: 'Young',
    email: 'young@example.com',
    age: 10,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await new Promise((resolve) => setTimeout(resolve, 150));

  const midDoc = ordered.find('u-mid');
  if (!midDoc) {
    throw new Error('Expected u-mid to be in ordered collection');
  }
  midDoc.data.age = 60;
  await midDoc.save();
  await new Promise((resolve) => setTimeout(resolve, 150));

  unsubscribe();
  ordered.unwatch();
  await colConsumer;

  const finalAges = ordered.toArray().map((d) => d.data.age);
  if (finalAges.join(',') !== '10,50,60') {
    throw new Error(`Expected ordered ages 10,50,60, got ${finalAges.join(',')}`);
  }
  if (watchCount < 3 || yieldedOrders.length < 3 || yieldedOrders[yieldedOrders.length - 1].join(',') !== '10,50,60') {
    throw new Error(`Unexpected collection snapshot/watch updates: ${JSON.stringify(yieldedOrders)}`);
  }

  await batchDelete(ordered.toArray());
  await doc.delete();
  console.log('✓ Collection snapshot, watch sharing & orderBy sync passed');
}

async function testBatchAndStateRestore(): Promise<void> {
  console.log('\n=== Testing batchSave, collection.save, collection.delete & State Restore ===');

  const d1 = new RichDocument({ id: 'batch-1' });
  d1.data.count = 1;
  const d2 = new RichDocument({ id: 'batch-2' });
  d2.data.count = 2;
  await batchSave([d1, d2]);

  // Saving clean docs via batchSave should be a no-op
  await batchSave([d1, d2]);

  const verify1 = new RichDocument({ id: 'batch-1' });
  await verify1.get();
  if (verify1.data.count !== 1) {
    throw new Error(`Expected batch-1 count=1, got ${String(verify1.data.count)}`);
  }

  // Test captureState / restoreState with transform rollback
  verify1.data.count = FieldValue.increment(2);
  const state = verify1.captureState();
  const uncommittedBatch = db.batch();
  await verify1.save(false, uncommittedBatch);
  // Simulate failed commit without committing uncommittedBatch
  verify1.restoreState(state);

  if (!verify1.isDirty || !('count' in verify1.data)) {
    throw new Error('restoreState should restore dirty state and transform field');
  }
  await verify1.save();
  await verify1.get();
  if (verify1.data.count !== 3) {
    throw new Error(`Expected count=3 after restored save, got ${String(verify1.data.count)}`);
  }

  class RichCollection extends FirestoreCollection<never, { id: string }, RichData, RichDocument> {
    public static pathTemplate = 'test_rich';
    public static documentClass = RichDocument;
  }

  const col = new RichCollection();
  await col.get();
  const c1 = col.find('batch-1');
  if (!c1) {
    throw new Error('Expected batch-1 in RichCollection');
  }
  c1.data.meta.note = 'tx-saved';
  await col.save();

  const checkTx = new RichDocument({ id: 'batch-1' });
  await checkTx.get();
  if (checkTx.data.meta.note !== 'tx-saved') {
    throw new Error('collection.save() did not persist changes');
  }

  await col.delete('batch-1');
  if (c1.exists || col.find('batch-1') !== undefined) {
    throw new Error('collection.delete() should mark cached document exists=false and remove from map');
  }

  await batchDelete([d2]);
  console.log('✓ batchSave, collection.save, collection.delete & state restore passed');
}

// Cleanup function to clear all test data before tests
async function cleanupTestData(): Promise<void> {
  console.log('\n=== Cleaning up existing test data ===');
  const users = new UserCollection();
  await users.get();

  if (users.documents.size > 0) {
    const keysToDelete = Array.from(users.documents.values());
    await batchDelete(keysToDelete);
    console.log(`✓ Deleted ${keysToDelete.length} existing users`);
  } else {
    console.log('✓ No existing data to clean up');
  }
}

// Run all tests
async function runTests(): Promise<void> {
  try {
    await cleanupTestData();
    await testCRUD();
    await testCollection();
    await testChangeTracking();
    await testRealtime();
    await testCollectionInheritance();
    await testCollectionTransaction();
    await testFieldValueAndDeleteField();
    await testSnapshotAndRealtimeOrdering();
    await testBatchAndStateRestore();

    console.log('\n✅ All tests passed!');
    process.exit(0);
  } catch (error) {
    console.error('\n❌ Test failed:');
    console.error(error);
    if (error instanceof Error) {
      console.error('Stack:', error.stack);
    }
    process.exit(1);
  }
}

runTests();
