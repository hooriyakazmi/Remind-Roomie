import { auth, db } from "./firebase-config.js";
import {
  addDoc,
  collection,
  deleteDoc,
  deleteField,
  doc,
  documentId,
  getDoc,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  startAfter,
  updateDoc,
  where,
  writeBatch
} from "https://www.gstatic.com/firebasejs/12.5.0/firebase-firestore.js";
import { createUserWithEmailAndPassword, updateProfile } from "https://www.gstatic.com/firebasejs/12.5.0/firebase-auth.js";
import { addTask, completeTask, deleteTask, editCreatedTask, listenToTasks, taskCreatorId, updateTask, respondToTask } from "./firebase-tasks.js";

// Create the required profile only after Firebase Authentication creates the account.
export async function signUp(email, password, displayName) {
  const credential = await createUserWithEmailAndPassword(auth, email, password);
  await updateProfile(credential.user, { displayName });
  await setDoc(doc(db, "users", credential.user.uid), {
    email: credential.user.email,
    displayName,
    householdId: null
  });
  return credential.user;
}

// Create a household and attach its creator in a single rules-checked batch.
export async function createHousehold(user, name) {
  if (!name.trim()) throw new Error("Enter a household name.");
  const householdRef = doc(collection(db, "households"));
  const batch = writeBatch(db);
  batch.set(householdRef, {
    name,
    createdBy: user.uid,
    createdAt: serverTimestamp()
  });
  batch.update(doc(db, "users", user.uid), { householdId: householdRef.id });
  await batch.commit();
  return householdRef.id;
}

// Invitations are high-entropy, email-bound, and redeemable once by Firestore rules.
export async function createHouseholdInvitation(householdId, invitedEmail) {
  const email = invitedEmail.trim().toLowerCase();
  const code = crypto.randomUUID().replaceAll("-", "").toUpperCase();
  await setDoc(doc(db, "households", householdId, "invitations", code), {
    householdId,
    email,
    status: "pending",
    createdBy: auth.currentUser.uid,
    createdAt: serverTimestamp()
  });
  return code;
}

// Redeem a household-scoped code without exposing invitation listings to other users.
export async function joinHousehold(householdId, code, user) {
  const normalizedCode = code.trim().toUpperCase();
  const invitationRef = doc(db, "households", householdId, "invitations", normalizedCode);
  const invitationSnapshot = await getDoc(invitationRef);
  if (!invitationSnapshot.exists() || invitationSnapshot.data().email !== user.email?.toLowerCase()) {
    throw new Error("That invitation is invalid or was issued to a different email address.");
  }

  const batch = writeBatch(db);
  batch.update(invitationRef, {
    status: "accepted",
    acceptedBy: user.uid,
    acceptedAt: serverTimestamp()
  });
  batch.update(doc(db, "users", user.uid), {
    householdId,
    invitationId: normalizedCode
  });
  await batch.commit();
}

async function removeHouseholdMember(householdId, memberId) {
  const batch = writeBatch(db);
  batch.update(doc(db, "users", memberId), {
    householdId: null,
    invitationId: deleteField()
  });
  batch.set(doc(db, "users", memberId, "householdRemovals", householdId), {
    removedAt: serverTimestamp()
  });
  await batch.commit();
}

// Firestore is the app's source of truth. Keep former names for records created
// before account IDs were stored, without rewriting anyone else's shared events.
export async function updateMyProfile(user, changes) {
  const next = { ...changes };
  if (Object.hasOwn(next, "displayName")) {
    if (typeof next.displayName !== "string" || !next.displayName.trim() || next.displayName.trim().length > 60) {
      throw new Error("Enter a name between 1 and 60 characters.");
    }
    next.displayName = next.displayName.trim();
    await runTransaction(db, async transaction => {
      const ref = doc(db, "users", user.uid);
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists()) throw new Error("Your account profile could not be found.");
      const profile = snapshot.data();
      const update = { ...next };
      if (profile.displayName !== next.displayName) {
        update.previousNames = [...(profile.previousNames || []), profile.displayName];
      }
      transaction.update(ref, update);
    });
    // A separate Auth failure must not undo or misreport a saved Firestore name.
    try {
      await updateProfile(user, { displayName: next.displayName });
    } catch (error) {
      console.warn("Name saved; Firebase Auth profile will synchronize on the next page load.", error);
    }
  } else {
    await updateDoc(doc(db, "users", user.uid), next);
  }
}

// Each member's color: their saved color, or a default from the palette. Members without
// a saved color are handled in account-ID order, so each gets a color nobody else has.
// Every page computes the same result, so two people never share a color.
function resolveColors(members) {
  const palette = window.householdData?.colorPalette || [];
  const taken = new Set(members.map(member => member.color).filter(Boolean));
  const resolved = new Map(members.map(member => [member.id, member.color || ""]));

  [...members]
    .filter(member => !member.color)
    .sort((a, b) => a.id.localeCompare(b.id))
    .forEach(member => {
      const pick = palette.find(item => !taken.has(item.color));
      if (!pick) return;
      resolved.set(member.id, pick.color);
      taken.add(pick.color);
    });

  return resolved;
}

// Save the default for the signed-in user once, if they don't have a color yet.
function assignDefaultColor(members, user) {
  const me = members.find(member => member.id === user.uid);
  if (!me || me.color) return;

  const color = resolveColors(members).get(user.uid);
  if (!color) return;

  updateDoc(doc(db, "users", user.uid), { color }).catch(error => {
    console.error("Could not assign a default color.", error);
  });
}

// Share only member profiles with people whose profile already belongs to this household.
export function listenToHouseholdMembers(householdId, callback, onError) {
  const membersQuery = query(
    collection(db, "users"),
    where("householdId", "==", householdId)
  );
  return onSnapshot(membersQuery, snapshot => {
    callback(snapshot.docs.map(item => ({ ...item.data(), id: item.id })), snapshot.metadata?.fromCache);
  }, onError);
}

// All household calendar writes stay inside the authenticated household's Firestore path.
export function listenToEvents(householdId, callback, onError) {
  return onSnapshot(
    collection(db, "households", householdId, "events"),
    snapshot => callback(snapshot.docs.map(item => ({ ...item.data(), id: item.id, _remote: true }))),
    onError
  );
}

function listenToEventRemovals(userId, householdId, callback, onError) {
  return onSnapshot(collection(db, "users", userId, "eventRemovals"), snapshot => {
    const eventIds = snapshot.docs
      .map(item => item.data())
      .filter(item => item.householdId === householdId && typeof item.eventId === "string")
      .map(item => item.eventId);
    callback(eventIds);
  }, onError);
}

function isTodayOrFutureDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return false;
  const now = new Date();
  const today = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  return value >= today;
}

export async function addHouseholdEvent(householdId, event) {
  if (!isTodayOrFutureDate(event.date)) throw new Error("Choose today or a future date.");
  const eventRef = doc(collection(db, "households", householdId, "events"));
  const { id, ...eventData } = event;
  await setDoc(eventRef, {
    ...eventData,
    createdBy: auth.currentUser.uid,
    createdAt: serverTimestamp()
  });
  return eventRef.id;
}

export async function updateHouseholdEvent(householdId, eventId, changes) {
  const eventRef = doc(db, "households", householdId, "events", eventId);
  if (Object.hasOwn(changes, "date") && !isTodayOrFutureDate(changes.date)) {
    const snapshot = await getDoc(eventRef);
    if (!snapshot.exists() || snapshot.data().date !== changes.date) {
      throw new Error("Choose today or a future date.");
    }
  }
  await updateDoc(eventRef, changes);
}

export async function deleteHouseholdEvent(householdId, eventId) {
  await deleteDoc(doc(db, "households", householdId, "events", eventId));
}

// Provide the existing pages a small integration surface instead of replacing their renderers.
export function createHouseholdCloud(householdId, user, onError, headId) {
  const eventRemovalStorageKey = `remindRoomieEventRemovals:${householdId}:${user.uid}`;
  const readRemovedEventIds = () => {
    const saved = window.localStorage?.getItem(eventRemovalStorageKey);
    if (!saved) return [];
    const ids = JSON.parse(saved);
    if (!Array.isArray(ids) || ids.some(id => typeof id !== "string")) {
      throw new Error("Saved event removals are invalid.");
    }
    return ids;
  };
  const cloud = {
    householdId, headId, user, tasks: [], events: [], tasksLoaded: false, eventsLoaded: false,
    removedEventIds: readRemovedEventIds(), members: [], reportError: onError
  };
  cloud.createInvitation = email => createHouseholdInvitation(householdId, email);
  cloud.removeMember = memberId => removeHouseholdMember(householdId, memberId);
  cloud.addTask = (title, assignedTo, dueDate, details) =>
    addTask(householdId, title, assignedTo, dueDate, { ...details, assignedById: user.uid });
  cloud.updateTask = (taskId, changes) => changes.status === "completed"
    ? completeTask(householdId, taskId, user, cloud.members)
    : updateTask(householdId, taskId, changes);
  cloud.isTaskCreator = task => taskCreatorId(task, cloud.members) === user.uid;
  cloud.editCreatedTask = (taskId, changes) => editCreatedTask(householdId, taskId, user, cloud.members, changes);
  cloud.deleteTask = taskId => deleteTask(householdId, taskId, user, cloud.members);
  cloud.respondToTask = (taskId, response) => respondToTask(householdId, taskId, user, cloud.members, response);
  cloud.addEvent = event => addHouseholdEvent(householdId, event);
  cloud.removeSelfFromEvent = async eventId => {
    let event = cloud.events.find(item => item.id === eventId);
    if (!event) {
      const snapshot = await getDoc(doc(db, "households", householdId, "events", eventId));
      if (!snapshot.exists()) throw new Error("This event is no longer available.");
      event = snapshot.data();
    }
    const attendees = Array.isArray(event.attendees) ? event.attendees : [];
    const member = cloud.members.find(item => item.id === user.uid);
    const isAttendee = attendees.some(value =>
      value === user.uid || value === member?.name || member?.previousNames?.includes(value)
    );
    if (!isAttendee && (attendees.length || event.scope === "personal")) {
      throw new Error("You are not a participant in this event.");
    }
    const id = String(eventId);
    if (cloud.removedEventIds.includes(id)) return;
    if (event.scope === "personal") {
      const removedEventIds = readRemovedEventIds();
      if (!removedEventIds.includes(id)) removedEventIds.push(id);
      window.localStorage.setItem(eventRemovalStorageKey, JSON.stringify(removedEventIds));
      cloud.removedEventIds = [...new Set([...cloud.removedEventIds, ...removedEventIds])];
      return;
    }
    await setDoc(doc(db, "users", user.uid, "eventRemovals", id), {
      householdId,
      eventId: id,
      removedAt: serverTimestamp()
    });
    cloud.removedEventIds.push(id);
  };
  cloud.updateEvent = (eventId, changes) => updateHouseholdEvent(householdId, eventId, changes);
  cloud.deleteEvent = eventId => deleteHouseholdEvent(householdId, eventId);
  cloud.updateProfile = changes => updateMyProfile(user, changes);
  const inbox = ["households", householdId, "notificationInboxes", user.uid, "items"];
  cloud.watchNotifications = (count, callback, onInboxError) => onSnapshot(
    query(collection(db, ...inbox), orderBy("createdAt", "desc"), limit(count)),
    snapshot => callback(snapshot.docs.map(item => ({ ...item.data(), id: item.id }))),
    onInboxError
  );
  cloud.markNotificationsRead = async ids => {
    const batch = writeBatch(db);
    ids.forEach(id => batch.update(doc(db, ...inbox, id), { read: true }));
    await batch.commit();
  };
  const chats = collection(db, "households", householdId, "chats");
  const messageCollection = chatId => chatId
    ? collection(db, "households", householdId, "chats", chatId, "messages")
    : collection(db, "households", householdId, "messages");
  cloud.watchChats = (callback, onChatError) => onSnapshot(
    query(chats, where("memberIds", "array-contains", user.uid)),
    snapshot => callback(snapshot.docs.map(chat => ({ ...chat.data(), id: chat.id }))),
    onChatError
  );
  cloud.createChat = async (type, recipients, title = "") => {
    const memberIds = [...new Set([user.uid, ...recipients])].sort();
    const details = { type, memberIds, createdBy: user.uid, createdAt: serverTimestamp() };
    if (type === "group") {
      const name = title.trim();
      if (!name || name.length > 60 || memberIds.length < 3 || memberIds.length > 10) {
        throw new Error("Give your group a name and choose 2 to 9 other members.");
      }
      const ref = await addDoc(chats, { ...details, name });
      return { ...details, name, id: ref.id };
    }
    if (type !== "direct" || memberIds.length !== 2) {
      throw new Error("Choose one member to message.");
    }
    const [first, second] = memberIds;
    const id = `dm_${Array.from(first).length}_${first}${second}`;
    const ref = doc(db, "households", householdId, "chats", id);
    try {
      await setDoc(ref, details);
      return { ...details, id };
    } catch (error) {
      if (error.code !== "permission-denied") throw error;
      // If both people start the same chat, the first create wins.
      const existing = await getDoc(ref);
      if (!existing.exists()) throw error;
      return { ...existing.data(), id };
    }
  };
  cloud.watchMessages = (chatId, count, callback, onMessageError) => {
    const messages = messageCollection(chatId);
    const recent = query(messages, orderBy("createdAt", "desc"), limit(count));
    return onSnapshot(recent, snapshot => {
      callback(snapshot.docs.map(message => ({ ...message.data(), id: message.id })).reverse());
    }, onMessageError);
  };
  const readPath = ["households", householdId, "messageReaders", user.uid, "conversations"];
  const readKey = chatId => chatId === null ? "household" : `chat:${chatId}`;
  cloud.markMessagesRead = (chatId, { createdAt, id: messageId }) => runTransaction(db, async transaction => {
    const ref = doc(db, ...readPath, readKey(chatId));
    const previous = (await transaction.get(ref)).data();
    if (!previous || previous.createdAt < createdAt
      || (previous.createdAt.isEqual(createdAt) && previous.messageId < messageId)) {
      transaction.set(ref, { createdAt, messageId });
    }
  });
  cloud.watchUnreadMessages = (callback, onUnreadError) => {
    const active = new Map();
    let positions;
    let conversations = [{ id: null, type: "household" }];

    function publish() {
      callback(conversations.flatMap(chat => {
        const count = active.get(chat.id)?.count;
        return count ? [{ ...chat, count }] : [];
      }));
    }

    function sync() {
      if (!positions) return;
      const ids = new Set(conversations.map(chat => chat.id));
      for (const [id, entry] of active) {
        if (ids.has(id)) continue;
        entry.stop();
        active.delete(id);
      }
      for (const id of ids) {
        const position = positions.get(readKey(id));
        const previous = active.get(id);
        if (previous && previous.position?.messageId === position?.messageId
          && (!position || previous.position.createdAt.isEqual(position.createdAt))) continue;
        previous?.stop();
        const entry = { position, count: previous?.count ?? 0 };
        active.set(id, entry);
        const order = [orderBy("createdAt"), orderBy(documentId())];
        if (position) order.push(startAfter(position.createdAt, position.messageId));
        entry.stop = onSnapshot(query(messageCollection(id), ...order), snapshot => {
          entry.count = snapshot.docs.filter(doc => {
            const { senderId, createdAt } = doc.data();
            return senderId !== user.uid && createdAt;
          }).length;
          publish();
        }, error => {
          entry.count = 0;
          publish();
          onUnreadError(error);
        });
      }
      publish();
    }

    const stopPositions = onSnapshot(collection(db, ...readPath), { includeMetadataChanges: true }, snapshot => {
      // A partial offline cache can omit read positions from other devices.
      if (snapshot.metadata.fromCache && !positions) return;
      positions = new Map(snapshot.docs.map(item => [item.id, item.data()]));
      sync();
    }, onUnreadError);
    const stopChats = cloud.watchChats(chats => {
      conversations = [{ id: null, type: "household" }, ...chats.filter(chat => chat.createdAt !== null)];
      sync();
    }, onUnreadError);
    return () => {
      stopChats();
      stopPositions();
      active.forEach(entry => entry.stop());
      active.clear();
    };
  };
  cloud.sendMessage = async (chatId, text) => {
    const message = text.trim();
    if (!message || message.length > 1000) {
      throw new Error("Enter a message between 1 and 1,000 characters.");
    }
    await addDoc(messageCollection(chatId), {
      senderId: user.uid,
      text: message,
      createdAt: serverTimestamp()
    });
  };

  // Resolves with the first member list, so pages don't draw before colors are known
  cloud.membersReady = new Promise(resolve => {
    cloud.markMembersReady = resolve;
  });
  cloud.stop = [
    listenToTasks(householdId, tasks => {
      cloud.tasks = tasks.map(task => ({
        ...task,
        _remote: true,
        status: task.status || (task.completed ? "completed" : "requested")
      }));
      cloud.tasksLoaded = true;
      window.householdData.tasks = cloud.tasks;
      window.dispatchEvent(new CustomEvent("roomie:tasks-updated"));
    }, onError),
    listenToEvents(householdId, events => {
      cloud.events = events;
      cloud.eventsLoaded = true;
      cloud.removedEventIds = [...new Set([...cloud.removedEventIds, ...readRemovedEventIds()])];
      window.householdData.calendar.shared = events.map(event => ({
        ...event,
        kind: event.scope === "personal" ? "personal" : "family",
        owner: event.createdBy || event.addedBy
      }));
      window.dispatchEvent(new CustomEvent("roomie:events-updated"));
    }, onError),
    listenToHouseholdMembers(householdId, (members, fromCache) => {
      // Cached data can be missing other people's colors, so only assign from server data
      if (!fromCache) assignDefaultColor(members, user);
      const palette = window.householdData?.colorPalette || [];
      const colors = resolveColors(members);
      cloud.members = members.map(member => {
        const name = member.displayName || "Roommate";
        const color = colors.get(member.id);
        return {
          id: member.id,
          name,
          previousNames: member.previousNames || [],
          role: member.id === user.uid ? "You" : "Roommate",
          initials: name.charAt(0).toUpperCase(),
          color,
          secondary: palette.find(item => item.color === color)?.secondary || ""
        };
      });
      cloud.markMembersReady();
      window.householdData.family = cloud.members;
      const me = cloud.members.find(member => member.id === user.uid);
      if (me) {
        window.householdData.user = {
          ...window.householdData.user,
          name: me.name,
          initials: me.initials
        };
      }
      window.dispatchEvent(new CustomEvent("roomie:members-updated"));
    }, error => {
      // Release waiting pages even if the member list fails, so they can show the error
      cloud.markMembersReady();
      onError(error);
    }),
    listenToEventRemovals(user.uid, householdId, eventIds => {
      cloud.removedEventIds = [...new Set([...eventIds, ...readRemovedEventIds()])];
      window.dispatchEvent(new CustomEvent("roomie:events-updated"));
    }, onError)
  ];
  return cloud;
}
