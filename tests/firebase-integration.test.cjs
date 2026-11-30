const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const jsRoot = path.resolve(__dirname, '../Remind_Roomie/js');

// Exercise the real adapters with an in-memory Firebase API. No live project writes.
async function loadModule(file, sdk, globals = {}) {
  const context = vm.createContext({ console, ...globals });
  const cache = new Map();
  function synthetic(key, values) {
    const module = new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context, identifier: key });
    cache.set(key, module);
    return module;
  }
  synthetic(path.join(jsRoot, 'firebase-config.js'), { db: {}, auth: { currentUser: { uid: 'alice' } } });
  synthetic('firestore', sdk);
  synthetic('auth', globals.authSdk || { createUserWithEmailAndPassword() {}, updateProfile() {} });
  async function resolve(id, parent) {
    const key = id.startsWith('https:') ? (id.includes('firebase-auth') ? 'auth' : 'firestore') : path.resolve(path.dirname(parent.identifier), id);
    if (cache.has(key)) return cache.get(key);
    const module = new vm.SourceTextModule(fs.readFileSync(key, 'utf8'), { context, identifier: key });
    cache.set(key, module);
    await module.link(resolve);
    return module;
  }
  const entry = await resolve('./' + file, { identifier: path.join(jsRoot, '_entry.js') });
  await entry.evaluate();
  return entry.namespace;
}

function mockFirestore() {
  const listeners = [];
  const writes = [];
  const stored = new Map();
  let stopped = 0;
  const sdk = {
    collection: (_db, ...parts) => parts.join('/'),
    doc: (_db, ...parts) => parts.join('/'),
    serverTimestamp: () => 'SERVER_TIMESTAMP',
    deleteField: () => 'DELETE_FIELD',
    addDoc: async (ref, data) => { writes.push({ ref, data }); return { id: 'new-task' }; },
    updateDoc: async (ref, data) => { writes.push({ ref, data }); },
    setDoc: async (ref, data) => { stored.set(ref, data); },
    deleteDoc: async ref => { writes.push({ ref, deleted: true }); },
    getDoc: async ref => ({ exists: () => stored.has(ref), data: () => stored.get(ref) }),
    runTransaction: async (_db, operation) => operation({
      get: async ref => ({ exists: () => stored.has(ref), data: () => stored.get(ref) }),
      set: (ref, data) => { stored.set(ref, data); writes.push({ ref, data }); },
      delete: ref => { stored.delete(ref); writes.push({ ref, deleted: true }); },
      update: (ref, changes) => {
        const next = { ...stored.get(ref) };
        for (const [key, value] of Object.entries(changes)) {
          if (key.startsWith('responses.')) {
            next.responses = { ...next.responses, [key.slice('responses.'.length)]: value };
          } else {
            next[key] = value;
          }
        }
        stored.set(ref, next);
        writes.push({ ref, data: changes });
      }
    }),
    onSnapshot: (ref, optionsOrNext, nextOrError, onError) => {
      const basic = typeof optionsOrNext === 'function';
      listeners.push({ ref, next: basic ? optionsOrNext : nextOrError, error: basic ? nextOrError : onError });
      return () => stopped++;
    },
    query: (ref, ...constraints) => ({ ref, constraints }),
    orderBy: (field, direction) => ({ field, direction }),
    documentId: () => '__name__',
    startAfter: (...values) => ({ after: values }),
    limit: count => ({ count }),
    where: (field, operator, value) => ({ field, operator, value }),
    writeBatch: () => {
      const pending = [];
      return {
        set: (ref, data) => pending.push({ ref, data }),
        update: (ref, data) => pending.push({ ref, data }),
        commit: async () => { for (const write of pending) { stored.set(write.ref, write.data); writes.push(write); } }
      };
    }
  };
  return { sdk, listeners, writes, stored, stopped: () => stopped };
}

function storage(initial = {}) {
  const entries = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  return { getItem: k => entries.get(k) ?? null, setItem: (k, v) => entries.set(k, v) };
}

function localDate(date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

function localToday() {
  return localDate(new Date());
}

test('household chat listens in chronological order and writes authenticated, trimmed messages', async () => {
  const fake = mockFirestore();
  const api = await loadModule('firebase-household.js', fake.sdk, { window: { householdData: {} } });
  const cloud = api.createHouseholdCloud('home', { uid: 'bob' }, () => {});
  let received;
  const stop = cloud.watchMessages(null, 51, messages => received = messages, () => {});
  const listener = fake.listeners.at(-1);
  assert.deepEqual(listener.ref, {
    ref: 'households/home/messages',
    constraints: [{ field: 'createdAt', direction: 'desc' }, { count: 51 }]
  });
  listener.next({ docs: [
    { id: 'second', data: () => ({ text: 'Second' }) },
    { id: 'first', data: () => ({ text: 'First' }) }
  ] });
  assert.equal(received.map(message => message.id).join(','), 'first,second');
  await assert.rejects(cloud.sendMessage(null, '   '));
  await assert.rejects(cloud.sendMessage(null, 'x'.repeat(1001)));
  await cloud.sendMessage(null, '  Thanks!  ');
  assert.equal(fake.writes.length, 1);
  assert.equal(fake.writes[0].ref, 'households/home/messages');
  assert.equal(fake.writes[0].data.senderId, 'bob');
  assert.equal(fake.writes[0].data.text, 'Thanks!');
  assert.equal(fake.writes[0].data.createdAt, 'SERVER_TIMESTAMP');
  stop();
  assert.equal(fake.stopped(), 1);
});

test('direct chats use one ID for both participants and isolate subscriptions and messages', async () => {
  const fake = mockFirestore();
  const save = fake.sdk.setDoc;
  fake.sdk.setDoc = async (ref, data) => {
    if (fake.stored.has(ref)) throw Object.assign(new Error('Already created'), { code: 'permission-denied' });
    await save(ref, data);
  };
  const api = await loadModule('firebase-household.js', fake.sdk, { window: { householdData: {} } });
  const alice = api.createHouseholdCloud('home', { uid: 'alice' }, () => {});
  const bob = api.createHouseholdCloud('home', { uid: 'bob' }, () => {});
  const chat = await alice.createChat('direct', ['bob']);
  const path = 'households/home/chats/dm_5_alicebob';
  const sameChat = await bob.createChat('direct', ['alice']);
  assert.equal(sameChat.id, chat.id);
  assert.equal(sameChat.createdBy, 'alice');
  assert.equal(fake.stored.size, 1);

  bob.watchChats(() => {}, () => {});
  assert.deepEqual(fake.listeners.at(-1).ref, {
    ref: 'households/home/chats',
    constraints: [{ field: 'memberIds', operator: 'array-contains', value: 'bob' }]
  });
  alice.watchMessages(chat.id, 51, () => {}, () => {});
  assert.equal(fake.listeners.at(-1).ref.ref, path + '/messages');
  await bob.sendMessage(chat.id, 'Private reply');
  assert.equal(fake.writes.at(-1).ref, path + '/messages');
  assert.equal(fake.writes.at(-1).data.senderId, 'bob');
});

test('unread message listeners use the saved position and count only incoming messages', async () => {
  const fake = mockFirestore();
  const api = await loadModule('firebase-household.js', fake.sdk, { window: { householdData: {} } });
  const cloud = api.createHouseholdCloud('home', { uid: 'bob' }, () => {});
  const start = fake.listeners.length;
  const reports = [];
  const inbox = 'households/home/messageReaders/bob/conversations';
  const stop = cloud.watchUnreadMessages(chats => reports.push(chats), assert.fail);
  const [positions, chats] = fake.listeners.slice(start);
  assert.equal(positions.ref, inbox);
  assert.equal(chats.ref.ref, 'households/home/chats');

  const time = seconds => ({ valueOf: () => seconds, isEqual: other => Number(other) === seconds });
  const readPosition = { createdAt: time(5), messageId: 'seen' };
  const snapshotDoc = (id, data) => ({ id, data: () => data });
  chats.next({ docs: [snapshotDoc('private', { type: 'direct', memberIds: ['bob', 'alice'] })] });
  positions.next({ metadata: { fromCache: false }, docs: [snapshotDoc('chat:private', readPosition)] });
  const [householdMessages, privateMessages] = fake.listeners.slice(start + 2);
  assert.equal(privateMessages.ref.ref, 'households/home/chats/private/messages');
  assert.equal(privateMessages.ref.constraints.at(-1).after[0], readPosition.createdAt);
  assert.equal(privateMessages.ref.constraints.at(-1).after[1], 'seen');
  privateMessages.next({ docs: [
    snapshotDoc('incoming', { senderId: 'alice', createdAt: time(6) }),
    snapshotDoc('own', { senderId: 'bob', createdAt: time(7) })
  ] });
  householdMessages.next({ docs: [snapshotDoc('another', { senderId: 'cara', createdAt: time(8) })] });
  assert.equal(reports.at(-1).map(chat => chat.count).join(','), '1,1');
  const readPath = inbox + '/chat:private';
  fake.stored.set(readPath, readPosition);
  await cloud.markMessagesRead('private', { createdAt: time(6), id: 'incoming' });
  await cloud.markMessagesRead('private', { createdAt: time(5), id: 'seen' });
  assert.equal(fake.stored.get(readPath).messageId, 'incoming');
  positions.next({ metadata: { fromCache: false }, docs: [snapshotDoc('chat:private', fake.stored.get(readPath))] });
  const remainingMessages = fake.listeners.at(-1);
  assert.equal(remainingMessages.ref.constraints.at(-1).after[1], 'incoming');
  remainingMessages.next({ docs: [] });
  assert.equal(reports.at(-1).map(chat => chat.id ?? 'household').join(','), 'household');
  stop();
  assert.equal(fake.stopped(), 5);
});

test('task writes preserve scheduling, status and completion; listener forwards errors', async () => {
  const fake = mockFirestore();
  const tasks = await loadModule('firebase-tasks.js', fake.sdk);
  assert.equal(await tasks.addTask('home', 'Trash', 'Alice', '2099-11-09', { time: '10:00' }), 'new-task');
  assert.equal(fake.writes[0].ref, 'households/home/tasks');
  assert.equal(fake.writes[0].data.time, '10:00');
  await tasks.setTaskCompleted('home', 'task', true);
  assert.equal(fake.writes[1].data.completed, true);
  await tasks.setTaskCompleted('home', 'task', false);
  assert.equal(fake.writes[2].data.status, 'accepted');
  await tasks.updateTask('home', 'task', { date: '2026-11-10', time: '11:00' });
  assert.equal(fake.writes[3].data.date, '2026-11-10');
  let received, error;
  const stop = tasks.listenToTasks('home', value => received = value, value => error = value);
  fake.listeners[0].next({ docs: [{ id: 'real-id', data: () => ({ id: 'stale-id', title: 'Trash' }) }] });
  assert.equal(received[0].id, 'real-id');
  fake.listeners[0].error('permission-denied');
  assert.equal(error, 'permission-denied');
  stop();
  assert.equal(fake.stopped(), 1);
});

test('task assignment rejects past and invalid dates before writing, and accepts today or no date', async () => {
  const fake = mockFirestore();
  const tasks = await loadModule('firebase-tasks.js', fake.sdk);
  const now = new Date();
  const today = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-');
  await assert.rejects(tasks.addTask('home', 'Past', 'Alice', '2020-11-15'), /today or a future date/);
  await assert.rejects(tasks.addTask('home', 'Past alias', 'Alice', today, { date: '2020-11-15' }), /today or a future date/);
  await assert.rejects(tasks.addTask('home', 'Invalid', 'Alice', '2099-02-31'), /today or a future date/);
  assert.equal(fake.writes.length, 0);
  await tasks.addTask('home', 'Today', 'Alice', today);
  await tasks.addTask('home', 'No date', 'Alice', '');
  assert.deepEqual(fake.writes.map(write => write.data.dueDate), [today, '']);
});

test('deleting a task checks its latest completion state and accepts legacy completed records', async () => {
  const fake = mockFirestore();
  const api = await loadModule('firebase-household.js', fake.sdk, { window: { householdData: {} } });
  const cloud = api.createHouseholdCloud('home', { uid: 'alice' }, () => {});
  const task = 'households/home/tasks/one';
  fake.stored.set(task, { status: 'accepted', completed: false });
  await assert.rejects(cloud.deleteTask('one'), /Only the creator/);
  assert.equal(fake.stored.has(task), true);
  fake.stored.set(task, { completed: true });
  await cloud.deleteTask('one');
  assert.equal(fake.stored.has(task), false);
  await cloud.deleteTask('one');
  assert.deepEqual(fake.writes, [{ ref: task, deleted: true }]);
  fake.stored.set(task, { status: 'completed' });
  await cloud.deleteTask('one');
  assert.equal(fake.stored.has(task), false);
});

test('task creators can edit an active task and delete it while other members cannot', async () => {
  const fake = mockFirestore();
  const api = await loadModule('firebase-household.js', fake.sdk, { window: { householdData: {} } });
  const alice = api.createHouseholdCloud('home', { uid: 'alice' }, () => {});
  const bob = api.createHouseholdCloud('home', { uid: 'bob' }, () => {});
  alice.members = [{ id: 'alice', name: 'Allie', previousNames: ['Alice'] }, { id: 'bob', name: 'Bob' }];
  bob.members = alice.members;
  const path = 'households/home/tasks/one';
  fake.stored.set(path, { assignedBy: 'Alice', memberIds: ['bob'], status: 'accepted', description: 'Old details' });
  assert.equal(alice.isTaskCreator(fake.stored.get(path)), true);
  assert.equal(bob.isTaskCreator({ ...fake.stored.get(path), assignedById: 'alice' }), false);
  await assert.rejects(bob.editCreatedTask('one', { title: 'Other title' }), /Only the creator/);
  await assert.rejects(bob.deleteTask('one'), /Only the creator/);
  await alice.editCreatedTask('one', { title: 'Updated', details: '', date: '2030-04-20', time: '13:30' });
  assert.equal(fake.stored.get(path).title, 'Updated');
  assert.equal(fake.stored.get(path).description, '');
  assert.equal(fake.stored.get(path).dueDate, '2030-04-20');
  assert.equal(fake.stored.get(path).dueTime, '13:30');
  assert.equal(fake.stored.get(path).status, 'accepted');
  await alice.editCreatedTask('one', { memberIds: ['alice'] });
  assert.equal(fake.stored.get(path).assignedTo, 'Allie');
  assert.equal(fake.stored.get(path).status, 'requested');
  await alice.deleteTask('one');
  assert.equal(fake.stored.has(path), false);
});

test('finishing a task writes one notification to the assigner and its read state can be saved', async () => {
  const fake = mockFirestore();
  const api = await loadModule('firebase-household.js', fake.sdk, {
    window: { householdData: {} }, crypto: { randomUUID: () => 'finished' }
  });
  const taskRef = 'households/home/tasks/task';
  const inbox = 'households/home/notificationInboxes/alice/items';
  const notice = inbox + '/finished';
  fake.stored.set(taskRef, { title: 'Trash', assignedById: 'alice', memberIds: ['bob'], status: 'accepted' });
  const alice = api.createHouseholdCloud('home', { uid: 'alice' }, () => {});
  const bob = api.createHouseholdCloud('home', { uid: 'bob' }, () => {});
  await assert.rejects(alice.updateTask('task', { status: 'completed' }), /Only an assignee/);
  await bob.updateTask('task', { status: 'completed' });
  await bob.updateTask('task', { status: 'completed' });
  assert.equal(fake.stored.get(taskRef).status, 'completed');
  assert.equal(fake.stored.get(taskRef).completionNoticeId, 'finished');
  assert.equal(fake.stored.get(notice).senderId, 'bob');
  assert.equal(fake.stored.get(notice).title, 'Trash');
  assert.equal(fake.writes.filter(write => write.ref === notice).length, 1);
  alice.watchNotifications(50, () => {}, () => {});
  assert.equal(fake.listeners.at(-1).ref.ref, inbox);
  await alice.markNotificationsRead(['finished']);
  assert.equal(fake.writes.at(-1).ref, notice);
  assert.equal(fake.writes.at(-1).data.read, true);
  fake.stored.set(taskRef, { title: 'Trash', assignedById: 'bob', memberIds: ['bob'], status: 'accepted' });
  await bob.updateTask('task', { status: 'completed' });
  assert.equal(fake.stored.get(taskRef).status, 'completed');
  assert.equal(fake.stored.has('households/home/notificationInboxes/bob/items/finished'), false);
});

test('accepting a task without an explanation records the response and updates task status atomically', async () => {
  const fake = mockFirestore();
  fake.stored.set('households/home/tasks/one', {
    title: 'Dishes', memberIds: ['alice'], assignedById: 'bob',
    date: '2030-03-10', time: '10:00', status: 'requested'
  });
  fake.stored.set('users/bob', { householdId: 'home' });
  const api = await loadModule('firebase-tasks.js', fake.sdk, {
    crypto: { randomUUID: () => 'response-1' }
  });

  const result = await api.respondToTask('home', 'one', { uid: 'alice' }, [], {
    action: 'accepted'
  });
  const saved = fake.stored.get('households/home/tasks/one');

  assert.equal(saved.status, 'accepted');
  assert.equal(saved.completed, false);
  assert.equal(saved.responses['response-1'].action, 'accepted');
  assert.equal(saved.responses['response-1'].reason, '');
  assert.equal(saved.responses['response-1'].recipientId, 'bob');
  assert.equal(result.status, 'accepted');
  assert.equal(fake.writes.length, 1);
});

test('household subscriptions update existing page data and can all unsubscribe', async () => {
  const fake = mockFirestore();
  const events = [];
  const saved = storage();
  saved.setItem('remindRoomieEventRemovals:home:alice', JSON.stringify(['local-only']));
  const window = { householdData: { calendar: {} }, localStorage: saved, dispatchEvent: event => events.push(event.type) };
  const api = await loadModule('firebase-household.js', fake.sdk, { window, CustomEvent: class { constructor(type) { this.type = type; } } });
  const errors = [];
  const cloud = api.createHouseholdCloud('home', { uid: 'alice' }, e => errors.push(e));
  fake.listeners[0].next({ docs: [{ id: 'one', data: () => ({ title: 'Trash', completed: true }) }] });
  assert.equal(cloud.tasks[0].status, 'completed');
  assert.equal(window.householdData.tasks.length, 1);
  fake.listeners[1].next({ docs: [{ id: 'meeting', data: () => ({ title: 'Meeting', addedBy: 'Alice' }) }] });
  assert.equal(window.householdData.calendar.shared[0].owner, 'Alice');
  fake.listeners[2].next({ docs: [{ id: 'alice', data: () => ({ displayName: 'Alice' }) }] });
  assert.equal(cloud.members[0].role, 'You');
  fake.listeners[3].next({ docs: [{ id: 'meeting', data: () => ({ householdId: 'home', eventId: 'meeting' }) }] });
  assert.deepEqual(Array.from(cloud.removedEventIds), ['meeting', 'local-only']);
  fake.listeners[0].error('offline');
  assert.deepEqual(errors, ['offline']);
  assert.deepEqual(events, ['roomie:tasks-updated', 'roomie:events-updated', 'roomie:members-updated', 'roomie:events-updated']);
  cloud.stop.forEach(stop => stop());
  assert.equal(fake.stopped(), 4);
});

test('participants, including creators, can persist removal; nonparticipants cannot', async () => {
  const fake = mockFirestore();
  const saved = storage();
  const window = { householdData: {}, localStorage: saved, dispatchEvent() {} };
  const api = await loadModule('firebase-household.js', fake.sdk, {
    window, CustomEvent: class { constructor(type) { this.type = type; } }
  });
  const cloud = api.createHouseholdCloud('home', { uid: 'bob' }, () => {});
  cloud.members = [{ id: 'bob', name: 'Bob' }, { id: 'alice', name: 'Alice' }];
  cloud.events = [
    { id: 'shared', createdBy: 'alice', scope: 'shared', attendees: ['bob'] },
    { id: 'personal', createdBy: 'alice', scope: 'personal', attendees: ['bob'] },
    { id: 'personal-owner', createdBy: 'bob', scope: 'personal', attendees: ['bob'] },
    { id: 'not-invited', createdBy: 'alice', scope: 'shared', attendees: ['alice'] },
    { id: 'owned', createdBy: 'bob', scope: 'shared', attendees: ['bob'] }
  ];

  await cloud.removeSelfFromEvent('shared');
  await cloud.removeSelfFromEvent('personal');
  await cloud.removeSelfFromEvent('owned');
  assert.deepEqual(Array.from(cloud.removedEventIds), ['shared', 'personal', 'owned']);
  assert.deepEqual(JSON.parse(saved.getItem('remindRoomieEventRemovals:home:bob')), ['personal']);
  assert.equal(fake.stored.get('users/bob/eventRemovals/shared').eventId, 'shared');
  assert.equal(fake.stored.get('users/bob/eventRemovals/owned').eventId, 'owned');
  await assert.rejects(cloud.removeSelfFromEvent('not-invited'), /not a participant/);
  const reloadedCloud = api.createHouseholdCloud('home', { uid: 'bob' }, () => {});
  assert.deepEqual(Array.from(reloadedCloud.removedEventIds), ['personal']);
  fake.listeners.at(-1).next({ docs: [
    { id: 'shared', data: () => ({ householdId: 'home', eventId: 'shared' }) },
    { id: 'owned', data: () => ({ householdId: 'home', eventId: 'owned' }) }
  ] });
  assert.deepEqual(Array.from(reloadedCloud.removedEventIds), ['shared', 'owned', 'personal']);
  reloadedCloud.stop.forEach(stop => stop());
});

test('legacy import keeps decisions, edits and personal privacy; retry does not overwrite cloud changes', async () => {
  const fake = mockFirestore();
  const api = await loadModule('legacy-import.js', fake.sdk);
  const saved = storage({
    remindRoomieTasks: [{ id: 'old', title: 'Trash', memberIds: ['demo-id'], date: '2026-11-09' }],
    remindRoomieTaskDecisions: { old: { status: 'accepted', date: '2026-11-10' } },
    remindRoomieCalendarEvents: [
      { id: 'private', title: 'Dentist', scope: 'personal' },
      { id: 'shared', title: 'Dinner', scope: 'shared' },
      { id: 'deleted', title: 'Deleted', scope: 'shared' }
    ],
    remindRoomieCalendarEdits: { shared: { title: 'Updated dinner' } },
    remindRoomieDeletedEvents: ['deleted']
  });
  const original = saved.getItem('remindRoomieTasks');
  const cloud = { user: { uid: 'alice' }, householdId: 'home' };
  await api.importLegacyData(cloud, saved);
  const task = fake.writes.find(w => w.ref.includes('/tasks/')).data;
  assert.equal(task.status, 'accepted');
  assert.equal(task.date, '2026-11-10');
  assert.equal(task.memberIds, undefined);
  const shared = fake.writes.filter(w => w.ref.includes('/events/'));
  assert.equal(shared.length, 1);
  assert.equal(shared[0].data.title, 'Updated dinner');
  assert.equal(shared[0].data.createdBy, 'alice');
  assert.equal(JSON.parse(saved.getItem('remindRoomieCalendarEvents:alice'))[0].title, 'Dentist');
  assert.equal(saved.getItem('remindRoomieCalendarEvents:bob'), null);
  assert.equal(saved.getItem('remindRoomieTasks'), original);
  const writeCount = fake.writes.length;
  await api.importLegacyData(cloud, saved);
  assert.equal(fake.writes.length, writeCount);
});

test('invalid legacy data is rejected before writes', async () => {
  const fake = mockFirestore();
  const api = await loadModule('legacy-import.js', fake.sdk);
  await assert.rejects(api.importLegacyData({ user: { uid: 'alice' }, householdId: 'home' }, storage({ remindRoomieTasks: {} })), /invalid format/);
  assert.equal(fake.writes.length, 0);
});

// Small DOM harness for behavior checks of the existing classic page script.
class Element {
  constructor(tag = 'div') {
    this.tag = tag; this.children = []; this.listeners = {}; this.style = { setProperty() {} }; this.dataset = {};
    this.hidden = false; this.value = ''; this.classList = { add() {}, remove() {}, toggle() {} };
  }
  append(...items) { this.children.push(...items); }
  prepend(...items) { this.children.unshift(...items); }
  replaceChildren(...items) { this.children = items; }
  setAttribute() {}
  addEventListener(type, fn) {
    const previous = this.listeners[type];
    this.listeners[type] = previous ? async event => { await previous(event); return fn(event); } : fn;
  }
  focus() {}
  reset() {}
  querySelectorAll(selector) {
    const descendants = this.children.flatMap(item => [item, ...item.querySelectorAll('*')]);
    if (selector === '*') return descendants;
    return descendants.filter(item => item.tag === 'input' && (!selector.includes(':checked') || item.checked));
  }
}

async function loadPage(page, cloud, saved = storage(), options = {}) {
  const html = fs.readFileSync(path.resolve(__dirname, `../Remind_Roomie/${page}.html`), 'utf8');
  const elements = new Map([...html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)].map(match => {
    const element = new Element();
    element.hidden = /\bhidden\b/.test(match[0]);
    return [match[1], element];
  }));
  const listeners = {};
  const document = {
    getElementById: id => elements.get(id) || null,
    createElement: tag => new Element(tag),
    addEventListener: (type, fn) => listeners[type] = fn,
    body: new Element(),
    querySelectorAll: () => []
  };
  const window = { roomieHouseholdReady: options.missingReady ? undefined : options.ready || Promise.resolve(), roomieCloud: cloud,
    location: { search: options.search || '' },
    addEventListener: (type, fn) => listeners[type] = fn, scrollTo() {} };
  const householdData = {
    user: { name: 'Alice', initials: 'A' }, family: [{ id: 'alice', name: 'Alice' }], tasks: cloud?.tasks || [],
    calendar: { personal: [], housemates: [], shared: [] }
  };
  const context = vm.createContext({
    window, document, householdData, localStorage: saved, console: options.console || console, setTimeout, clearTimeout,
    Option: class extends Element { constructor(text, value) { super('option'); this.textContent = text; this.value = value; } },
    URLSearchParams
  });
  vm.runInContext(fs.readFileSync(path.join(jsRoot, 'form-controls.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(jsRoot, 'script.js'), 'utf8'), context,
    { importModuleDynamically: options.importFirebase });
  const initialized = listeners.DOMContentLoaded();
  if (!options.deferInitialization) await initialized;
  return { elements, listeners, householdData, window, initialized, document };
}

test('task page renders one card per cloud task and recognizes UID assignees', async () => {
  const cloud = { user: { uid: 'alice' }, members: [{ id: 'alice', name: 'Alice' }],
    tasks: [{ id: 'task', title: 'Trash', assignedTo: 'Old name', memberIds: ['alice'], status: 'requested', _remote: true }] };
  const page = await loadPage('tasks', cloud);
  assert.equal(page.elements.get('allTasks').children.length, 1);
  assert.equal(page.elements.get('allTasks').hidden, true);
  page.elements.get('toggleAllTasks').listeners.click();
  assert.equal(page.elements.get('allTasks').hidden, false);
  page.elements.get('toggleAllTasks').listeners.click();
  assert.equal(page.elements.get('allTasks').hidden, true);
  assert.ok(page.elements.get('taskRequests').children[0].className.includes('task-request-card'));
  const request = page.elements.get('taskRequests').children[0];
  const accept = request.children[3].children[0];
  await accept.listeners.click();
  const form = page.elements.get('taskRequests').children[0].children.at(-1);
  assert.equal(form.className, 'task-response-form');
  assert.equal(form.querySelectorAll('*').some(child => child.tag === 'textarea'), false);
  assert.ok(form.children.some(child => child.textContent === 'Send acceptance'));
});

test('task details can complete an accepted task assigned to the current user', async () => {
  const task = { id: 'task', title: 'Trash', assignedTo: 'Alice', memberIds: ['alice'], status: 'accepted' };
  const cloud = { user: { uid: 'alice' }, members: [{ id: 'alice', name: 'Alice' }], tasks: [task] };
  const updates = [];
  const page = await loadPage('tasks', cloud, storage(), { search: '?task=task' });
  cloud.updateTask = async (id, changes) => {
    updates.push({ id, changes });
    Object.assign(task, changes);
    page.listeners['roomie:tasks-updated']();
  };
  assert.equal(page.elements.get('taskDetailView').hidden, false);
  const detail = page.elements.get('taskDetailCard');
  const completionButton = detail.children.find(item => item.textContent === 'Mark as complete');
  assert.ok(completionButton);
  assert.ok(!detail.children.some(item => item.textContent === 'Delete task'));
  await completionButton.listeners.click();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].id, 'task');
  assert.equal(updates[0].changes.status, 'completed');
  assert.ok(detail.children.some(item => item.textContent === 'Mark as incomplete'));
  assert.ok(detail.children.some(item => item.textContent === 'Delete task'));
});

test('home progress responds to snapshots and account-scoped personal events', async () => {
  const cloud = { user: { uid: 'alice' }, members: [], tasks: [
    { id: 'one', title: 'Done', status: 'completed', assignedTo: 'Alice', date: new Date().toLocaleDateString('en-CA') },
    { id: 'two', title: 'Trash', status: 'accepted', assignedTo: 'Alice', date: new Date().toLocaleDateString('en-CA') }
  ] };
  const page = await loadPage('index', cloud, storage({ remindRoomieCalendarEvents: [{ title: 'Another account event' }] }));
  assert.equal(page.elements.get('taskProgress').textContent, '1 of 2 tasks due today completed');
  assert.equal(page.elements.get('progressPercentage').textContent, '50%');
  assert.equal(page.elements.get('homeTasks').children.length, 1);
  assert.equal(page.elements.get('homeEvents').children[0].textContent, 'No personal events this week.');
  cloud.tasks = [];
  page.listeners['roomie:tasks-updated']();
  assert.equal(page.elements.get('progressPercentage').textContent, '0%');
});

test('personal events use household persistence and retain their guest list', async () => {
  const saved = storage();
  const cloud = { user: { uid: 'alice' }, members: [], tasks: [], events: [] };
  const page = await loadPage('calendar', cloud, saved);
  let created;
  cloud.addEvent = async event => {
    created = event;
    cloud.events = [{ ...event, id: 'personal-remote', createdBy: 'alice', _remote: true }];
    page.listeners['roomie:events-updated']();
    return 'personal-remote';
  };
  const fields = page.elements;
  for (const [id, value] of Object.entries({ eventTitle: 'Dentist', eventDate: localToday(), eventTime: '10:00', eventEndTime: '11:00' })) fields.get(id).value = value;
  await fields.get('addEventForm').listeners.submit({ preventDefault() {} });
  assert.equal(created.scope, 'personal');
  assert.deepEqual(Array.from(created.attendees), ['alice']);
  assert.equal(saved.getItem('remindRoomieCalendarEvents:alice'), null);
  assert.equal(fields.get('dayEvents').children.length, 1);
});

test('event creation rejects past and invalid dates before writing, and accepts today', async () => {
  const fake = mockFirestore();
  const api = await loadModule('firebase-household.js', fake.sdk, { window: { householdData: {} } });
  const cloud = api.createHouseholdCloud('home', { uid: 'alice' }, () => {});
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);

  await assert.rejects(cloud.addEvent({ title: 'Past event', date: localDate(yesterday) }), /today or a future date/);
  await assert.rejects(cloud.addEvent({ title: 'Invalid event', date: '2099-02-31' }), /today or a future date/);
  assert.equal(fake.stored.size, 0);

  await cloud.addEvent({ title: 'Today event', date: localToday() });
  assert.equal([...fake.stored.values()][0].date, localToday());
});

test('event updates cannot move an event into the past but can preserve an existing past date', async () => {
  const fake = mockFirestore();
  const api = await loadModule('firebase-household.js', fake.sdk, { window: { householdData: {} } });
  const cloud = api.createHouseholdCloud('home', { uid: 'alice' }, () => {});
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  fake.stored.set('households/home/events/future', { date: localToday() });
  fake.stored.set('households/home/events/past', { date: '2020-11-12' });

  await assert.rejects(cloud.updateEvent('future', { date: localDate(yesterday) }), /today or a future date/);
  assert.equal(fake.writes.length, 0);

  await cloud.updateEvent('past', { title: 'Updated historical event', date: '2020-11-12' });
  assert.equal(fake.writes[0].ref, 'households/home/events/past');
  assert.equal(fake.writes[0].data.title, 'Updated historical event');
});

test('shared event create uses snapshot once and edit/delete call the cloud', async () => {
  const cloud = { user: { uid: 'alice' }, members: [], tasks: [], events: [] };
  const page = await loadPage('calendar', cloud);
  const fields = page.elements;
  page.householdData.family.push({ id: 'bob', name: 'Bob' });
  page.listeners['roomie:local-events-updated']();
  // Replace attendee options to select a shared event.
  const attendee = new Element('input'); attendee.checked = true; attendee.value = 'Bob';
  fields.get('eventAssignees').append(attendee);
  cloud.addEvent = async event => {
    cloud.events = [{ ...event, id: 'remote', createdBy: 'alice', _remote: true }];
    page.listeners['roomie:events-updated']();
    return 'remote';
  };
  for (const [id, value] of Object.entries({ eventTitle: 'Dinner', eventDate: localToday(), eventTime: '18:00', eventEndTime: '19:00' })) fields.get(id).value = value;
  await fields.get('addEventForm').listeners.submit({ preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(page.householdData.calendar.shared.length, 1);
  assert.equal(fields.get('dayEvents').children.length, 1);
  fields.get('dayEvents').children[0].listeners.click();
  let update, deleted;
  const editPerson = new Element('input'); editPerson.checked = true; editPerson.value = 'alice';
  fields.get('editAssignees').append(editPerson);
  cloud.updateEvent = async (id, changes) => { update = { id, changes }; };
  cloud.deleteEvent = async id => { deleted = id; };
  for (const [id, value] of Object.entries({ editTitle: 'Dinner updated', editDate: localToday(), editTime: '18:30', editEndTime: '19:30' })) fields.get(id).value = value;
  await fields.get('editEventForm').listeners.submit({ preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(update.id, 'remote');
  assert.equal(update.changes.title, 'Dinner updated');
  const actions = fields.get('eventHero').children[0].children[1];
  actions.children[1].listeners.click();
  await fields.get('confirmDelete').listeners.click();
  assert.equal(deleted, 'remote');
});

test('login retries profile failures and recovers an account missing its Firestore profile', async () => {
  const fake = mockFirestore();
  const elements = new Map();
  const listeners = {};
  const document = { getElementById: id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  }, addEventListener: (type, callback) => listeners[type] = callback };
  let authChanged;
  const user = { uid: 'alice', email: 'alice@example.com', displayName: 'Alice' };
  const originalGet = fake.sdk.getDoc;
  let fail = true;
  fake.sdk.getDoc = async ref => { if (fail) throw new Error('offline'); return originalGet(ref); };
  await loadModule('auth-page.js', fake.sdk, { document, window: { location: { replace() {} } }, authSdk: {
    onAuthStateChanged: (_auth, callback) => authChanged = callback,
    signInWithEmailAndPassword: async () => ({ user }),
    signOut: async () => {},
    createUserWithEmailAndPassword() {}, updateProfile() {}
  } });
  listeners.DOMContentLoaded();
  authChanged(user);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements.get('authMessage').textContent, 'offline');
  fail = false;
  await elements.get('loginForm').listeners.submit({ preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(fake.stored.get('users/alice').displayName, 'Alice');
  assert.equal(elements.get('householdSetup').hidden, false);
  assert.equal(elements.get('authForms').hidden, true);
  authChanged(null);
  assert.equal(elements.get('householdSetup').hidden, true);
});

test('protected pages release listeners on sign-out and when household membership is removed', async () => {
  const fake = mockFirestore();
  fake.stored.set('users/alice', { displayName: 'Alice', householdId: 'home' });
  fake.stored.set('households/home', { name: 'Home', createdBy: 'alice' });
  const elements = new Map(['accountName', 'signOutButton'].map(id => [id, new Element()]));
  const window = { householdData: {}, location: { replace: url => window.redirect = url }, addEventListener() {} };
  let authChanged;
  await loadModule('firebase-app.js', fake.sdk, {
    window, localStorage: storage(),
    document: { getElementById: id => elements.get(id), createElement: () => new Element(), body: new Element() },
    authSdk: {
      onAuthStateChanged: (_auth, callback) => authChanged = callback,
      signOut: async () => authChanged(null),
      createUserWithEmailAndPassword() {}, updateProfile: async () => {}
    }
  });
  await authChanged({ uid: 'alice' });
  const cloud = await window.roomieHouseholdReady;
  assert.equal(cloud.householdId, 'home');
  assert.equal(cloud.headId, 'alice');
  assert.equal(window.householdData.user.name, 'Alice');
  assert.equal(elements.get('accountName').textContent, 'Alice');
  assert.equal(fake.listeners.length, 5);
  await elements.get('signOutButton').listeners.click();
  assert.equal(window.redirect, 'login.html');
  assert.equal(window.roomieCloud, null);
  assert.equal(fake.stopped(), 5);
  window.redirect = null;
  await authChanged({ uid: 'alice' });
  const profileListener = fake.listeners.at(-1);
  assert.equal(profileListener.ref, 'users/alice');
  const removed = { data: () => ({ householdId: null }) };
  profileListener.next({ ...removed, metadata: { fromCache: true } });
  assert.equal(window.redirect, null);
  profileListener.next({ ...removed, metadata: { fromCache: false } });
  assert.equal(window.redirect, 'login.html');
  assert.equal(window.roomieCloud, null);
  assert.equal(fake.stopped(), 10);
});

test('household removal batches only membership clearing and an invitation cutoff', async () => {
  const fake = mockFirestore();
  const api = await loadModule('firebase-household.js', fake.sdk, { window: { householdData: {} } });
  const cloud = api.createHouseholdCloud('home', { uid: 'alice' }, () => {}, 'alice');
  await cloud.removeMember('bob');
  assert.equal(fake.writes.length, 2);
  assert.equal(JSON.stringify(fake.writes[0]), JSON.stringify({
    ref: 'users/bob', data: { householdId: null, invitationId: 'DELETE_FIELD' }
  }));
  assert.equal(JSON.stringify(fake.writes[1]), JSON.stringify({
    ref: 'users/bob/householdRemovals/home', data: { removedAt: 'SERVER_TIMESTAMP' }
  }));
});

test('protected page reports a failed household fetch without redirecting in a loop', async () => {
  const fake = mockFirestore();
  fake.sdk.getDoc = async () => { throw new Error('offline'); };
  let authChanged;
  const body = new Element();
  const window = { location: { replace() { throw new Error('unexpected redirect'); } }, addEventListener() {} };
  await loadModule('firebase-app.js', fake.sdk, {
    window, console: { error() {} },
    document: { getElementById: id => id === 'signOutButton' ? new Element() : null, createElement: () => new Element(), body },
    authSdk: {
      onAuthStateChanged: (_auth, callback) => authChanged = callback,
      signOut() {}, createUserWithEmailAndPassword() {}, updateProfile() {}
    }
  });
  await authChanged({ uid: 'alice' });
  assert.equal(await window.roomieHouseholdReady, null);
  assert.match(body.children[0].textContent, /could not be synchronized/);
});

test('Assign task opens and cancels while household loading is pending', async () => {
  let ready;
  const pending = new Promise(resolve => ready = resolve);
  const page = await loadPage('tasks', null, storage(), { ready: pending, deferInitialization: true });
  const fields = page.elements;
  assert.equal(fields.get('addTaskForm').hidden, true);
  fields.get('openAddTask').listeners.click();
  assert.equal(fields.get('addTaskForm').hidden, false);
  let prevented = false;
  await fields.get('addTaskForm').listeners.submit({ preventDefault() { prevented = true; }, stopImmediatePropagation() {} });
  assert.equal(prevented, true);
  assert.match(fields.get('newTaskMessage').textContent, /still loading/);
  fields.get('cancelAddTask').listeners.click();
  assert.equal(fields.get('addTaskForm').hidden, true);
  page.window.roomieCloud = { user: { uid: 'alice' }, members: [], tasks: [] };
  ready();
  await page.initialized;
  fields.get('openAddTask').listeners.click();
  fields.get('newTaskTitle').value = 'Wash dishes';
  let task;
  page.window.roomieCloud.addTask = async (...args) => task = args;
  await fields.get('addTaskForm').listeners.submit({ preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(task[0], 'Wash dishes');
  assert.equal(task[1], 'Alice');
  assert.equal(fields.get('addTaskForm').hidden, true);
});

test('Invite member opens during loading and displays an invitation after saving', async () => {
  let ready;
  const pending = new Promise(resolve => ready = resolve);
  const page = await loadPage('family', null, storage(), { ready: pending, deferInitialization: true });
  const fields = page.elements;
  assert.equal(fields.get('memberForm').hidden, true);
  fields.get('addMemberButton').listeners.click();
  assert.equal(fields.get('memberForm').hidden, false);
  await fields.get('memberForm').listeners.submit({ preventDefault() {}, stopImmediatePropagation() {} });
  assert.match(fields.get('familyMessage').textContent, /still loading/);
  fields.get('cancelAddMember').listeners.click();
  assert.equal(fields.get('memberForm').hidden, true);
  page.window.roomieCloud = { user: { uid: 'alice' }, householdId: 'home', members: [], tasks: [],
    createInvitation: async email => { assert.equal(email, 'bob@example.com'); return 'INVITE-CODE'; } };
  ready();
  await page.initialized;
  fields.get('addMemberButton').listeners.click();
  fields.get('memberEmail').value = 'bob@example.com';
  await fields.get('memberForm').listeners.submit({ preventDefault() {}, stopImmediatePropagation() {} });
  assert.equal(fields.get('memberForm').hidden, true);
  assert.equal(fields.get('familyMessage').hidden, false);
  assert.match(fields.get('familyMessage').textContent, /home.*INVITE-CODE/);
  // The visible result must live outside the form that is hidden on success.
  const html = fs.readFileSync(path.resolve(__dirname, '../Remind_Roomie/family.html'), 'utf8');
  assert.ok(html.indexOf('id="familyMessage"') > html.indexOf('</form>'));
});

test('form controls remain usable after household loading fails; submits explain the failure', async () => {
  for (const [pageName, triggerId, formId, messageId] of [
    ['tasks', 'openAddTask', 'addTaskForm', 'newTaskMessage'],
    ['family', 'addMemberButton', 'memberForm', 'familyMessage']
  ]) {
    const page = await loadPage(pageName, null);
    page.elements.get(triggerId).listeners.click();
    assert.equal(page.elements.get(formId).hidden, false);
    await page.elements.get(formId).listeners.submit({ preventDefault() {}, stopImmediatePropagation() {} });
    assert.match(page.elements.get(messageId).textContent, /could not be loaded/);
  }
});

test('a blocked Firebase module reports an error without disabling the Assign task button', async () => {
  const page = await loadPage('tasks', null, storage(), { missingReady: true, console: { error() {} },
    importFirebase: async () => { throw new Error('SDK network request failed'); } });
  assert.match(page.document.body.children[0].textContent, /Could not load Firebase/);
  page.elements.get('openAddTask').listeners.click();
  assert.equal(page.elements.get('addTaskForm').hidden, false);
});

test('account calendar migration applies edits/deletions and retries without overwriting cloud edits', async () => {
  const fake = mockFirestore();
  const api = await loadModule('legacy-import.js', fake.sdk);
  const initial = {
    'remindRoomieCalendarEvents:alice': [
      {id:'one',title:'Dentist',scope:'personal',attendees:['alice']},
      {id:'gone',title:'Deleted',scope:'personal'}
    ],
    'remindRoomieCalendarEdits:alice': {one:{title:'Edited dentist'}},
    'remindRoomieDeletedEvents:alice': ['gone']
  };
  const saved = storage(initial);
  const cloud = {user:{uid:'alice'},householdId:'home'};
  await api.syncAccountCalendar(cloud, saved);
  const ref = 'households/home/events/browser-alice-one';
  assert.equal(fake.stored.get(ref).title, 'Edited dentist');
  assert.equal(fake.stored.get(ref).createdBy, 'alice');
  assert.equal(fake.stored.has('households/home/events/browser-alice-gone'), false);
  assert.equal(saved.getItem('remindRoomieCalendarEvents:alice'), '[]');
  fake.stored.get(ref).title = 'Cloud edit';
  await api.syncAccountCalendar(cloud, storage(initial));
  assert.equal(fake.stored.get(ref).title, 'Cloud edit');
});

test('failed calendar migration keeps its browser source for retry', async () => {
  const fake = mockFirestore();
  fake.sdk.runTransaction = async () => { throw new Error('Offline'); };
  const api = await loadModule('legacy-import.js', fake.sdk);
  const saved = storage({'remindRoomieCalendarEvents:alice': [{id:'one',title:'Dentist'}]});
  const before = saved.getItem('remindRoomieCalendarEvents:alice');
  await assert.rejects(api.syncAccountCalendar({user:{uid:'alice'},householdId:'home'}, saved), /Offline/);
  assert.equal(saved.getItem('remindRoomieCalendarEvents:alice'), before);
});
