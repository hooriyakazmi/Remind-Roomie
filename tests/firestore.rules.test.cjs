const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const {
  doc, collection, getDoc, getDocs, setDoc, updateDoc, deleteDoc,
  query, where, writeBatch, serverTimestamp, Timestamp, setLogLevel, deleteField, onSnapshot,
  documentId, orderBy, startAfter
} = require('firebase/firestore');

// Refuse to run against production. The CLI supplies this only inside emulators:exec.
if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Run npm run test:rules to start the local emulator.');
const projectId = 'demo-remind-roomie';
let env;
const email = uid => `${uid}@example.com`;
const client = uid => uid ? env.authenticatedContext(uid, { email: email(uid) }).firestore() : env.unauthenticatedContext().firestore();
const profile = (uid, householdId = null) => ({ email: email(uid), displayName: uid, householdId });
const household = uid => ({ name: 'Our home', createdBy: uid, createdAt: serverTimestamp() });
const invite = (uid = 'bob', overrides = {}) => ({ householdId: 'home', email: email(uid), status: 'pending', createdBy: 'alice', createdAt: serverTimestamp(), ...overrides });
const invitationRef = (db, code = 'CODE', home = 'home') => doc(db, 'households', home, 'invitations', code);
const taskRef = (db, home = 'home', id = 'task') => doc(db, 'households', home, 'tasks', id);
const eventRef = (db, home = 'home', id = 'event') => doc(db, 'households', home, 'events', id);
const event = () => ({ title: 'Dinner', date: '2026-11-12', time: '18:00', endTime: '19:00', location: '', description: '', addedBy: 'alice', attendees: ['alice', 'bob'], scope: 'shared', createdBy: 'alice', createdAt: serverTimestamp() });
const task = () => ({ title: 'Trash', assignedTo: 'bob', memberIds: ['bob'], assignedBy: 'alice', dueDate: '2026-11-12', date: '2026-11-12', time: '10:00', completed: false, status: 'requested', createdAt: serverTimestamp() });

async function seed(entries) {
  await env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    const batch = writeBatch(db);
    for (const [key, data] of Object.entries(entries)) batch.set(doc(db, key), data);
    await batch.commit();
  });
}
async function createInvite(code = 'CODE') {
  await setDoc(invitationRef(client('alice'), code), invite());
}
function join(db, { code = 'CODE', home = 'home', uid = 'bob', invitationChanges = {}, profileChanges = {} } = {}) {
  const batch = writeBatch(db);
  batch.update(invitationRef(db, code, home), { status: 'accepted', acceptedBy: uid, acceptedAt: serverTimestamp(), ...invitationChanges });
  batch.update(doc(db, 'users', uid), { householdId: home, invitationId: code, ...profileChanges });
  return batch.commit();
}

before(async () => {
  setLogLevel('silent'); // Expected denials are asserted below.
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST.split(':');
  env = await initializeTestEnvironment({
    projectId,
    firestore: { host, port: Number(port), rules: fs.readFileSync(path.resolve(__dirname, '../Remind_Roomie/firestore.rules'), 'utf8') }
  });
});
beforeEach(async () => {
  await env.clearFirestore();
  await seed({
    'users/alice': profile('alice', 'home'),
    'users/bob': profile('bob'),
    'users/eve': profile('eve', 'other'),
    'households/home': household('alice'),
    'households/other': household('eve')
  });
});
after(async () => { if (env) await env.cleanup(); });

test('message read positions are private and advance past messages with the same timestamp', async () => {
  const createdAt = Timestamp.fromMillis(1000);
  await seed({
    'users/bob': profile('bob', 'home'),
    'households/home/messages/first': { createdAt, senderId: 'bob', text: 'First' },
    'households/home/messages/second': { createdAt, senderId: 'bob', text: 'Second' }
  });
  const positions = (db, uid = 'alice') => collection(db, 'households', 'home', 'messageReaders', uid, 'conversations');
  const alice = client('alice');
  const position = doc(positions(alice), 'household');
  await assertSucceeds(setDoc(position, { createdAt, messageId: 'first' }));
  await assertSucceeds(getDocs(positions(alice)));
  await assertFails(getDocs(positions(client('bob'))));
  await assertFails(getDocs(positions(client('eve'), 'eve')));
  await assertFails(updateDoc(doc(positions(client('bob')), 'household'), { messageId: 'second' }));
  const messages = collection(alice, 'households', 'home', 'messages');
  const unread = await assertSucceeds(getDocs(query(messages, orderBy('createdAt'), orderBy(documentId()), startAfter(createdAt, 'first'))));
  assert.deepEqual(unread.docs.map(message => message.id), ['second']);
  await assertSucceeds(updateDoc(position, { messageId: 'second' }));
  await assertFails(updateDoc(position, { messageId: 'first' }));
  await assertFails(updateDoc(position, { extra: true }));
  await assertFails(deleteDoc(position));
});

test('household chat permits members to read and send only their own valid messages', async () => {
  await seed({ 'users/bob': profile('bob', 'home') });
  const messages = db => collection(db, 'households', 'home', 'messages');
  const message = db => doc(messages(db), 'first');
  const alice = client('alice');
  const bob = client('bob');
  const data = { senderId: 'alice', text: 'Hi, Bob!\nDinner at 6?', createdAt: serverTimestamp() };
  await assertSucceeds(setDoc(message(alice), data));
  await assertSucceeds(setDoc(doc(messages(bob), 'reply'), { ...data, senderId: 'bob', text: 'Yes!' }));
  assert.equal((await assertSucceeds(getDocs(messages(bob)))).size, 2);
  await assertFails(getDocs(messages(client('eve'))));
  await assertFails(getDoc(message(client())));
  await assertFails(setDoc(doc(messages(client('eve')), 'intrusion'), { ...data, senderId: 'eve' }));
  const invalid = doc(messages(alice), 'invalid');
  await assertFails(setDoc(invalid, { ...data, senderId: 'bob' }));
  await assertFails(setDoc(invalid, { ...data, text: ' \t\n' }));
  await assertFails(setDoc(invalid, { ...data, text: 'x'.repeat(1001) }));
  await assertFails(setDoc(invalid, { ...data, createdAt: Timestamp.fromMillis(0) }));
  await assertFails(setDoc(invalid, { ...data, extra: true }));
  await assertFails(updateDoc(message(alice), { text: 'Edited' }));
  await assertFails(deleteDoc(message(bob)));
});

test('direct and group chats limit creation, listing, and messaging to the correct household members', async () => {
  await seed({
    'users/bob': profile('bob', 'home'),
    'users/cara': profile('cara', 'home'),
    'users/dan': profile('dan', 'home')
  });
  const alice = client('alice');
  const bob = client('bob');
  const cara = client('cara');
  const dan = client('dan');
  const chats = db => collection(db, 'households', 'home', 'chats');
  const direct = db => doc(chats(db), 'dm_5_alicebob');
  const group = db => doc(chats(db), 'dinner');
  const message = chat => doc(chat, 'messages', 'hello');
  const members = uid => query(chats(client(uid)), where('memberIds', 'array-contains', uid));
  const metadata = { memberIds: ['alice', 'bob'], createdBy: 'alice', createdAt: serverTimestamp() };
  const dm = { ...metadata, type: 'direct' };
  const dinner = { ...metadata, type: 'group', name: 'Dinner', memberIds: ['alice', 'bob', 'cara'] };
  const text = uid => ({ senderId: uid, text: 'Hello!', createdAt: serverTimestamp() });

  await assertSucceeds(setDoc(direct(alice), dm));
  await assertSucceeds(setDoc(group(alice), dinner));
  await assertFails(setDoc(direct(bob), { ...dm, createdBy: 'bob' }));
  await assertFails(setDoc(doc(chats(alice), 'dm_3_bobalice'), { ...dm, memberIds: ['bob', 'alice'] }));
  await assertFails(setDoc(doc(chats(alice), 'invalid'), { ...dinner, memberIds: ['alice', 'bob', 'eve'] }));
  await assertFails(setDoc(doc(chats(alice), 'invalid'), { ...dinner, memberIds: ['alice', 'bob', 'bob'] }));
  await assertFails(setDoc(doc(chats(alice), 'invalid'), { ...dinner, memberIds: ['bob', 'cara', 'dan'] }));
  await assertFails(updateDoc(group(alice), { memberIds: ['alice', 'bob', 'cara', 'dan'] }));
  await assertFails(getDocs(chats(bob)));
  assert.equal((await assertSucceeds(getDocs(members('bob')))).size, 2);
  assert.equal((await assertSucceeds(getDocs(members('cara')))).size, 1);
  assert.equal((await assertSucceeds(getDocs(members('dan')))).size, 0);
  await assertFails(getDocs(members('eve')));
  await assertFails(getDoc(direct(cara)));
  await assertFails(getDoc(group(dan)));

  await assertSucceeds(setDoc(message(direct(alice)), text('alice')));
  await assertSucceeds(getDoc(message(direct(bob))));
  await assertFails(getDoc(message(direct(cara))));
  await assertFails(getDocs(collection(direct(cara), 'messages')));
  await assertFails(setDoc(doc(direct(cara), 'messages', 'reply'), text('cara')));
  await assertSucceeds(setDoc(message(group(cara)), text('cara')));
  await assertSucceeds(getDoc(message(group(bob))));
  await assertFails(getDoc(message(group(dan))));
  await assertFails(setDoc(doc(group(bob), 'messages', 'spoof'), text('alice')));
});

test('group chats support ten members within the rules read limit', async () => {
  const others = Array.from({ length: 10 }, (_, i) => `member${i}`);
  await seed(Object.fromEntries(others.map(uid => [`users/${uid}`, profile(uid, 'home')])));
  const chats = collection(client('alice'), 'households', 'home', 'chats');
  const group = { type: 'group', name: 'Everyone', createdBy: 'alice', createdAt: serverTimestamp() };
  await assertSucceeds(setDoc(doc(chats, 'ten'), { ...group, memberIds: ['alice', ...others.slice(0, 9)] }));
  await assertFails(setDoc(doc(chats, 'eleven'), { ...group, memberIds: ['alice', ...others] }));
});

test('signup and missing-profile recovery allow only an unassigned self profile', async () => {
  const db = client('new');
  await assertSucceeds(setDoc(doc(db, 'users/new'), profile('new')));
  await assertFails(setDoc(doc(db, 'users/forged'), profile('forged')));
  await assertFails(setDoc(doc(client('bad'), 'users/bad'), profile('bad', 'home')));
  await assertFails(setDoc(doc(client('bad'), 'users/bad'), { ...profile('bad'), invitationId: 'CODE' }));
  await assertFails(setDoc(doc(client('bad'), 'users/bad'), { ...profile('bad'), email: email('alice') }));
  await assertFails(setDoc(doc(client('bad'), 'users/bad'), { ...profile('bad'), displayName: '' }));
  await assertFails(setDoc(doc(client('bad'), 'users/bad'), { ...profile('bad'), role: 'admin' }));
  await assertFails(setDoc(doc(client(), 'users/anonymous'), profile('anonymous')));
});

test('household creation matches the app batch and permits subsequent profile edits', async () => {
  const db = client('bob');
  const batch = writeBatch(db);
  batch.set(doc(db, 'households/new-home'), household('bob'));
  batch.update(doc(db, 'users/bob'), { householdId: 'new-home' });
  await assertSucceeds(batch.commit());
  await assertSucceeds(getDoc(doc(db, 'households/new-home')));
  await assertSucceeds(updateDoc(doc(db, 'users/bob'), { displayName: 'Bobby' }));
  await assertFails(updateDoc(doc(db, 'users/bob'), { householdId: 'home' }));
  await assertFails(updateDoc(doc(db, 'users/bob'), { householdId: null }));
  await assertFails(updateDoc(doc(db, 'users/bob'), { invitationId: 'made-up' }));
  await assertFails(updateDoc(doc(db, 'users/bob'), { email: email('eve') }));
  await assertFails(deleteDoc(doc(db, 'users/bob')));
});

test('household and creator membership cannot be written separately or forged', async () => {
  const db = client('bob');
  await assertFails(setDoc(doc(db, 'households/orphan'), household('bob')));
  await assertFails(updateDoc(doc(db, 'users/bob'), { householdId: 'missing' }));
  const badCreator = writeBatch(db);
  badCreator.set(doc(db, 'households/forged'), household('alice'));
  badCreator.update(doc(db, 'users/bob'), { householdId: 'forged' });
  await assertFails(badCreator.commit());
  const emptyName = writeBatch(db);
  emptyName.set(doc(db, 'households/empty'), { ...household('bob'), name: '' });
  emptyName.update(doc(db, 'users/bob'), { householdId: 'empty' });
  await assertFails(emptyName.commit());
  const extraFields = writeBatch(db);
  extraFields.set(doc(db, 'households/extra'), { ...household('bob'), members: ['eve'] });
  extraFields.update(doc(db, 'users/bob'), { householdId: 'extra' });
  await assertFails(extraFields.commit());
  const assignedDb = client('alice');
  const alreadyAssigned = writeBatch(assignedDb);
  alreadyAssigned.set(doc(assignedDb, 'households/second'), household('alice'));
  alreadyAssigned.update(doc(assignedDb, 'users/alice'), { householdId: 'second' });
  await assertFails(alreadyAssigned.commit());
  await assertFails(setDoc(doc(client('missing'), 'households/no-profile'), household('missing')));
});

test('existing creator-owned household is not a membership bypass', async () => {
  await seed({ 'households/orphan': household('bob') });
  await assertFails(updateDoc(doc(client('bob'), 'users/bob'), { householdId: 'orphan' }));
});

test('household members can create/read invitations; nonmembers cannot create or enumerate them', async () => {
  await assertSucceeds(setDoc(invitationRef(client('alice')), invite()));
  await assertSucceeds(getDoc(invitationRef(client('bob'))));
  await assertSucceeds(getDocs(collection(client('alice'), 'households/home/invitations')));
  await assertFails(getDoc(invitationRef(client('eve'))));
  await assertFails(getDoc(invitationRef(client())));
  await assertFails(getDocs(collection(client('bob'), 'households/home/invitations')));
  await assertFails(setDoc(invitationRef(client('bob'), 'FORGED'), invite()));
  await assertFails(setDoc(invitationRef(client('eve'), 'FORGED'), invite('eve', { createdBy: 'eve' })));
  await assertFails(setDoc(invitationRef(client(), 'FORGED'), invite()));
});

test('invitation creation rejects forged fields and pre-accepted invitations', async () => {
  const db = client('alice');
  for (const overrides of [
    { householdId: 'other' }, { createdBy: 'eve' }, { email: '' },
    { status: 'accepted' }, { acceptedBy: 'bob' }, { acceptedAt: serverTimestamp() },
    { createdAt: Timestamp.fromMillis(0) }, { unexpected: true }
  ]) await assertFails(setDoc(invitationRef(db), invite('bob', overrides)));
});

test('valid invitation and profile transition succeed atomically, then cannot be reused', async () => {
  await createInvite();
  const db = client('bob');
  await assertSucceeds(join(db));
  assert.equal((await getDoc(doc(db, 'users/bob'))).data().householdId, 'home');
  assert.equal((await getDoc(invitationRef(db))).data().status, 'accepted');
  await assertSucceeds(getDoc(doc(db, 'households/home')));
  await assertSucceeds(getDoc(doc(db, 'users/alice')));
  assert.equal((await getDocs(query(collection(db, 'users'), where('householdId', '==', 'home')))).size, 2);
  await assertSucceeds(updateDoc(doc(db, 'users/bob'), { displayName: 'Bobby' }));
  await assertFails(join(db));
  await assertFails(updateDoc(doc(db, 'users/bob'), { invitationId: 'OTHER' }));
  await assertFails(updateDoc(doc(db, 'users/bob'), { householdId: 'other' }));
});

test('only the household head can remove a member and a fresh invitation is required to rejoin', async () => {
  const alice = client('alice');
  const bob = client('bob');
  await createInvite();
  await assertSucceeds(join(bob));
  await createInvite('STALE');
  await seed({
    'users/cara': profile('cara', 'home'),
    'households/home/tasks/task': task(),
    'households/home/events/event': event(),
    'households/home/messages/hello': { senderId: 'alice', text: 'Hi', createdAt: serverTimestamp() },
    'households/home/chats/dm_5_alicebob': { memberIds: ['alice', 'bob'] },
    'households/home/chats/dm_5_alicebob/messages/hello': { senderId: 'alice', text: 'Private' }
  });
  const member = (db, uid) => doc(db, 'users', uid);
  const marker = (db, uid) => doc(member(db, uid), 'householdRemovals', 'home');
  const removal = { householdId: null, invitationId: deleteField() };
  function remove(db, uid, extra = {}) {
    const batch = writeBatch(db);
    batch.update(member(db, uid), { ...removal, ...extra });
    batch.set(marker(db, uid), { removedAt: serverTimestamp() });
    return batch.commit();
  }

  await assertFails(remove(bob, 'cara'));
  await assertFails(remove(client('eve'), 'bob'));
  await assertFails(remove(alice, 'alice'));
  await assertFails(remove(alice, 'bob', { displayName: 'Rewritten' }));
  await assertFails(updateDoc(member(alice, 'bob'), removal));
  await assertFails(setDoc(marker(alice, 'bob'), { removedAt: serverTimestamp() }));
  await assertSucceeds(remove(alice, 'bob'));

  const profileAfter = (await assertSucceeds(getDoc(member(bob, 'bob')))).data();
  assert.deepEqual(profileAfter, profile('bob'));
  await assertSucceeds(updateDoc(member(bob, 'bob'), { displayName: 'Bobby' }));
  await assertFails(getDoc(member(alice, 'bob')));
  assert.equal((await assertSucceeds(getDocs(query(collection(alice, 'users'), where('householdId', '==', 'home'))))).size, 2);
  await assertFails(getDoc(doc(bob, 'households/home')));
  await assertFails(getDoc(taskRef(bob)));
  await assertFails(getDoc(eventRef(bob)));
  await assertFails(getDoc(doc(bob, 'households/home/messages/hello')));
  await assertFails(getDoc(doc(bob, 'households/home/chats/dm_5_alicebob/messages/hello')));
  await assertFails(join(bob));
  await assertFails(join(bob, { code: 'STALE' }));
  await createInvite('FRESH');
  await assertSucceeds(join(bob, { code: 'FRESH' }));
});

test('membership without invitation or with a missing, pending, wrong-email or wrong-household invitation fails', async () => {
  const db = client('bob');
  await createInvite();
  await assertFails(updateDoc(doc(db, 'users/bob'), { householdId: 'home' }));
  await assertFails(updateDoc(doc(db, 'users/bob'), { householdId: 'home', invitationId: 'MISSING' }));
  await assertFails(updateDoc(doc(db, 'users/bob'), { householdId: 'home', invitationId: 'CODE' }));
  await assertFails(join(db, { code: 'MISSING' }));
  await seed({ 'users/mallory': profile('mallory') });
  await assertFails(join(client('mallory'), { uid: 'mallory' }));
  const wrongHousehold = writeBatch(db);
  wrongHousehold.update(invitationRef(db), { status: 'accepted', acceptedBy: 'bob', acceptedAt: serverTimestamp() });
  wrongHousehold.update(doc(db, 'users/bob'), { householdId: 'other', invitationId: 'CODE' });
  await assertFails(wrongHousehold.commit());
  await seed({ 'households/home/invitations/MISMATCH': invite('bob', { householdId: 'other' }) });
  await assertFails(join(db, { code: 'MISMATCH' }));
});

test('acceptance cannot consume an invitation without the matching profile update', async () => {
  await createInvite();
  const db = client('bob');
  await assertFails(updateDoc(invitationRef(db), { status: 'accepted', acceptedBy: 'bob', acceptedAt: serverTimestamp() }));
  const mismatchedCode = writeBatch(db);
  mismatchedCode.update(invitationRef(db), { status: 'accepted', acceptedBy: 'bob', acceptedAt: serverTimestamp() });
  mismatchedCode.update(doc(db, 'users/bob'), { householdId: 'home', invitationId: 'OTHER' });
  await assertFails(mismatchedCode.commit());
  assert.equal((await getDoc(invitationRef(db))).data().status, 'pending');
  assert.equal((await getDoc(doc(db, 'users/bob'))).data().householdId, null);
});

test('accepted invitations cannot grant membership later, including stale invitations for this UID', async () => {
  await seed({ 'households/home/invitations/OLD': { ...invite(), status: 'accepted', acceptedBy: 'bob', acceptedAt: Timestamp.now() } });
  await assertFails(updateDoc(doc(client('bob'), 'users/bob'), { householdId: 'home', invitationId: 'OLD' }));
  await assertFails(join(client('bob'), { code: 'OLD' }));
});

test('acceptance freezes every invitation field except status, acceptedBy and acceptedAt', async () => {
  await createInvite();
  const db = client('bob');
  for (const invitationChanges of [
    { email: email('eve') }, { householdId: 'other' }, { createdBy: 'bob' },
    { createdAt: Timestamp.fromMillis(0) }, { unexpected: true },
    { email: deleteField() }, { createdBy: deleteField() }, { acceptedAt: deleteField() },
    { acceptedBy: 'eve' }, { acceptedAt: Timestamp.fromMillis(0) }, { status: 'pending' }
  ]) await assertFails(join(db, { invitationChanges }));
  await assertSucceeds(join(db));
});

test('an already assigned user cannot consume a new invitation or switch households', async () => {
  await setDoc(invitationRef(client('alice')), invite('eve'));
  await assertFails(join(client('eve'), { uid: 'eve' }));
  const ref = invitationRef(client('alice'));
  assert.equal((await getDoc(ref)).data().status, 'pending');
  await assertSucceeds(deleteDoc(ref)); // Household members can revoke invitations.
  await createInvite();
  await assertFails(deleteDoc(invitationRef(client('bob'))));
});

test('profiles and household member queries are restricted to self or current household', async () => {
  const db = client('alice');
  await assertSucceeds(getDoc(doc(db, 'users/alice')));
  await assertSucceeds(getDocs(query(collection(db, 'users'), where('householdId', '==', 'home'))));
  await assertFails(getDoc(doc(db, 'users/bob')));
  await assertFails(getDoc(doc(db, 'users/eve')));
  await assertFails(getDocs(collection(db, 'users')));
  await assertFails(getDocs(query(collection(db, 'users'), where('householdId', '==', 'other'))));
  await assertFails(updateDoc(doc(client('eve'), 'users/alice'), { householdId: 'other' }));
  await assertFails(getDoc(doc(client(), 'users/alice')));
  await assertFails(getDoc(doc(client('bob'), 'households/home')));
  await assertFails(getDocs(collection(db, 'households')));
  await assertFails(updateDoc(doc(db, 'households/home'), { createdBy: 'eve' }));
});

test('a completion notification is atomically created by an assignee and readable only by the assigner', async () => {
  await seed({ 'users/bob': profile('bob', 'home'), 'users/cara': profile('cara', 'home') });
  const alice = client('alice');
  const bob = client('bob');
  const cara = client('cara');
  const notice = (db, uid = 'alice', id = 'completion') => doc(db, 'households', 'home', 'notificationInboxes', uid, 'items', id);
  const payload = { taskId: 'task', title: 'Trash', senderId: 'bob', createdAt: serverTimestamp(), read: false };
  await setDoc(taskRef(alice), { ...task(), assignedById: 'alice', status: 'accepted' });
  function complete(db, { recipient = 'alice', id = 'completion', taskId = 'task', senderId = 'bob', title = 'Trash' } = {}) {
    const batch = writeBatch(db);
    batch.update(taskRef(db, 'home', taskId), { status: 'completed', completed: true, completionNoticeId: id });
    batch.set(notice(db, recipient, id), { ...payload, taskId, senderId, title });
    return batch.commit();
  }

  await assertFails(setDoc(notice(bob), payload));
  await assertFails(complete(cara, { senderId: 'cara' }));
  await assertFails(complete(bob, { recipient: 'cara' }));
  await assertFails(complete(bob, { title: 'Forged title' }));
  await assertSucceeds(complete(bob));
  await assertFails(complete(bob, { id: 'duplicate' }));
  await assertFails(getDoc(notice(bob)));
  await assertFails(getDoc(notice(cara)));
  assert.equal((await assertSucceeds(getDoc(notice(alice)))).data().read, false);
  await assertFails(updateDoc(notice(bob), { read: true }));
  await assertFails(updateDoc(notice(alice), { read: true, title: 'Changed' }));
  await assertSucceeds(updateDoc(notice(alice), { read: true }));
  await assertSucceeds(updateDoc(notice(alice), { read: true }));
  await assertSucceeds(deleteDoc(taskRef(alice)));
  assert.equal((await assertSucceeds(getDoc(notice(alice)))).data().read, true);

  await setDoc(taskRef(alice, 'home', 'legacy'), { ...task(), assignedBy: 'alice', assignedTo: 'cara, bob', memberIds: null, completed: null, status: 'accepted' });
  await assertSucceeds(complete(bob, { id: 'legacy', taskId: 'legacy' }));
});

test('task CRUD, queries, acceptance, rejection, scheduling, and completion match firebase-tasks.js', async () => {
  const db = client('alice');
  await assertSucceeds(setDoc(taskRef(db), task()));
  await createInvite();
  await join(client('bob'));
  const roommate = client('bob');
  await assertSucceeds(getDoc(taskRef(roommate)));
  await assertSucceeds(getDocs(collection(roommate, 'households/home/tasks')));
  for (const changes of [
    { status: 'accepted', completed: false }, { date: '2026-11-14', time: '11:00' },
    { status: 'rejected' }, { status: 'completed', completed: true }, { status: 'accepted', completed: false }
  ]) await assertSucceeds(updateDoc(taskRef(roommate), changes));
  await assertSucceeds(deleteDoc(taskRef(roommate)));
});

test('anonymous, unassigned, and unrelated users cannot read, query or write household tasks/events', async () => {
  const alice = client('alice');
  await setDoc(taskRef(alice), task());
  await setDoc(eventRef(alice), event());
  for (const uid of [null, 'bob', 'eve', 'missing']) {
    const db = client(uid);
    for (const ref of [taskRef(db), eventRef(db)]) {
      await assertFails(getDoc(ref));
      await assertFails(updateDoc(ref, { title: 'Attack' }));
      await assertFails(deleteDoc(ref));
    }
    await assertFails(setDoc(taskRef(db, 'home', 'injected'), task()));
    await assertFails(setDoc(eventRef(db, 'home', 'injected'), { ...event(), createdBy: uid || 'anonymous' }));
    await assertFails(getDocs(collection(db, 'households/home/tasks')));
    await assertFails(getDocs(collection(db, 'households/home/events')));
  }
  await assertFails(setDoc(taskRef(alice, 'other'), task()));
  await assertFails(setDoc(eventRef(alice, 'other'), event()));
});

test('same-batch forged membership cannot unlock household tasks or events', async () => {
  const db = client('bob');
  const batch = writeBatch(db);
  batch.update(doc(db, 'users/bob'), { householdId: 'home' });
  batch.set(taskRef(db), task());
  batch.set(eventRef(db), { ...event(), createdBy: 'bob' });
  await assertFails(batch.commit());
});

test('shared event CRUD and queries preserve creator-only editing and deletion', async () => {
  const db = client('alice');
  await assertSucceeds(setDoc(eventRef(db), event()));
  await createInvite();
  await join(client('bob'));
  await assertSucceeds(getDoc(eventRef(client('bob'))));
  await assertSucceeds(getDocs(collection(client('bob'), 'households/home/events')));
  await assertFails(updateDoc(eventRef(client('bob')), { title: 'Not mine' }));
  await assertFails(deleteDoc(eventRef(client('bob'))));
  await assertFails(setDoc(eventRef(client('bob'), 'home', 'forged'), event()));
  await assertFails(updateDoc(eventRef(db), { createdBy: 'bob' }));
  await assertSucceeds(updateDoc(eventRef(db), { title: 'New dinner', date: '2026-11-14', time: '19:00', endTime: '20:00', location: 'Kitchen', description: 'Bring food' }));
  await assertSucceeds(deleteDoc(eventRef(db)));
});

test('personal events are readable by housemates and editable only by their creator', async () => {
  const db = client('alice');
  const ref = eventRef(db, 'home', 'personal');
  await assertSucceeds(setDoc(ref, { ...event(), scope: 'personal', attendees: ['alice'] }));
  await createInvite();
  await join(client('bob'));
  const bobRef = eventRef(client('bob'), 'home', 'personal');
  await assertSucceeds(getDoc(bobRef));
  await assertSucceeds(getDocs(collection(client('bob'), 'households/home/events')));
  await assertFails(updateDoc(bobRef, { title: 'Changed by housemate' }));
  await assertFails(deleteDoc(bobRef));
  await assertSucceeds(updateDoc(ref, { title: 'Updated personal event' }));
  await assertSucceeds(deleteDoc(ref));
});

test('shared event participants can store self-removal privately, but cannot remove others', async () => {
  await seed({ 'users/cara': profile('cara', 'home') });
  const alice = client('alice');
  const bob = client('bob');
  const cara = client('cara');
  const removal = (db, uid = 'bob', id = 'event') => doc(db, 'users', uid, 'eventRemovals', id);
  const payload = { householdId: 'home', eventId: 'event', removedAt: serverTimestamp() };
  await setDoc(eventRef(alice), event());
  await createInvite();
  await join(bob);

  await assertSucceeds(setDoc(removal(bob), payload));
  assert.equal((await assertSucceeds(getDoc(removal(bob)))).data().eventId, 'event');
  await assertSucceeds(getDocs(collection(bob, 'users/bob/eventRemovals')));
  await assertSucceeds(setDoc(removal(alice, 'alice'), payload));
  await assertFails(getDoc(removal(alice, 'bob')));
  await assertFails(getDocs(collection(alice, 'users/bob/eventRemovals')));
  await assertFails(setDoc(removal(alice, 'bob'), payload));
  await assertFails(setDoc(removal(cara, 'cara'), payload));
  await assertFails(setDoc(removal(bob, 'alice'), payload));
  await assertFails(setDoc(removal(bob, 'bob', 'wrong-id'), payload));
  await assertFails(updateDoc(removal(bob), { eventId: 'other' }));
  await assertFails(deleteDoc(removal(bob)));
});

test('legacy import batch matches legacy-import.js and markers cannot be overwritten or accessed by others', async () => {
  const db = client('alice');
  const marker = doc(db, 'users/alice/imports/home');
  await assertSucceeds(getDoc(marker)); // Importer checks for absence first.
  const batch = writeBatch(db);
  batch.set(taskRef(db, 'home', 'legacy-alice-0'), { title: 'Old task', assignedTo: 'Household', status: 'accepted', completed: false, createdAt: serverTimestamp() });
  batch.set(eventRef(db, 'home', 'legacy-alice-0'), event());
  batch.set(marker, { importedAt: serverTimestamp() });
  await assertSucceeds(batch.commit());
  await assertSucceeds(getDoc(marker));
  await assertFails(setDoc(marker, { importedAt: serverTimestamp() }));
  await assertFails(deleteDoc(marker));
  await assertFails(getDoc(doc(client('eve'), 'users/alice/imports/home')));
  await assertFails(getDoc(doc(client(), 'users/alice/imports/home')));
  await assertFails(setDoc(doc(db, 'users/alice/imports/other'), { importedAt: serverTimestamp() }));
  await assertFails(setDoc(doc(client('bob'), 'users/bob/imports/home'), { importedAt: serverTimestamp() }));
});

// Load the unchanged browser modules with the real emulator SDK. Only their
// Firebase configuration and Auth transport are supplied by the test harness.
async function actualHouseholdApi(db, user, entryFile = 'firebase-household.js') {
  const vm = require('node:vm');
  const root = path.resolve(__dirname, '../Remind_Roomie/js');
  // Use the main VM realm so Firebase's plain-object checks see app payloads
  // just as they do when the app and SDK run together in a browser.
  const modules = new Map();
  const synthetic = (id, values) => {
    const module = new vm.SyntheticModule(Object.keys(values), function () {
      for (const [name, value] of Object.entries(values)) this.setExport(name, value);
    }, { identifier: id });
    modules.set(id, module);
  };
  synthetic(path.join(root, 'firebase-config.js'), { db, auth: { currentUser: user } });
  synthetic('firestore', require('firebase/firestore'));
  synthetic('auth', {
    createUserWithEmailAndPassword() { throw new Error('Auth signup is outside these Firestore tests.'); },
    async updateProfile(user, changes) { Object.assign(user, changes); }
  });
  async function link(specifier, parent) {
    const id = specifier.startsWith('https:')
      ? (specifier.includes('firebase-auth') ? 'auth' : 'firestore')
      : path.resolve(path.dirname(parent.identifier), specifier);
    if (modules.has(id)) return modules.get(id);
    const module = new vm.SourceTextModule(fs.readFileSync(id, 'utf8'), { identifier: id });
    modules.set(id, module);
    await module.link(link);
    return module;
  }
  const module = await link('./' + entryFile, { identifier: path.join(root, '_test.js') });
  await module.evaluate();
  return module.namespace;
}

test('actual browser createHousehold, invitation, joinHousehold and member listener work with the emulator', async () => {
  const bob = { uid: 'bob', email: email('bob') };
  const bobDb = client('bob');
  const bobApi = await actualHouseholdApi(bobDb, bob);
  const householdId = await bobApi.createHousehold(bob, 'Actual app household');
  assert.equal((await getDoc(doc(bobDb, 'users/bob'))).data().householdId, householdId);
  const code = await bobApi.createHouseholdInvitation(householdId, ' CHARLIE@example.com ');
  const charlie = { uid: 'charlie', email: email('charlie') };
  const charlieDb = client('charlie');
  await setDoc(doc(charlieDb, 'users/charlie'), profile('charlie'));
  const charlieApi = await actualHouseholdApi(charlieDb, charlie);
  await charlieApi.joinHousehold(householdId, ` ${code.toLowerCase()} `, charlie);
  const joined = (await getDoc(doc(charlieDb, 'users/charlie'))).data();
  assert.equal(joined.householdId, householdId);
  assert.equal(joined.invitationId, code);
  const members = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { stop(); reject(new Error('Member snapshot timed out.')); }, 10000);
    const stop = charlieApi.listenToHouseholdMembers(householdId, rows => {
      // An initial cache snapshot may contain only Charlie's own profile.
      // Wait for the complete household snapshot from the emulator.
      if (rows.length !== 2) return;
      clearTimeout(timeout); stop(); resolve(rows);
    }, error => { clearTimeout(timeout); stop(); reject(error); });
  });
  assert.deepEqual(Array.from(members, member => member.id).sort(), ['bob', 'charlie']);
  await assertFails(charlieApi.joinHousehold(householdId, code, charlie));
  const outsiderApi = await actualHouseholdApi(client('eve'), { uid: 'eve', email: email('eve') });
  await assert.rejects(outsiderApi.joinHousehold(householdId, code, { uid: 'eve', email: email('eve') }));
});


test('actual name update preserves former names and membership; other members can read the new profile', async () => {
  const db = client('alice');
  const user = { uid: 'alice', email: email('alice'), displayName: 'alice' };
  const api = await actualHouseholdApi(db, user);
  await api.updateMyProfile(user, { displayName: '  Robin  ' });
  let saved = (await getDoc(doc(db, 'users/alice'))).data();
  assert.equal(saved.displayName, 'Robin');
  assert.deepEqual(saved.previousNames, ['alice']);
  assert.equal(saved.householdId, 'home');
  assert.equal(user.displayName, 'Robin');
  await api.updateMyProfile(user, { displayName: 'Sam' });
  await api.updateMyProfile(user, { color: '#90cdd8' });
  saved = (await getDoc(doc(db, 'users/alice'))).data();
  assert.deepEqual(saved.previousNames, ['alice', 'Robin']);
  assert.equal(saved.color, '#90cdd8');
  await createInvite();
  await join(client('bob'));
  const members = await getDocs(query(collection(client('bob'), 'users'), where('householdId', '==', 'home')));
  assert.equal(members.docs.find(member => member.id === 'alice').data().displayName, 'Sam');
});

test('name history rejects arbitrary additions and rewrites without weakening membership permissions', async () => {
  const db = client('alice');
  await assertFails(updateDoc(doc(db, 'users/alice'), { previousNames: ['eve'] }));
  await assertFails(updateDoc(doc(db, 'users/alice'), { displayName: 'Robin', previousNames: ['eve'] }));
  await assertFails(setDoc(doc(client('new'), 'users/new'), { ...profile('new'), previousNames: ['alice'] }));
  await assertSucceeds(updateDoc(doc(db, 'users/alice'), { displayName: 'Robin', previousNames: ['alice'] }));
  await assertFails(updateDoc(doc(db, 'users/alice'), { previousNames: [] }));
  await assertFails(updateDoc(doc(db, 'users/alice'), { displayName: 'Sam', previousNames: ['alice', 'Robin'], householdId: 'other' }));
  await assertFails(updateDoc(doc(client('eve'), 'users/alice'), { displayName: 'Taken', previousNames: ['alice', 'Robin'] }));
});

test('actual task responses deliver to the assigner and preserve rescheduling and rejection history', async () => {
  await seed({ 'users/bob': profile('bob', 'home') });
  const alice = client('alice');
  const bob = client('bob');
  await setDoc(taskRef(alice), { ...task(), assignedById: 'alice' });
  const api = await actualHouseholdApi(bob, { uid: 'bob' }, 'firebase-tasks.js');
  const members = [{ id: 'alice', name: 'alice' }, { id: 'bob', name: 'bob' }];
  let stop;
  let timeout;
  const received = new Promise((resolve, reject) => {
    timeout = setTimeout(() => reject(new Error('Task response was not delivered.')), 10000);
    stop = onSnapshot(taskRef(alice), snapshot => {
      const notes = Object.values(snapshot.data()?.responses || {});
      if (notes.length) resolve(notes[0]);
    }, reject);
  });
  try {
    await api.respondToTask('home', 'task', { uid: 'bob' }, members,
      { action: 'rescheduled', reason: 'Working late.', date: '2026-11-14', time: '14:00' });
    const delivered = await received;
    assert.equal(delivered.recipientId, 'alice');
    assert.equal(delivered.senderId, 'bob');
    assert.equal(delivered.reason, 'Working late.');
    assert.equal(typeof delivered.createdAt.toMillis(), 'number');
    await api.respondToTask('home', 'task', { uid: 'bob' }, members, { action: 'rejected', reason: 'I am away.' });
    const saved = (await getDoc(taskRef(alice))).data();
    assert.equal(saved.status, 'rejected');
    assert.equal(saved.date, '2026-11-14');
    assert.equal(Object.keys(saved.responses).length, 2);
    await assertFails(getDoc(taskRef(client('eve'))));
  } finally { clearTimeout(timeout); stop?.(); }
});

test('task response failures leave the task unchanged and unrelated users cannot send responses', async () => {
  await seed({ 'users/bob': profile('bob', 'home') });
  const alice = client('alice');
  await setDoc(taskRef(alice), { ...task(), assignedById: 'alice' });
  const api = await actualHouseholdApi(client('bob'), { uid: 'bob' }, 'firebase-tasks.js');
  const members = [{ id: 'alice', name: 'alice' }, { id: 'bob', name: 'bob' }];
  await assert.rejects(api.respondToTask('home', 'task', { uid: 'bob' }, members, { action: 'rejected', reason: '   ' }));
  const other = await actualHouseholdApi(client('eve'), { uid: 'eve' }, 'firebase-tasks.js');
  await assertFails(other.respondToTask('home', 'task', { uid: 'eve' }, members, { action: 'rejected', reason: 'No' }));
  const current = (await getDoc(taskRef(alice))).data();
  assert.equal(current.status, 'requested');
  assert.equal(current.responses, undefined);
});
