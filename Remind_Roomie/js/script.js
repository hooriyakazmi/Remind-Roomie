
document.addEventListener("DOMContentLoaded", async function () {
    window.roomieAppState = "loading";

    // True once you have declined this task, even while others still have to respond
    function declinedByMe(task) {
        return Object.values(task.responses || {})
            .some(item => item?.action === "rejected" && item.senderId === window.roomieCloud?.user?.uid);
    }

    // Start cloud loading after the local controls are ready. Dynamic import also
    // lets us report SDK-loading failures instead of leaving the page inactive.
    try {
        if (window.roomieHouseholdReady) {
            await window.roomieHouseholdReady;
        } else {
            await import("./firebase-app.js");
            await window.roomieHouseholdReady;
        }
    } catch (error) {
        console.error("Could not initialize Firebase.", error);
        let status = document.getElementById("appStatus");
        if (!status) {
            status = document.createElement("p");
            status.id = "appStatus";
            status.className = "app-status";
            status.setAttribute("role", "alert");
            document.body.prepend(status);
        }
        status.textContent = "Could not load Firebase. Serve this app over HTTP, check your connection, and reload to retry.";
    }
    // Wait for the member list so colors are drawn once, with the right values
    if (window.roomieCloud) {
        await window.roomieCloud.membersReady;
    }
    const onMessagesPage = Boolean(document.getElementById("messagesPage"));
    if (onMessagesPage) {
        const { initMessages } = await import("./messages.js");
        initMessages(window.roomieCloud);
    }
    window.roomieAppState = window.roomieCloud ? "ready" : "unavailable";
    if (!window.roomieCloud || onMessagesPage) return;

    const storageKey = key => `${key}:${window.roomieCloud.user.uid}`;

    // Identify people by account ID, so a rename doesn't detach their events or color.
    // Older events were saved with names, so names still count as a match.
    const meId = window.roomieCloud.user.uid;
    const isMe = value => value === meId || value === householdData.user.name ||
        householdData.family.find(member => member.id === meId)?.previousNames?.includes(value);
    const memberFor = value => householdData.family.find(member => member.id === value || member.name === value);
    const nameOf = value => memberFor(value)?.name || value;
    const myColor = () => memberFor(meId)?.color || "";
    const eventAddedBy = event => nameOf(event.createdBy || event.addedBy || event.owner || meId) || "Household";
    const setMemberCardColor = (element, member, fallback = "#fbe0fb") => {
        element.style.setProperty("--member-card-color", member?.secondary || fallback);
    };
    const setMemberAvatarColor = (element, member, fallback = "#f7dafa") => {
        element.style.setProperty("--member-profile-color", member?.color || fallback);
    };

    function createMemberAvatar(member, className, fallback = "?", tagName = "span", colorFallback = "#f7dafa") {
        const avatar = document.createElement(tagName);
        avatar.className = `${className} roomie-person-avatar`;
        setMemberAvatarColor(avatar, member, colorFallback);
        avatar.textContent = member?.initials || fallback;
        return avatar;
    }

    function createAttribution(name, tagName = "p") {
        const attribution = document.createElement(tagName);
        attribution.className = "item-attribution";
        attribution.textContent = `Added by ${name}`;
        return attribution;
    }

    function appendAddAllButton(container) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "assignee-add-all";
        button.textContent = "Add all";
        button.addEventListener("click", () => {
            container.querySelectorAll('input[type="checkbox"]').forEach(input => {
                input.checked = true;
            });
        });
        container.append(button);
    }

    function renderDetailRows(container, rows) {
        container.replaceChildren();
        rows.forEach(([icon, labelText, value]) => {
            const row = document.createElement("div");
            row.className = "cal-detail-row";

            const iconBox = document.createElement("span");
            iconBox.className = "cal-detail-icon";
            const iconEl = document.createElement("i");
            iconEl.className = `fa-solid ${icon}`;
            iconEl.setAttribute("aria-hidden", "true");
            iconBox.append(iconEl);

            const text = document.createElement("div");
            const labelEl = document.createElement("p");
            labelEl.className = "cal-detail-label";
            labelEl.textContent = labelText;
            const valueEl = document.createElement("p");
            valueEl.className = "cal-detail-value";
            valueEl.textContent = value;
            text.append(labelEl, valueEl);

            row.append(iconBox, text);
            container.append(row);
        });
    }

    function createDetailHeroDate(labelText, valueText) {
        const dateBox = document.createElement("div");
        dateBox.className = "cal-hero-day";

        const label = document.createElement("span");
        label.textContent = labelText;
        const value = document.createElement("strong");
        value.textContent = valueText;
        dateBox.append(label, value);
        return dateBox;
    }

    // Tasks store their creator's account ID, so the name shown follows renames
    const assignedByName = task => (task.assignedById ? nameOf(task.assignedById) : task.assignedBy) || "Household";

    function toISODate(date) {
        const month = String(date.getMonth() + 1).padStart(2, "0");
        const day = String(date.getDate()).padStart(2, "0");
        return `${date.getFullYear()}-${month}-${day}`;
    }

    function taskClockTime(task) {
        const match = String(task.time || task.dueTime || "").trim().match(/^(\d{1,2}):([0-5]\d)\s*(AM|PM)?$/i);
        if (!match) return null;
        const hours = Number(match[1]);
        const period = match[3]?.toUpperCase();
        if (period ? hours < 1 || hours > 12 : hours > 23) return null;
        return [period ? hours % 12 + (period === "PM" ? 12 : 0) : hours, Number(match[2])];
    }

    function taskDueDateTime(task, endOfDay = false) {
        const dueDate = task.date || task.dueDate;
        if (!dueDate) {
            return Number.POSITIVE_INFINITY;
        }

        const normalizedDate = String(dueDate).trim();
        const relativeDate = normalizedDate.toLowerCase();
        const date = /^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)
            ? new Date(`${normalizedDate}T00:00:00`)
            : relativeDate === "today"
                ? new Date(new Date().setHours(0, 0, 0, 0))
                : relativeDate === "tomorrow"
                    ? new Date(new Date().setHours(0, 0, 0, 0) + 24 * 60 * 60 * 1000)
                    : new Date(normalizedDate);
        if (Number.isNaN(date.getTime())) {
            return Number.POSITIVE_INFINITY;
        }

        const time = taskClockTime(task);
        if (time) {
            date.setHours(...time, 0, 0);
        } else if (endOfDay) {
            date.setHours(24, 0, 0, 0);
        }
        return date.getTime();
    }

    const sortTasksByDueDate = tasks => tasks.sort((a, b) => taskDueDateTime(a) - taskDueDateTime(b));

    function isTaskPastDue(task, today = new Date()) {
        const todayStart = new Date(today);
        todayStart.setHours(0, 0, 0, 0);
        return taskDueDateTime(task) < todayStart.getTime();
    }

    function appendTaskOverdue(container, task) {
        if (!["accepted", "requested"].includes(task.status)) return;
        const deadline = taskDueDateTime(task, true);
        if (!Number.isFinite(deadline)) return;
        const badge = document.createElement("span");
        badge.className = "status overdue";
        badge.dataset.taskDeadline = String(deadline);
        badge.textContent = "Overdue";
        badge.hidden = deadline > Date.now();
        container.append(badge);
    }

    function watchTaskDeadlines() {
        const timer = window.setInterval?.(() => {
            const now = Date.now();
            for (const badge of document.querySelectorAll("[data-task-deadline]")) {
                badge.hidden = Number(badge.dataset.taskDeadline) > now;
            }
        }, 30_000);
        if (timer !== undefined) window.roomieCloud.stop?.push(() => window.clearInterval(timer));
    }

    function formatTaskDue(task) {
        const dueDate = task.date || task.dueDate;
        if (!dueDate) {
            return "No due date";
        }

        const timeText = formatTaskDueTime(task);

        if (!task.date) {
            const dueTime = timeText ? ` · ${timeText}` : "";
            return `Due ${dueDate}${dueTime}`;
        }

        const date = new Date(`${task.date}T00:00:00`);
        const dateText = date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
        return `Due ${dateText}${timeText ? ` · ${timeText}` : ""}`;
    }

    function formatTaskDueDate(task) {
        return formatTaskDue(task).replace(/^Due /, "").split(" · ")[0];
    }

    function formatTaskDueTime(task) {
        const time = task.time || task.dueTime || "";
        const clock = taskClockTime(task);
        if (!clock) return String(time);
        return new Date(2000, 0, 1, ...clock).toLocaleTimeString("en-US", {
            hour: "numeric",
            minute: "2-digit"
        });
    }

    function displayDueDate(task) {
        const dueDate = task.date || task.dueDate;
        if (!dueDate) return "No due date";
        const date = new Date(`${dueDate}T00:00:00`);
        const dateText = Number.isNaN(date.getTime())
            ? dueDate
            : date.toLocaleDateString("en-US", { month: "long", day: "numeric" });
        const timeText = formatTaskDueTime(task);
        return `${dateText}${timeText ? ` · ${timeText}` : ""}`;
    }

    function formatEventDate(dateISO) {
        return new Date(`${dateISO}T00:00:00`).toLocaleDateString("en-US", {
            weekday: "short",
            month: "short",
            day: "numeric"
        });
    }

    function isTaskDueToday(task, today = new Date()) {
        const dueDate = task.date || task.dueDate;
        if (!dueDate) {
            return false;
        }

        const normalizedDate = String(dueDate).trim();
        const relativeDate = normalizedDate.toLowerCase();
        const todayStart = new Date(today);
        todayStart.setHours(0, 0, 0, 0);

        let date;
        if (relativeDate === "today") {
            return true;
        } else if (relativeDate === "tomorrow") {
            return false;
        } else if (/^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)) {
            date = new Date(`${normalizedDate}T00:00:00`);
        } else {
            const dateWithYear = /\b\d{4}\b/.test(normalizedDate)
                ? normalizedDate
                : `${normalizedDate} ${todayStart.getFullYear()}`;
            date = new Date(dateWithYear);
        }

        return !Number.isNaN(date.getTime()) &&
            date.getFullYear() === todayStart.getFullYear() &&
            date.getMonth() === todayStart.getMonth() &&
            date.getDate() === todayStart.getDate();
    }

    // Keep your name current everywhere it's shown, including after a change in Settings
    function refreshMyName() {
        const me = memberFor(meId);
        if (!me) return;
        householdData.user.name = me.name;
        householdData.user.initials = me.initials;
        document.getElementById("accountName") && (document.getElementById("accountName").textContent = me.name);
        document.getElementById("userName") && (document.getElementById("userName").textContent = me.name);
        document.getElementById("profileAvatar") && (document.getElementById("profileAvatar").textContent = me.initials);
    }
    window.addEventListener("roomie:members-updated", refreshMyName);
    refreshMyName();

    // Make sure the shared data file is loaded
    if (typeof householdData === "undefined") {
        console.error("householdData was not found. Check that data.js is loaded.");
        return;
    }


    // --------------------------------
    // HOME PAGE
    // --------------------------------

    const homeEvents = document.getElementById("homeEvents");

    if (homeEvents) {
        const homeTasks = document.getElementById("homeTasks");

        function initNotifications(cloud) {
            const bell = document.getElementById("notificationButton");
            const badge = document.getElementById("notificationBadge");
            const dialog = document.getElementById("notificationDialog");
            const status = document.getElementById("notificationStatus");
            const list = document.getElementById("notificationList");
            const reminders = document.getElementById("notificationReminders");
            const reminderList = document.getElementById("notificationReminderList");
            const pendingRead = new Set();
            const storagePrefix = `remindRoomieNotifications:${cloud.householdId}:${cloud.user.uid}`;
            const noticesKey = `${storagePrefix}:items`;
            const baselineKey = `${storagePrefix}:baseline`;
            const storedBaseline = Number(window.localStorage.getItem(baselineKey));
            const baseline = Number.isFinite(storedBaseline) && storedBaseline > 0 ? storedBaseline : Date.now();
            if (!Number.isFinite(storedBaseline) || storedBaseline <= 0) {
                window.localStorage.setItem(baselineKey, String(baseline));
            }
            const storedNotices = window.localStorage.getItem(noticesKey);
            let localNotices = storedNotices ? JSON.parse(storedNotices) : [];
            if (!Array.isArray(localNotices) || localNotices.some(notice =>
                !notice || typeof notice.id !== "string" || typeof notice.read !== "boolean"
            )) {
                throw new Error("Saved notifications are invalid.");
            }
            let inboxNotices = [];
            let inboxLoaded = false;
            let inboxError = "";
            const messageStops = new Map();
            let chats = new Map();

            function timestampOf(value) {
                if (typeof value === "number") return value;
                if (value instanceof Date) return value.getTime();
                if (typeof value?.toMillis === "function") return value.toMillis();
                if (typeof value?.toDate === "function") return value.toDate().getTime();
                if (typeof value?.seconds === "number") {
                    return value.seconds * 1000 + (value.nanoseconds || 0) / 1e6;
                }
                return 0;
            }

            function allNotices() {
                return [...inboxNotices, ...localNotices].sort((first, second) =>
                    timestampOf(second.createdAt) - timestampOf(first.createdAt)
                );
            }

            function saveLocalNotices() {
                window.localStorage.setItem(noticesKey, JSON.stringify(localNotices));
            }

            function observeItems(type, sourceId, items, signatureFor, createNotice) {
                const seenKey = `${storagePrefix}:seen:${type}:${sourceId}`;
                const stored = window.localStorage.getItem(seenKey);
                const parsed = stored ? JSON.parse(stored) : {};
                if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                    throw new Error("Saved notification history is invalid.");
                }
                const seen = new Map(Object.entries(parsed));
                const incoming = [];
                for (const item of items) {
                    if (item?.id == null) continue;
                    const id = String(item.id);
                    const signature = String(signatureFor(item));
                    const previous = seen.get(id);
                    if (previous === signature) continue;
                    seen.set(id, signature);
                    if (previous === undefined && timestampOf(item.createdAt) <= baseline) continue;
                    const notice = createNotice(item);
                    if (notice) {
                        incoming.push({
                            ...notice,
                            createdAt: timestampOf(item.createdAt) || Date.now(),
                            read: false
                        });
                    }
                }
                window.localStorage.setItem(seenKey, JSON.stringify(Object.fromEntries(seen)));
                if (!incoming.length) return;
                const knownNoticeIds = new Set(localNotices.map(notice => notice.id));
                localNotices.push(...incoming.filter(notice => !knownNoticeIds.has(notice.id)));
                saveLocalNotices();
                renderNotifications();
                renderReminders();
                markVisibleRead();
            }

            function assignedToMe(task) {
                if (task.memberIds?.length) return task.memberIds.includes(cloud.user.uid);
                const assignedNames = Array.isArray(task.assignedTo)
                    ? task.assignedTo
                    : String(task.assignedTo || "").split(",").map(name => name.trim());
                return assignedNames.includes(householdData.user.name) || assignedNames.includes("Household");
            }

            function invitedToEvent(event) {
                if (Array.isArray(event.attendees)) return event.attendees.some(isMe);
                return event.scope !== "personal";
            }

            function observeTasks() {
                observeItems("tasks", "household", cloud.tasks, task =>
                    assignedToMe(task) ? "assigned" : "unassigned", task => {
                    if (!assignedToMe(task)) return null;
                    const sender = task.assignedById || task.assignedBy;
                    if (isMe(sender)) return null;
                    return {
                        id: `task:${task.id}`,
                        type: "task",
                        senderId: memberFor(sender)?.id || sender,
                        title: task.title || "a task"
                    };
                });
            }

            function observeEvents() {
                observeItems("events", "household", cloud.events, event =>
                    `${invitedToEvent(event)}:${isMe(event.createdBy || event.addedBy || event.owner)}`, event => {
                    if (!invitedToEvent(event)) return null;
                    const sender = event.createdBy || event.addedBy || event.owner;
                    if (isMe(sender)) return null;
                    return {
                        id: `event:${event.id}`,
                        type: "event",
                        senderId: memberFor(sender)?.id || sender,
                        title: event.title || "an event"
                    };
                });
            }

            function chatName(chatId) {
                if (!chatId) return "Household chat";
                const chat = chats.get(chatId);
                if (!chat) return "a chat";
                if (chat.type === "direct") {
                    return chat.memberIds.filter(id => id !== cloud.user.uid)
                        .map(id => memberFor(id)?.name || "Roommate").join(", ") || "Direct message";
                }
                return chat.name || "Group chat";
            }

            function observeMessages(chatId, messages) {
                const sourceId = chatId || "household";
                observeItems("messages", sourceId, messages, message => message.senderId || "", message => {
                    if (message.senderId === cloud.user.uid) return null;
                    return {
                        id: `message:${sourceId}:${message.id}`,
                        type: "message",
                        senderId: message.senderId,
                        chatName: chatName(chatId),
                        text: message.text || ""
                    };
                });
            }

            function messageError(error) {
                console.error("Could not load received message notifications.", error);
                inboxError = "Could not load some notifications. Reload to try again.";
                renderReminders();
            }

            function syncChatWatchers(items) {
                chats = new Map(items.map(chat => [chat.id, chat]));
                for (const [id, stop] of messageStops) {
                    if (chats.has(id)) continue;
                    stop();
                    messageStops.delete(id);
                }
                for (const chat of items) {
                    if (messageStops.has(chat.id)) continue;
                    messageStops.set(chat.id, cloud.watchMessages(chat.id, 50,
                        messages => observeMessages(chat.id, messages), messageError));
                }
            }

            function renderReminders() {
                // Only tasks someone else assigned to you belong in notifications
                const assigned = sortTasksByDueDate(cloud.tasks.filter(task =>
                    assignedToMe(task) && !isMe(task.assignedById || task.assignedBy) &&
                    ["accepted", "requested"].includes(task.status) && !declinedByMe(task)
                ));
                reminders.hidden = assigned.length === 0;
                reminderList.replaceChildren(...assigned.map(task => {
                    const item = document.createElement("li");
                    const link = document.createElement("a");
                    link.href = `tasks.html?task=${encodeURIComponent(task.id)}`;
                    link.textContent = task.title;
                    const due = document.createElement("span");
                    due.className = "notification-reminder-date";
                    due.textContent = formatTaskDue(task);
                    item.append(link, due);
                    appendTaskOverdue(item, task);
                    return item;
                }));
                const notices = allNotices();
                status.textContent = inboxError || (inboxLoaded ? "No notifications yet." : "Loading notifications…");
                status.hidden = !inboxError && inboxLoaded && (assigned.length > 0 || notices.length > 0);
            }

            function renderNotifications() {
                const notices = allNotices();
                const unread = notices.filter(notice => !notice.read).length;
                badge.textContent = unread;
                badge.hidden = unread === 0;
                bell.setAttribute("aria-label", unread ? `Notifications (${unread} unread)` : "Notifications");
                list.replaceChildren(...notices.map(notice => {
                    const row = document.createElement("li");
                    const text = document.createElement("p");
                    const name = memberFor(notice.senderId)?.name || "A household member";
                    if (notice.type === "task") {
                        text.textContent = `${name} assigned you a task: “${notice.title}”.`;
                    } else if (notice.type === "event") {
                        text.textContent = `${name} invited you to an event: “${notice.title}”.`;
                    } else if (notice.type === "task-rejected") {
                        text.textContent = `${name} declined “${notice.title}”.`;
                    } else if (notice.type === "message") {
                        text.textContent = `${name} sent you a message${notice.chatName ? ` in ${notice.chatName}` : ""}: “${notice.text}”.`;
                    } else {
                        text.textContent = `${name} completed “${notice.title}”.`;
                    }
                    row.append(text);
                    const createdAt = timestampOf(notice.createdAt);
                    if (createdAt) {
                        const date = new Date(createdAt);
                        const time = document.createElement("time");
                        time.dateTime = date.toISOString();
                        time.textContent = date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
                        row.append(time);
                    }
                    return row;
                }));
            }

            async function markVisibleRead() {
                if (!dialog.open) return;
                if (localNotices.some(notice => !notice.read)) {
                    localNotices = localNotices.map(notice => notice.read ? notice : { ...notice, read: true });
                    saveLocalNotices();
                    renderNotifications();
                    renderReminders();
                }
                const ids = inboxNotices.filter(notice => !notice.read && !pendingRead.has(notice.id)).map(notice => notice.id);
                if (!ids.length) return;
                ids.forEach(id => pendingRead.add(id));
                try {
                    await cloud.markNotificationsRead(ids);
                } catch (error) {
                    console.error("Could not mark notifications as read.", error);
                    inboxError = "Could not mark notifications as read. Reopen the bell to retry.";
                    renderReminders();
                } finally {
                    ids.forEach(id => pendingRead.delete(id));
                }
            }

            bell.addEventListener("click", () => {
                renderReminders();
                dialog.showModal();
                markVisibleRead();
            });
            bell.disabled = false;
            const unsubscribe = cloud.watchNotifications(50, items => {
                inboxNotices = items;
                inboxLoaded = true;
                inboxError = "";
                renderNotifications();
                renderReminders();
                markVisibleRead();
            }, error => {
                console.error("Could not load task notifications.", error);
                inboxError = "Could not load completion notifications. Reload to try again.";
                renderReminders();
            });
            const stopHouseholdMessages = typeof cloud.watchMessages === "function"
                ? cloud.watchMessages(null, 50, messages => observeMessages(null, messages), messageError)
                : null;
            const stopChats = typeof cloud.watchChats === "function"
                ? cloud.watchChats(syncChatWatchers, messageError)
                : null;
            const onTasksUpdated = () => {
                renderReminders();
                observeTasks();
            };
            const onEventsUpdated = observeEvents;
            window.addEventListener("roomie:tasks-updated", onTasksUpdated);
            window.addEventListener("roomie:events-updated", onEventsUpdated);
            if (cloud.tasksLoaded) observeTasks();
            if (cloud.eventsLoaded) observeEvents();
            renderReminders();
            window.addEventListener("roomie:members-updated", renderNotifications);
            window.addEventListener("roomie:members-updated", renderReminders);
            cloud.stop.push(() => {
                unsubscribe();
                stopHouseholdMessages?.();
                stopChats?.();
                messageStops.forEach(stop => stop());
                messageStops.clear();
                window.removeEventListener("roomie:tasks-updated", onTasksUpdated);
                window.removeEventListener("roomie:events-updated", onEventsUpdated);
                window.removeEventListener("roomie:members-updated", renderNotifications);
                window.removeEventListener("roomie:members-updated", renderReminders);
            });
        }

        if (window.roomieCloud.watchNotifications) initNotifications(window.roomieCloud);

        // Display user information
        const profileAvatar = document.getElementById("profileAvatar");
        profileAvatar.textContent = householdData.user.initials;
        profileAvatar.style.backgroundColor = myColor() || "";

        document.getElementById("greeting").textContent =
            householdData.user.greeting;

        document.getElementById("userName").textContent =
            householdData.user.name;


        // Display current date
        const currentDate = new Date();

        document.getElementById("currentDate").textContent =
            currentDate.toLocaleDateString("en-US", {
                weekday: "long",
                month: "long",
                day: "numeric"
            });


        const userName = householdData.user.name;
        const memberForName = memberFor;
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const weekEnd = new Date(today);
        weekEnd.setDate(weekEnd.getDate() + 7);
        function renderHomeEvents() {
            homeEvents.replaceChildren();
            // Your personal events, plus shared events you're part of or that the whole family shares
            const personalEvents = [
                ...householdData.calendar.personal.map(event => ({
                    ...event,
                    owner: meId
                })),
                ...householdData.calendar.shared
                    .filter(event => !event.attendees?.length || event.attendees.some(isMe))
                    // Events you removed yourself from stay on the shared calendar but not here
                    .filter(event => !window.roomieCloud.removedEventIds?.includes(String(event.id)))
                    .map(event => ({ ...event, kind: "family" }))
            ];

            try {
                const savedEvents = JSON.parse(localStorage.getItem(storageKey("remindRoomieCalendarEvents")) || "[]");
                if (!Array.isArray(savedEvents)) {
                    throw new Error("Saved events have an invalid format.");
                }
                personalEvents.push(...savedEvents
                    .filter(event => event.scope !== "shared")
                    .map(event => ({ ...event, owner: meId })));
            } catch (error) {
                console.error("Could not load calendar events for the home page.", error);
            }

            let eventEdits = {};
            let deletedEventIds = [];
            try {
                const savedEdits = localStorage.getItem(storageKey("remindRoomieCalendarEdits"));
                eventEdits = savedEdits ? JSON.parse(savedEdits) : {};
                if (!eventEdits || Array.isArray(eventEdits) || typeof eventEdits !== "object") {
                    throw new Error("Saved event changes have an invalid format.");
                }
            } catch (error) {
                console.error("Could not load event changes for the home page.", error);
            }
            try {
                const savedDeletedEvents = localStorage.getItem(storageKey("remindRoomieDeletedEvents"));
                deletedEventIds = savedDeletedEvents ? JSON.parse(savedDeletedEvents) : [];
                if (!Array.isArray(deletedEventIds)) {
                    throw new Error("Deleted events have an invalid format.");
                }
            } catch (error) {
                console.error("Could not load deleted events for the home page.", error);
            }

            const eventsThisWeek = personalEvents
                .filter(event => !deletedEventIds.includes(event.id))
                .map(event => ({ ...event, ...(eventEdits[event.id] || {}) }))
                .filter(event => {
                    const eventDate = new Date(`${event.date}T00:00:00`);
                    return event.date &&
                        !Number.isNaN(eventDate.getTime()) &&
                        eventDate >= today && eventDate <= weekEnd;
                })
                .sort((a, b) => a.date.localeCompare(b.date) || (a.time || "").localeCompare(b.time || ""));

            if (eventsThisWeek.length) {
                eventsThisWeek.forEach(event => {
                    const card = document.createElement("article");
                    card.className = "event-card roomie-card roomie-event-card roomie-person-card";
                    // Color by the person the event is for, the same as the calendar
                    const owner = (event.attendees || []).map(memberFor)
                        .find(member => member && member.id !== event.owner) || memberFor(event.owner);
                    setMemberCardColor(card, owner);
                    // One circle per person, the same as the calendar cards
                    const avatar = document.createElement("div");
                    avatar.className = "home-event-avatars";
                    const makeCircle = member => {
                        return createMemberAvatar(member, "event-avatar", "?", "div");
                    };
                    const isFamilyWide = event.kind === "family" && (!event.attendees?.length ||
                        householdData.family.every(member => member.id === event.owner || event.attendees.includes(member.id)));
                    if (isFamilyWide) {
                        const familyCircle = makeCircle(owner);
                        familyCircle.textContent = "";
                        const familyIcon = document.createElement("i");
                        familyIcon.className = "fa-solid fa-users";
                        familyIcon.setAttribute("aria-hidden", "true");
                        familyCircle.append(familyIcon);
                        avatar.append(familyCircle);
                    } else {
                        // Up to 3 people show their circle; with more, show 2 and a "+N" circle
                        const people = (event.attendees || []).map(memberFor).filter(Boolean);
                        const shown = people.length > 3 ? people.slice(0, 2) : people;
                        const overlap = shown.length === 3 ? "-14px" : "-8px";
                        (shown.length ? shown : [owner]).forEach((member, index) => {
                            const circle = makeCircle(member);
                            if (index > 0) {
                                circle.style.marginLeft = overlap;
                            }
                            avatar.append(circle);
                        });
                        if (people.length > shown.length) {
                            const more = makeCircle(null);
                            more.textContent = `+${people.length - shown.length}`;
                            more.style.backgroundColor = "#eeeeee";
                            more.style.marginLeft = "-8px";
                            avatar.append(more);
                        }
                    }
                    const details = document.createElement("div");
                    details.className = "event-details";
                    const title = document.createElement("h4");
                    title.textContent = event.title;
                    const date = document.createElement("p");
                    date.className = "roomie-due-date";
                    const dateText = formatEventDate(event.date);
                    const timeText = event.time
                        ? new Date(`2000-01-01T${event.time}`).toLocaleTimeString("en-US", {
                            hour: "numeric",
                            minute: "2-digit"
                        })
                        : "All day";
                    date.textContent = `${dateText} · ${timeText}`;
                    details.append(title, date);
                    details.append(createAttribution(eventAddedBy(event)));
                    card.append(avatar, details);
                    card.tabIndex = 0;
                    card.setAttribute("role", "button");
                    card.setAttribute("aria-label", `View event details: ${event.title}`);
                    const openEventDetails = () => {
                        window.location.href = `calendar.html?event=${encodeURIComponent(event.id)}`;
                    };
                    card.addEventListener("click", openEventDetails);
                    card.addEventListener("keydown", keyEvent => {
                        if (["Enter", " "].includes(keyEvent.key)) {
                            keyEvent.preventDefault();
                            openEventDetails();
                        }
                    });
                    homeEvents.append(card);
                });
            } else {
                const empty = document.createElement("p");
                empty.className = "home-list-empty";
                empty.textContent = "No personal events this week.";
                homeEvents.append(empty);
            }

            }
        renderHomeEvents();
        window.addEventListener("roomie:local-events-updated", renderHomeEvents);
        window.addEventListener("roomie:events-updated", renderHomeEvents);
        window.addEventListener("roomie:members-updated", renderHomeEvents);

        function assignedToCurrentUser(task) {
            if (task.memberIds?.length) return task.memberIds.includes(window.roomieCloud.user.uid);
            const assignedNames = Array.isArray(task.assignedTo)
                ? task.assignedTo
                : String(task.assignedTo || "").split(",").map(name => name.trim());
            return assignedNames.includes(userName) || assignedNames.includes("Household");
        }
        function renderHomeTasks() {
            homeTasks.replaceChildren();
            const tasks = window.roomieCloud.tasks;
            const todayTasks = tasks.filter(task =>
                assignedToCurrentUser(task) && task.status !== "rejected" && isTaskDueToday(task)
            );
            const completed = todayTasks.filter(task => task.status === "completed").length;
            const total = todayTasks.length;
            const percentage = total ? Math.round(completed / total * 100) : 0;
            document.getElementById("taskProgress").textContent = `${completed} of ${total} tasks due today completed`;
            document.getElementById("progressPercentage").textContent = `${percentage}%`;
            document.getElementById("progressRing").style.background =
                `conic-gradient(#357266 ${percentage}%, #ffffff ${percentage}%)`;
            const myTasks = window.roomieCloud.tasks
                .filter(task => assignedToCurrentUser(task) && !declinedByMe(task) &&
                    (["requested", "accepted"].includes(task.status) ||
                        (task.status === "rejected" && isMe(task.assignedById || task.assignedBy))));

            if (myTasks.length) {
            sortTasksByDueDate(myTasks).forEach(task => {
                const card = document.createElement("article");
                card.className = "event-card roomie-card roomie-task-card roomie-person-card";
                const assignedNames = Array.isArray(task.assignedTo)
                    ? task.assignedTo
                    : String(task.assignedTo || "").split(",").map(name => name.trim());
                // These tasks are yours, so they take your current color
                const assignee = memberFor(meId);
                setMemberCardColor(card, assignee);
                // Profile circles for everyone on the task, stacked like the Tasks page
                const avatar = document.createElement("div");
                avatar.className = "home-event-avatars";
                const people = (task.memberIds || []).map(memberFor).filter(Boolean);
                const shown = people.length > 3 ? people.slice(0, 2) : people;
                const overlap = shown.length === 3 ? "-14px" : "-8px";
                (shown.length ? shown : [assignee]).forEach((member, index) => {
                    const circle = createMemberAvatar(member, "event-avatar task-home-avatar", "?", "div");
                    if (index > 0) {
                        circle.style.marginLeft = overlap;
                    }
                    avatar.append(circle);
                });
                if (people.length > shown.length) {
                    const more = document.createElement("div");
                    more.className = "event-avatar task-home-avatar";
                    more.style.backgroundColor = "#eeeeee";
                    more.style.marginLeft = "-8px";
                    more.textContent = `+${people.length - shown.length}`;
                    avatar.append(more);
                }
                const details = document.createElement("div");
                details.className = "event-details";
                const title = document.createElement("h4");
                title.textContent = task.title;
                const due = document.createElement("p");
                due.className = "roomie-due-date";
                const status = String(task.status || "requested").toLowerCase();
                due.textContent = `${formatTaskDue(task)} · ${status.charAt(0).toUpperCase()}${status.slice(1)}`;
                details.append(title, due);
                details.append(createAttribution(assignedByName(task)));
                card.append(avatar, details);
                appendTaskOverdue(card, task);
                card.tabIndex = 0;
                card.setAttribute("role", "button");
                card.setAttribute("aria-label", `View task details: ${task.title}`);
                const openTaskDetails = () => {
                    window.location.href = `tasks.html?task=${encodeURIComponent(task.id)}`;
                };
                card.addEventListener("click", openTaskDetails);
                card.addEventListener("keydown", event => {
                    if (["Enter", " "].includes(event.key)) {
                        event.preventDefault();
                        openTaskDetails();
                    }
                });
                homeTasks.append(card);
            });
            } else {
                const empty = document.createElement("p");
                empty.className = "home-list-empty";
                empty.textContent = "No tasks assigned to you.";
                homeTasks.append(empty);
            }
        }

        renderHomeTasks();
        watchTaskDeadlines();
        window.addEventListener("roomie:tasks-updated", renderHomeTasks);
        window.addEventListener("roomie:members-updated", () => {
            householdData.family = window.roomieCloud.members;
            profileAvatar.style.backgroundColor = myColor() || "";
            renderHomeTasks();
        });

    }


    // --------------------------------
    // CALENDAR PAGE
    // --------------------------------

    const calendarGrid = document.getElementById("calendarGrid");

    if (calendarGrid) {

        const calendarStorageKey = storageKey("remindRoomieCalendarEvents");
        const editsStorageKey = storageKey("remindRoomieCalendarEdits");
        const deletedStorageKey = storageKey("remindRoomieDeletedEvents");
        const deleteModal = document.getElementById("deleteModal");
        const deleteModalText = document.getElementById("deleteModalText");
        const deleteEventError = document.getElementById("deleteEventError");
        const cancelDeleteEvent = document.getElementById("cancelDelete");
        const confirmDeleteEvent = document.getElementById("confirmDelete");
        const calendarView = document.getElementById("calendarView");
        const eventDetailView = document.getElementById("eventDetailView");
        const eventHero = document.getElementById("eventHero");
        const eventActionMessage = document.getElementById("eventActionMessage");
        const eventDetailCard = document.getElementById("eventDetailCard");
        const editEventForm = document.getElementById("editEventForm");
        const editTitle = document.getElementById("editTitle");
        const editDate = document.getElementById("editDate");
        const editTime = document.getElementById("editTime");
        const editEndTime = document.getElementById("editEndTime");
        const editLocation = document.getElementById("editLocation");
        const editDescription = document.getElementById("editDescription");
        const editMessage = document.getElementById("editMessage");
        const editAssignees = document.getElementById("editAssignees");
        const monthTitle = document.getElementById("monthTitle");
        const selectedDayTitle = document.getElementById("selectedDayTitle");
        const weekEvents = document.getElementById("weekEvents");
        const dayEvents = document.getElementById("dayEvents");
        const pastEventsList = document.getElementById("pastEvents");
        const togglePastEventsButton = document.getElementById("togglePastEvents");
        const addEventButton = document.getElementById("addEventButton");
        const addEventView = document.getElementById("addEventView");
        const addEventForm = document.getElementById("addEventForm");
        const eventTitle = document.getElementById("eventTitle");
        const eventDate = document.getElementById("eventDate");
        const eventTime = document.getElementById("eventTime");
        const eventEndTime = document.getElementById("eventEndTime");
        const eventLocation = document.getElementById("eventLocation");
        const eventDescription = document.getElementById("eventDescription");
        const eventAssignees = document.getElementById("eventAssignees");
        const eventMessage = document.getElementById("eventMessage");
        const scopeTabs = document.querySelectorAll(".cal-scope-tab");
        let savedEvents = [];
        let eventEdits = {};
        let deletedEventIds = [];
        let pendingDeleteId = null;
        let deleteEventTrigger = null;
        let openEventId = null;
        let editingEvent = false;
        let scope = "personal";
        const requestedEventId = new URLSearchParams(window.location.search).get("event");

        // Today is read every time the page loads, so the ring moves to the new day
        const today = new Date();
        const todayISO = toISODate(today);
        let viewYear = today.getFullYear();
        let viewMonth = today.getMonth();
        let selectedDate = todayISO;

        function formatDay(dateISO) {
            return new Date(`${dateISO}T00:00:00`).toLocaleDateString("en-US", {
                weekday: "long",
                month: "long",
                day: "numeric"
            });
        }

        function formatTime(time) {
            if (!time) {
                return "All day";
            }
            return new Date(`2000-01-01T${time}`).toLocaleTimeString("en-US", {
                hour: "numeric",
                minute: "2-digit"
            });
        }

        function formatTimeRange(event, separator = " – ") {
            if (!event.time) {
                return "All day";
            }
            if (!event.endTime) {
                return formatTime(event.time);
            }
            return `${formatTime(event.time)}${separator}${formatTime(event.endTime)}`;
        }

        function loadSavedEvents() {
            try {
                const saved = localStorage.getItem(calendarStorageKey);
                savedEvents = saved ? JSON.parse(saved) : [];
                if (!Array.isArray(savedEvents)) {
                    throw new Error("Saved events have an invalid format.");
                }
            } catch (error) {
                console.error("Could not load calendar events.", error);
                savedEvents = [];
            }
        }

        // kind: "personal" for one person's event, "family" for an event shared with everyone
        // owner: the person whose event it is
        function loadEventEdits() {
            try {
                const saved = localStorage.getItem(editsStorageKey);
                eventEdits = saved ? JSON.parse(saved) : {};
            } catch (error) {
                console.error("Could not load event changes.", error);
                eventEdits = {};
            }
        }

        function loadDeletedEvents() {
            try {
                const saved = localStorage.getItem(deletedStorageKey);
                deletedEventIds = saved ? JSON.parse(saved) : [];
                if (!Array.isArray(deletedEventIds)) {
                    throw new Error("Deleted events have an invalid format.");
                }
            } catch (error) {
                console.error("Could not load deleted events.", error);
                deletedEventIds = [];
            }
        }

        // Saved changes are applied on top of the original event; deleted events are left out
        function allEvents() {
            return baseEvents()
                .filter(event => !deletedEventIds.includes(event.id))
                .map(event => ({ ...event, ...(eventEdits[event.id] || {}) }));
        }

        function baseEvents() {
            return [
                ...householdData.calendar.personal.map(event => ({
                    ...event,
                    kind: "personal",
                    owner: meId
                })),
                ...householdData.calendar.housemates.map(event => ({ ...event, kind: "personal" })),
                ...householdData.calendar.shared.map(event => ({
                    ...event,
                    kind: event.scope === "personal" ? "personal" : "family",
                    owner: event.createdBy || event.addedBy
                })),
                ...savedEvents.map(event => event.scope === "shared"
                    ? { ...event, kind: "family", owner: event.addedBy }
                    : { ...event, kind: "personal", owner: meId })
            ];
        }

        // "Remove me" only hides an event from your personal calendar; the shared calendar keeps it
        function removedFromMyCalendar(event) {
            return event._remote && window.roomieCloud.removedEventIds?.includes(String(event.id));
        }

        // Explicit guest lists decide Personal visibility, including for the creator.
        // Older records without a guest list retain their original audience.
        function visibleEvents() {
            const events = allEvents().filter(event => scope === "shared" ||
                (!removedFromMyCalendar(event) && (event.attendees?.length
                    ? event.attendees.some(isMe)
                    : event.kind === "personal" ? isMe(event.owner) : true)));
            if (scope !== "personal" || localStorage.getItem(storageKey("remindRoomieIncludeTasks")) !== "on") {
                return events;
            }
            const tasks = window.roomieCloud.tasks.filter(task => {
                const assignees = task.memberIds?.length ? task.memberIds :
                    (Array.isArray(task.assignedTo) ? task.assignedTo : String(task.assignedTo || "").split(",").map(value => value.trim()));
                return assignees.some(isMe) || assignees.includes("Household") ||
                    isMe(task.assignedById || task.assignedBy);
            }).flatMap(task => {
                const due = taskDueDateTime(task);
                if (!Number.isFinite(due)) return [];
                return [{
                    ...task, id: `task:${task.id}`, taskId: task.id, kind: "task",
                    date: toISODate(new Date(due)), time: task.time || task.dueTime || "",
                    owner: task.assignedById || task.assignedBy,
                    addedBy: task.assignedById || task.assignedBy,
                    attendees: task.memberIds || []
                }];
            });
            return [...events, ...tasks];
        }

        function ownerOf(event) {
            return memberFor(event.owner);
        }

        // The person an event is for: the first attendee who isn't the creator.
        // Events with no one else listed (your own, or family-wide) use the creator.
        function recipientOf(event) {
            const recipientId = (event.attendees || []).find(value => memberFor(value) && value !== event.owner);
            return memberFor(recipientId) || ownerOf(event);
        }

        function ownerColor(event) {
            return recipientOf(event)?.color || "#f7dafa";
        }

        function eventsOn(dateISO) {
            return visibleEvents()
                .filter(event => event.date === dateISO)
                .sort((a, b) => (a.time || "").localeCompare(b.time || ""));
        }

        function renderMonth() {
            monthTitle.textContent = new Date(viewYear, viewMonth, 1).toLocaleDateString("en-US", {
                month: "long",
                year: "numeric"
            });
            calendarGrid.replaceChildren();

            const offset = new Date(viewYear, viewMonth, 1).getDay();
            const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();

            for (let i = 0; i < offset; i++) {
                calendarGrid.append(document.createElement("span"));
            }

            for (let day = 1; day <= daysInMonth; day++) {
                const dateISO = toISODate(new Date(viewYear, viewMonth, day));
                const button = document.createElement("button");
                button.type = "button";
                button.className = "cal-day";
                button.setAttribute("aria-label", formatDay(dateISO));

                if (dateISO === todayISO) {
                    button.classList.add("is-today");
                }
                if (dateISO === selectedDate) {
                    button.classList.add("is-selected");
                }

                const number = document.createElement("span");
                number.textContent = day;
                button.append(number);

                // One dot per owner on that day, in the owner's color
                const dayColors = [...new Set(eventsOn(dateISO).map(ownerColor))].slice(0, 3);
                if (dayColors.length) {
                    const dots = document.createElement("span");
                    dots.className = "cal-dots";
                    dayColors.forEach(color => {
                        const dot = document.createElement("span");
                        dot.className = "cal-dot";
                        dot.style.backgroundColor = color;
                        dots.append(dot);
                    });
                    button.append(dots);
                }

                button.addEventListener("click", () => {
                    selectedDate = dateISO;
                    render();
                });
                calendarGrid.append(button);
            }
        }

        function renderDay() {
            selectedDayTitle.textContent = selectedDate === todayISO
                ? "Today"
                : formatDay(selectedDate);

            dayEvents.replaceChildren();
            const events = eventsOn(selectedDate);

            if (!events.length) {
                const empty = document.createElement("p");
                empty.className = "empty-chores";
                empty.textContent = scope === "shared"
                    ? "No events on this day."
                    : "No personal events on this day.";
                dayEvents.append(empty);
                return;
            }

            events.forEach(event => dayEvents.append(createEventCard(event)));
        }

        function renderWeek() {
            weekEvents.replaceChildren();

            // This week is the next 7 days after today; today's events are shown in the day list
            const weekEnd = new Date(today);
            weekEnd.setDate(today.getDate() + 7);
            const weekEndISO = toISODate(weekEnd);

            const events = visibleEvents()
                .filter(event => event.date > todayISO && event.date <= weekEndISO)
                .sort((a, b) => a.date.localeCompare(b.date) || (a.time || "").localeCompare(b.time || ""));

            if (!events.length) {
                const empty = document.createElement("p");
                empty.className = "empty-chores";
                empty.textContent = "No events this week.";
                weekEvents.append(empty);
                return;
            }

            events.forEach(event => weekEvents.append(createEventCard(event)));
        }

        function renderPastEvents() {
            pastEventsList.replaceChildren();
            const events = visibleEvents()
                .filter(event => event.date < todayISO)
                .sort((a, b) => b.date.localeCompare(a.date) || (b.time || "").localeCompare(a.time || ""));

            if (!events.length) {
                const empty = document.createElement("p");
                empty.className = "empty-chores";
                empty.textContent = "No past events.";
                pastEventsList.append(empty);
                return;
            }

            events.forEach(event => pastEventsList.append(createEventCard(event)));
        }

        function createEventCard(event) {
            const card = document.createElement("article");
            const owner = recipientOf(event);
            card.className = `cal-event ${event.kind} roomie-card roomie-event-card roomie-person-card`;
            setMemberCardColor(card, owner);

            // One circle per person assigned, overlapping like the task cards
            const avatar = document.createElement("span");
            avatar.className = "cal-event-avatars";

            function buildCircle(member) {
                return createMemberAvatar(member, "cal-event-avatar");
            }

            const time = document.createElement("span");
            time.className = "cal-event-time";
            time.textContent = formatTime(event.time);

            const details = document.createElement("div");
            details.className = "cal-event-details";

            const title = document.createElement("h4");
            title.textContent = event.title;

            const date = document.createElement("p");
            date.className = "cal-event-date roomie-due-date";
            date.textContent = formatEventDate(event.date);

            const meta = document.createElement("p");
            meta.textContent = event.location || "";

            details.append(title, date);
            if (event.location) {
                details.append(meta);
            }
            details.append(createAttribution(eventAddedBy(event)));

            if (event.description) {
                const description = document.createElement("p");
                description.className = "cal-event-description";
                description.textContent = event.description;
                details.append(description);
            }

            card.append(avatar, details, time);

            // Events shared with the whole family show the family icon in place of the initial
            const isFamilyWide = event.kind === "family" && (!event.attendees?.length ||
                householdData.family.every(member => member.id === event.owner || event.attendees.includes(member.id)));
            if (isFamilyWide) {
                const familyCircle = buildCircle(null);
                familyCircle.textContent = "";
                setMemberAvatarColor(familyCircle, owner);
                const familyAvatarIcon = document.createElement("i");
                familyAvatarIcon.className = "fa-solid fa-users";
                familyAvatarIcon.setAttribute("aria-hidden", "true");
                familyCircle.append(familyAvatarIcon);
                avatar.append(familyCircle);
            } else {
                // Up to 3 people show their circle; with more, show 2 and a "+N" circle for the rest
                const people = (event.attendees || []).map(memberFor).filter(Boolean);
                const shownPeople = people.length > 3 ? people.slice(0, 2) : people;
                const overlap = shownPeople.length === 3 ? "-14px" : "-8px";
                (shownPeople.length ? shownPeople : [owner]).forEach((member, index) => {
                    const circle = buildCircle(member);
                    if (index > 0) {
                        circle.style.marginLeft = overlap;
                    }
                    avatar.append(circle);
                });
                if (people.length > shownPeople.length) {
                    const more = buildCircle(null);
                    more.textContent = `+${people.length - shownPeople.length}`;
                    more.style.backgroundColor = "#eeeeee";
                    more.style.marginLeft = "-8px";
                    avatar.append(more);
                }
            }

            card.tabIndex = 0;
            card.setAttribute("role", "button");
            const openCard = () => event.taskId
                ? window.location.assign(`tasks.html?task=${encodeURIComponent(event.taskId)}`)
                : openEvent(event.id);
            card.addEventListener("click", openCard);
            card.addEventListener("keydown", keyEvent => {
                if (keyEvent.key === "Enter") {
                    openCard();
                }
            });

            return card;
        }

        function render() {
            renderMonth();
            renderWeek();
            renderDay();
            renderPastEvents();
        }

        function changeMonth(step) {
            const next = new Date(viewYear, viewMonth + step, 1);
            viewYear = next.getFullYear();
            viewMonth = next.getMonth();
            const isCurrentMonth = viewYear === today.getFullYear() && viewMonth === today.getMonth();
            selectedDate = isCurrentMonth ? todayISO : toISODate(new Date(viewYear, viewMonth, 1));
            render();
        }

        function setScope(nextScope) {
            scope = nextScope;
            scopeTabs.forEach(tab => {
                tab.setAttribute("aria-pressed", String(tab.dataset.scope === scope));
            });
            render();
        }

        togglePastEventsButton.addEventListener("click", () => {
            const isExpanded = togglePastEventsButton.getAttribute("aria-expanded") !== "true";
            togglePastEventsButton.setAttribute("aria-expanded", String(isExpanded));
            pastEventsList.hidden = !isExpanded;
        });

        function showEventMessage(message) {
            eventMessage.textContent = message;
            eventMessage.hidden = false;
        }

        eventDate.addEventListener("invalid", () => {
            eventDate.min = toISODate(new Date());
            if (eventDate.value && eventDate.value < eventDate.min) {
                showEventMessage("Choose today or a future date.");
            }
        });
        eventDate.addEventListener("input", () => {
            if (eventMessage.textContent === "Choose today or a future date.") {
                eventMessage.hidden = true;
            }
        });

        // The add form starts unselected; the edit form keeps the event's current people.
        function renderEventAssignees(container = eventAssignees, selectedIds = []) {
            container.replaceChildren();
            appendAddAllButton(container);
            householdData.family.forEach(member => {
                const label = document.createElement("label");
                label.className = "task-assignee-option";
                const checkbox = document.createElement("input");
                checkbox.type = "checkbox";
                checkbox.name = "eventAssignee";
                checkbox.value = member.id;
                checkbox.checked = selectedIds.includes(member.id);

                const avatar = createMemberAvatar(
                    member,
                    "cal-assignee-avatar",
                    "",
                    "span",
                    "#e7d9f5"
                );
                if (member.photo) {
                    const image = document.createElement("img");
                    image.src = member.photo;
                    image.alt = "";
                    avatar.append(image);
                }

                const name = document.createElement("span");
                name.className = "cal-assignee-name";
                name.textContent = member.name;
                label.append(avatar, name, checkbox);
                container.append(label);
            });
        }

        function closeEventForm() {
            addEventForm.reset();
            renderEventAssignees();
            eventMessage.hidden = true;
            startTimeField.refresh();
            endTimeField.refresh();
            showCalendarView();
            addEventButton.focus();
        }

        // --------------------------------
        // EVENT DETAIL
        // --------------------------------

        function showCalendarView() {
            openEventId = null;
            editingEvent = false;
            calendarView.hidden = false;
            eventDetailView.hidden = true;
            addEventView.hidden = true;
            addEventButton.hidden = false;
            render();
        }

        function openEvent(id) {
            openEventId = id;
            editingEvent = false;
            calendarView.hidden = true;
            eventDetailView.hidden = false;
            addEventButton.hidden = true;
            renderDetail();
            window.scrollTo(0, 0);
        }

        function openRequestedEvent() {
            if (!requestedEventId) {
                return;
            }
            const event = allEvents().find(item => String(item.id) === requestedEventId);
            if (!event) {
                return;
            }
            if (!visibleEvents().some(item => String(item.id) === requestedEventId)) {
                setScope("shared");
            }
            openEvent(event.id);
            const url = new URL(window.location.href);
            url.searchParams.delete("event");
            window.history.replaceState({}, "", url);
        }

        function formatShortDay(dateISO) {
            if (dateISO === todayISO) {
                return "Today";
            }
            return new Date(`${dateISO}T00:00:00`).toLocaleDateString("en-US", {
                weekday: "short",
                month: "short",
                day: "numeric"
            });
        }

        function showEditMessage(message) {
            editMessage.textContent = message;
            editMessage.hidden = false;
        }

        function renderDetail() {
            const event = allEvents().find(item => item.id === openEventId);
            if (!event) {
                showCalendarView();
                return;
            }

            const isOwner = event._remote
                ? event.createdBy === window.roomieCloud.user.uid
                : isMe(event.owner);
            const attendees = Array.isArray(event.attendees) ? event.attendees : [];
            const isParticipant = event._remote &&
                (attendees.some(isMe) || (!attendees.length && event.scope !== "personal")) &&
                !window.roomieCloud.removedEventIds?.includes(String(event.id));
            const owner = recipientOf(event);

            // Hero card, tinted with the recipient's secondary color
            eventHero.classList.add("roomie-card", "roomie-person-card");
            setMemberCardColor(eventHero, owner);
            eventHero.replaceChildren();

            const top = document.createElement("div");
            top.className = "cal-hero-top";

            const label = document.createElement("p");
            label.className = "cal-form-label";
            label.textContent = "Event";
            top.append(label);
            eventActionMessage.hidden = true;

            if ((isOwner || isParticipant) && !editingEvent) {
                const actions = document.createElement("div");
                actions.className = "cal-hero-actions";

                if (isOwner) {
                    const editButton = document.createElement("button");
                    editButton.type = "button";
                    editButton.className = "cal-edit-button";
                    editButton.setAttribute("aria-label", "Edit event");
                    editButton.innerHTML = '<i class="fa-solid fa-pencil" aria-hidden="true"></i>';
                    editButton.addEventListener("click", () => {
                        editingEvent = true;
                        renderDetail();
                    });

                    const deleteButton = document.createElement("button");
                    deleteButton.type = "button";
                    deleteButton.className = "cal-edit-button";
                    deleteButton.setAttribute("aria-label", "Delete event");
                    if (event.date < todayISO) {
                        deleteButton.classList.add("cal-edit-button-labeled");
                        deleteButton.textContent = "Delete event";
                    } else {
                        deleteButton.innerHTML = '<i class="fa-solid fa-trash-can" aria-hidden="true"></i>';
                    }
                    deleteButton.addEventListener("click", () => openDeleteModal(event.id, deleteButton));
                    actions.append(editButton, deleteButton);
                }

                if (isParticipant) {
                    const removeButton = document.createElement("button");
                    removeButton.type = "button";
                    removeButton.className = "cal-edit-button cal-edit-button-labeled";
                    removeButton.setAttribute("aria-label", "Remove me from event");
                    removeButton.textContent = "Remove me";
                    removeButton.addEventListener("click", async () => {
                        removeButton.disabled = true;
                        try {
                            await window.roomieCloud.removeSelfFromEvent(event.id);
                            showCalendarView();
                        } catch (error) {
                            console.error("Could not remove yourself from the event.", error);
                            eventActionMessage.textContent = "Could not remove yourself from this event. Please try again.";
                            eventActionMessage.hidden = false;
                            removeButton.disabled = false;
                        }
                    });
                    actions.append(removeButton);
                }

                top.append(actions);
            }

            const body = document.createElement("div");
            body.className = "cal-hero-body";

            const heroTitle = document.createElement("h2");
            heroTitle.className = "cal-hero-title";
            heroTitle.textContent = event.title;

            body.append(heroTitle, createDetailHeroDate("Date", formatShortDay(event.date)));
            eventHero.append(top, body);

            // Edit form, or the read-only details
            eventDetailCard.hidden = editingEvent;
            editEventForm.hidden = !editingEvent;

            if (editingEvent) {
                editTitle.value = event.title;
                editDate.value = event.date;
                editTime.value = event.time || "";
                editEndTime.value = event.endTime || "";
                editLocation.value = event.location || "";
                editDescription.value = event.description || "";
                editMessage.hidden = true;
                const currentPeople = (event.attendees?.length ? event.attendees : [event.owner])
                    .map(value => memberFor(value)?.id)
                    .filter(Boolean);
                renderEventAssignees(editAssignees, currentPeople);
                return;
            }

            const rows = [
                ["fa-calendar-day", "Date", formatDay(event.date)],
                ["fa-clock", "Time", formatTimeRange(event)]
            ];
            if (event.kind === "family" || event.sharedWithFamily) {
                rows.push([
                    "fa-user-group",
                    "Shared with",
                    event.attendees?.length
                        ? event.attendees.map(nameOf).join(", ")
                        : "The family"
                ]);
            }
            rows.push(["fa-location-dot", "Location", event.location || "No location"]);
            rows.push(
                ["fa-user", "Added by", eventAddedBy(event)],
                ["fa-align-left", "Description", event.description || "No description"]
            );

            renderDetailRows(eventDetailCard, rows);
        }

        function openDeleteModal(id, trigger) {
            const event = allEvents().find(item => item.id === id);
            if (!event) {
                return;
            }
            pendingDeleteId = id;
            deleteEventTrigger = trigger;
            deleteModalText.textContent = `Are you sure you want to delete "${event.title}"? This can't be undone.`;
            deleteEventError.hidden = true;
            deleteModal.hidden = false;
            cancelDeleteEvent.focus();
        }

        function closeDeleteModal() {
            if (confirmDeleteEvent.disabled) return;
            pendingDeleteId = null;
            deleteModal.hidden = true;
            deleteEventTrigger?.focus();
            deleteEventTrigger = null;
        }

        cancelDeleteEvent.addEventListener("click", closeDeleteModal);

        confirmDeleteEvent.addEventListener("click", async () => {
            if (confirmDeleteEvent.disabled || pendingDeleteId === null) return;
            const event = allEvents().find(item => item.id === pendingDeleteId);
            confirmDeleteEvent.disabled = true;
            cancelDeleteEvent.disabled = true;
            deleteEventError.hidden = true;
            try {
                if (event?._remote) {
                    await window.roomieCloud.deleteEvent(event.id);
                } else if (event) {
                    const nextDeleted = [...deletedEventIds, event.id];
                    localStorage.setItem(deletedStorageKey, JSON.stringify(nextDeleted));
                    deletedEventIds = nextDeleted;
                }
            } catch (error) {
                console.error("Could not delete the event.", error);
                deleteEventError.textContent = "Could not delete this event. Please try again.";
                deleteEventError.hidden = false;
                return;
            } finally {
                confirmDeleteEvent.disabled = false;
                cancelDeleteEvent.disabled = false;
            }

            closeDeleteModal();
            showCalendarView();
            (event?.date < todayISO ? togglePastEventsButton : addEventButton).focus();
        });

        deleteModal.addEventListener("click", clickEvent => {
            if (clickEvent.target === deleteModal) {
                closeDeleteModal();
            }
        });

        document.addEventListener("keydown", keyEvent => {
            if (keyEvent.key === "Escape" && !deleteModal.hidden) {
                closeDeleteModal();
            }
        });

        document.getElementById("backToCalendar").addEventListener("click", showCalendarView);
        document.getElementById("backToCalendarLink").addEventListener("click", showCalendarView);

        document.getElementById("cancelEditEvent").addEventListener("click", () => {
            editingEvent = false;
            renderDetail();
        });

        editEventForm.addEventListener("submit", async event => {
            event.preventDefault();
            editMessage.hidden = true;

            const title = editTitle.value.trim();
            if (!title) {
                editTitle.focus();
                showEditMessage("Enter a title for the event.");
                return;
            }
            if (!editDate.value) {
                editDate.focus();
                showEditMessage("Choose a date for the event.");
                return;
            }
            const originalEvent = allEvents().find(item => item.id === openEventId);
            if (editDate.value < toISODate(new Date()) && editDate.value !== originalEvent?.date) {
                editDate.focus();
                showEditMessage("Choose today or a future date.");
                return;
            }
            if (!editTime.value || !editEndTime.value) {
                showEditMessage("Choose a start and end time for the event.");
                return;
            }
            if (editEndTime.value <= editTime.value) {
                editEndTime.focus();
                showEditMessage("The end time must be after the start time.");
                return;
            }

            const attendees = [...editAssignees.querySelectorAll('input[name="eventAssignee"]:checked')]
                .map(input => input.value);
            if (!attendees.length) {
                showEditMessage("Choose who this event is for.");
                return;
            }

            const changes = {
                title,
                date: editDate.value,
                time: editTime.value,
                endTime: editEndTime.value,
                location: editLocation.value.trim(),
                description: editDescription.value.trim(),
                attendees,
                scope: attendees.length === 1 && isMe(attendees[0]) ? "personal" : "shared"
            };
            const remoteEvent = householdData.calendar.shared.find(item => item.id === openEventId);
            if (remoteEvent) {
                try {
                    await window.roomieCloud.updateEvent(openEventId, changes);
                    editingEvent = false;
                    renderDetail();
                } catch (error) {
                    console.error("Could not save the shared event change.", error);
                    showEditMessage("Could not save this shared event. Please try again.");
                }
                return;
            }

            // A personal event given to someone else moves to the shared calendar
            const givenToOthers = attendees.some(value => !isMe(value));
            if (givenToOthers) {
                try {
                    await window.roomieCloud.addEvent({
                        ...changes,
                        addedBy: householdData.user.name,
                        scope: "shared"
                    });
                    const nextDeleted = [...deletedEventIds, openEventId];
                    localStorage.setItem(deletedStorageKey, JSON.stringify(nextDeleted));
                    deletedEventIds = nextDeleted;
                    showCalendarView();
                } catch (error) {
                    console.error("Could not move the event to the shared calendar.", error);
                    showEditMessage("Could not share this event. Please try again.");
                }
                return;
            }

            const nextEdits = {
                ...eventEdits,
                [openEventId]: changes
            };

            try {
                localStorage.setItem(editsStorageKey, JSON.stringify(nextEdits));
            } catch (error) {
                console.error("Could not save the event change.", error);
                showEditMessage("Could not save this change in your browser storage.");
                return;
            }

            eventEdits = nextEdits;
            editingEvent = false;
            renderDetail();
        });

        document.getElementById("prevMonth").addEventListener("click", () => changeMonth(-1));
        document.getElementById("nextMonth").addEventListener("click", () => changeMonth(1));

        scopeTabs.forEach(tab => {
            tab.addEventListener("click", () => setScope(tab.dataset.scope));
        });

        function openAddEvent() {
            calendarView.hidden = true;
            eventDetailView.hidden = true;
            addEventView.hidden = false;
            addEventButton.hidden = true;
            eventDate.min = toISODate(new Date());
            eventDate.value = selectedDate < eventDate.min ? eventDate.min : selectedDate;
            window.scrollTo(0, 0);
            eventTitle.focus();
        }

        addEventButton.addEventListener("click", openAddEvent);
        document.getElementById("backFromAddEvent").addEventListener("click", closeEventForm);
        document.getElementById("cancelAddEvent").addEventListener("click", closeEventForm);

        addEventForm.addEventListener("submit", async event => {
            event.preventDefault();
            eventMessage.hidden = true;

            const title = eventTitle.value.trim();
            if (!title) {
                eventTitle.focus();
                showEventMessage("Enter a title for the event.");
                return;
            }
            eventDate.min = toISODate(new Date());
            if (!eventDate.value) {
                eventDate.focus();
                showEventMessage("Choose a date for the event.");
                return;
            }
            if (eventDate.value < eventDate.min) {
                eventDate.focus();
                showEventMessage("Choose today or a future date.");
                return;
            }
            if (!eventTime.value || !eventEndTime.value) {
                showEventMessage("Choose a start and end time for the event.");
                return;
            }
            if (eventEndTime.value <= eventTime.value) {
                eventEndTime.focus();
                showEventMessage("The end time must be after the start time.");
                return;
            }

            const attendees = [...eventAssignees.querySelectorAll('input[name="eventAssignee"]:checked')]
                .map(input => input.value);
            if (!attendees.length) {
                showEventMessage("Choose who this event is for.");
                return;
            }

            const newEvent = {
                id: `event-${Date.now()}-${Math.random().toString(36).slice(2)}`,
                title,
                date: eventDate.value,
                time: eventTime.value,
                endTime: eventEndTime.value,
                location: eventLocation.value.trim(),
                description: eventDescription.value.trim(),
                addedBy: householdData.user.name,
                attendees,
                scope: attendees.length === 1 && isMe(attendees[0])
                    ? "personal"
                    : "shared"
            };
            try {
                newEvent.id = await window.roomieCloud.addEvent(newEvent);
                // The household snapshot supplies personal and shared events alike.
            } catch (error) {
                console.error("Could not save the event.", error);
                showEventMessage("Could not save this event. Please try again.");
                return;
            }

            // Jump to the new event so it is visible straight away
            const eventDay = new Date(`${newEvent.date}T00:00:00`);
            viewYear = eventDay.getFullYear();
            viewMonth = eventDay.getMonth();
            selectedDate = newEvent.date;
            closeEventForm();
            setScope(newEvent.scope);
        });

        window.addEventListener("roomie:tasks-updated", render);

        window.addEventListener("roomie:events-updated", () => {
            householdData.calendar.shared = window.roomieCloud.events.map(event => ({
                ...event,
                kind: event.scope === "personal" ? "personal" : "family",
                owner: event.createdBy || event.addedBy
            }));
            render();
            openRequestedEvent();
            if (openEventId && !editingEvent) {
                renderDetail();
            }
        });

        window.addEventListener("roomie:local-events-updated", () => {
            loadSavedEvents();
            loadEventEdits();
            loadDeletedEvents();
            render();
            openRequestedEvent();
        });
        window.addEventListener("storage", event => {
            if ([calendarStorageKey, editsStorageKey, deletedStorageKey, storageKey("remindRoomieIncludeTasks")].includes(event.key) || event.key === null) {
                loadSavedEvents();
                loadEventEdits();
                loadDeletedEvents();
                render();
                openRequestedEvent();
            }
        });
        window.addEventListener("roomie:members-updated", () => {
            householdData.family = window.roomieCloud.members;
            renderEventAssignees();
            render();
            openRequestedEvent();
            if (openEventId && !editingEvent) {
                renderDetail();
            }
        });

        // --------------------------------
        // TIME FIELDS (type a time, or pick one from the suggestions)
        // --------------------------------

        const timeOptionsList = document.createElement("datalist");
        timeOptionsList.id = "timeOptions";
        for (let minutes = 0; minutes < 24 * 60; minutes += 30) {
            const option = document.createElement("option");
            const hh = String(Math.floor(minutes / 60)).padStart(2, "0");
            const mm = String(minutes % 60).padStart(2, "0");
            option.value = formatTime(`${hh}:${mm}`);
            timeOptionsList.append(option);
        }
        document.body.append(timeOptionsList);

        // Accepts "18:30", "6:30 pm", "6pm", "6:30p"; returns "HH:MM" or "" if invalid
        function parseTimeText(text) {
            const match = text.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(?:([ap])\.?\s*m?\.?)?$/i);
            if (!match) {
                return "";
            }

            let hours = Number(match[1]);
            const minutes = Number(match[2] || 0);
            const period = match[3]?.toLowerCase();

            if (minutes > 59) {
                return "";
            }
            if (period) {
                if (hours < 1 || hours > 12) {
                    return "";
                }
                hours = (hours % 12) + (period === "p" ? 12 : 0);
            } else if (hours > 23) {
                return "";
            }

            return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
        }

        function addOneHour(value) {
            const [hh, mm] = value.split(":").map(Number);
            return `${String((hh + 1) % 24).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
        }

        function createTimeField(input, mount, label, onChange) {
            const state = { hour: "", minute: "", period: "AM" };

            const text = document.createElement("input");
            text.type = "text";
            text.className = "cal-time-input";
            text.placeholder = "e.g. 6:30 PM";
            text.setAttribute("list", "timeOptions");
            text.setAttribute("aria-label", `${label}, type a time`);

            const controls = document.createElement("div");
            controls.className = "cal-time-controls";

            const hourSelect = document.createElement("select");
            hourSelect.className = "cal-time-select";
            hourSelect.setAttribute("aria-label", `${label} hour`);
            hourSelect.append(new Option("Hour", ""));
            for (let hour = 1; hour <= 12; hour++) {
                hourSelect.append(new Option(String(hour), String(hour)));
            }

            const minuteSelect = document.createElement("select");
            minuteSelect.className = "cal-time-select";
            minuteSelect.setAttribute("aria-label", `${label} minute`);
            minuteSelect.append(new Option("Min", ""));
            for (let minute = 0; minute < 60; minute++) {
                const mm = String(minute).padStart(2, "0");
                minuteSelect.append(new Option(mm, mm));
            }

            const periodGroup = document.createElement("div");
            periodGroup.className = "cal-period";
            periodGroup.setAttribute("role", "group");
            periodGroup.setAttribute("aria-label", `${label}, AM or PM`);
            const periodButtons = ["AM", "PM"].map(period => {
                const button = document.createElement("button");
                button.type = "button";
                button.className = "cal-period-button";
                button.textContent = period;
                button.dataset.period = period;
                button.addEventListener("click", () => {
                    state.period = period;
                    commit();
                });
                return button;
            });
            periodGroup.append(...periodButtons);

            controls.append(hourSelect, minuteSelect, periodGroup);
            mount.replaceChildren(text, controls);

            // The "HH:MM" value from the picker, or "" until an hour and minute are chosen
            function currentValue() {
                if (!state.hour || state.minute === "") {
                    return "";
                }
                const hour24 = (Number(state.hour) % 12) + (state.period === "PM" ? 12 : 0);
                return `${String(hour24).padStart(2, "0")}:${state.minute}`;
            }

            function render() {
                const value = currentValue();
                text.value = value ? formatTime(value) : "";
                text.classList.remove("is-invalid");
                hourSelect.value = state.hour;
                minuteSelect.value = state.minute;
                periodButtons.forEach(button => {
                    button.setAttribute("aria-pressed", String(button.dataset.period === state.period));
                });
            }

            function stateFrom(value) {
                if (!value) {
                    state.hour = "";
                    state.minute = "";
                    state.period = "AM";
                    return;
                }
                const [hh, mm] = value.split(":").map(Number);
                state.hour = String(hh % 12 || 12);
                state.minute = String(mm).padStart(2, "0");
                state.period = hh >= 12 ? "PM" : "AM";
            }

            // Called after the user changes something, so the value is saved and passed on
            function commit() {
                const value = currentValue();
                input.value = value;
                render();
                if (value && onChange) {
                    onChange(value);
                }
            }

            function setValue(value) {
                input.value = value;
                stateFrom(value);
                render();
            }

            hourSelect.addEventListener("change", () => {
                state.hour = hourSelect.value;
                commit();
            });

            minuteSelect.addEventListener("change", () => {
                state.minute = minuteSelect.value;
                commit();
            });

            text.addEventListener("change", () => {
                if (!text.value.trim()) {
                    setValue("");
                    return;
                }

                const parsed = parseTimeText(text.value);
                if (!parsed) {
                    input.value = "";
                    text.classList.add("is-invalid");
                    return;
                }

                stateFrom(parsed);
                commit();
            });

            setValue(input.value);

            return {
                setValue,
                refresh: () => setValue(input.value)
            };
        }

        const startTimeField = createTimeField(eventTime, document.getElementById("eventStartTimePicker"), "Start time", value => {
            // Default the end to one hour after the start if no end time is set yet
            if (!eventEndTime.value) {
                endTimeField.setValue(addOneHour(value));
            }
        });
        const endTimeField = createTimeField(eventEndTime, document.getElementById("eventEndTimePicker"), "End time");

        loadSavedEvents();
        loadEventEdits();
        loadDeletedEvents();
        renderEventAssignees();
        render();

    }


    // --------------------------------
    // TASKS PAGE
    // --------------------------------

    const taskRequests = document.getElementById("taskRequests");
    const taskRequestsSection = document.getElementById("taskRequestsSection");

    if (taskRequests) {
        const responseDrafts = new Map();
        const taskListView = document.getElementById("taskListView");
        const taskDetailView = document.getElementById("taskDetailView");
        const taskDetailHero = document.getElementById("taskDetailHero");
        const taskDetailCard = document.getElementById("taskDetailCard");
        const yourTasksList = document.getElementById("yourTasks");
        const allTasksList = document.getElementById("allTasks");
        const toggleAllTasksButton = document.getElementById("toggleAllTasks");
        const pastTasksList = document.getElementById("pastTasks");
        const togglePastTasksButton = document.getElementById("togglePastTasks");
        const yourTasksSection = document.getElementById("yourTasksSection");
        const feedbackView = document.getElementById("taskFeedback");
        const feedbackIcon = document.getElementById("taskFeedbackIcon");
        const feedbackTitle = document.getElementById("taskFeedbackTitle");
        const feedbackMessage = document.getElementById("taskFeedbackMessage");
        const feedbackTaskCard = document.getElementById("feedbackTaskCard");
        const addTaskButton = document.getElementById("openAddTask");
        const addTaskForm = document.getElementById("addTaskForm");
        const taskAssigneeOptions = document.getElementById("taskAssigneeOptions");
        const newTaskTitle = document.getElementById("newTaskTitle");
        const newTaskDate = document.getElementById("newTaskDate");
        const newTaskTime = document.getElementById("newTaskTime");
        const newTaskMessage = document.getElementById("newTaskMessage");
        const editTaskDialog = document.getElementById("editTaskDialog");
        const editTaskForm = document.getElementById("editTaskForm");
        const editTaskAssignees = document.getElementById("editTaskAssignees");
        const editTaskError = document.getElementById("editTaskError");
        const cancelEditTask = document.getElementById("cancelEditTask");
        const saveTaskChanges = document.getElementById("saveTaskChanges");
        const taskEditFields = {
            title: document.getElementById("editTaskTitle"),
            details: document.getElementById("editTaskDetails"),
            date: document.getElementById("editTaskDate"),
            time: document.getElementById("editTaskTime")
        };
        const deleteTaskDialog = document.getElementById("deleteTaskDialog");
        const deleteTaskText = document.getElementById("deleteTaskText");
        const deleteTaskError = document.getElementById("deleteTaskError");
        const cancelDeleteTask = document.getElementById("cancelDeleteTask");
        const confirmDeleteTask = document.getElementById("confirmDeleteTask");
        let familyMembers = [...householdData.family];
        let assignedTasks = [];
        let feedback = null;
        let openTaskId = null;
        let requestedTaskId = new URLSearchParams(window.location.search).get("task");
        let loadError = "";
        let allTasksExpanded = false;
        let pastTasksExpanded = false;
        let taskToDelete = null;
        let taskEdit = null;

        function memberId(member, index) {
            return member.id || `member-${index}`;
        }

        function allTasks() {
            return sortTasksByDueDate(assignedTasks.map(task => ({
                ...task,
                // A decline only shows as rejected for the person who declined; others still see it requested
                status: task.completed ? "completed"
                    : declinedByMe(task) && (task.status || "requested") === "requested" ? "rejected"
                        : task.status || "requested"
            })));
        }

        // A task you assigned to yourself can be completed before others respond
        function canCompleteOwnRequest(task) {
            return ["requested", "rejected"].includes(task.status) && isMe(task.assignedById || task.assignedBy) && isAssignedToCurrentUser(task);
        }

        function isAssignedToCurrentUser(task) {
            if (task.memberIds?.length) return task.memberIds.includes(window.roomieCloud.user.uid);
            const assignedNames = Array.isArray(task.assignedTo)
                ? task.assignedTo
                : String(task.assignedTo || "").split(",").map(name => name.trim());
            return assignedNames.includes(householdData.user.name) || assignedNames.includes("Household");
        }

        function taskAssignees(task) {
            const assignedNames = Array.isArray(task.assignedTo)
                ? task.assignedTo
                : String(task.assignedTo || "Household").split(",").map(name => name.trim()).filter(Boolean);
            const assigneesById = (task.memberIds || [])
                .map(id => familyMembers.find(person => person.id === id))
                .filter(Boolean);
            return assigneesById.length
                ? assigneesById
                : assignedNames
                    .map(name => familyMembers.find(person => person.name === name))
                    .filter(Boolean);
        }

        function makeTaskCardOpenable(card, task) {
            card.tabIndex = 0;
            card.setAttribute("role", "button");
            card.setAttribute("aria-label", `View task details: ${task.title}`);
            card.addEventListener("click", event => {
                if (event.target instanceof Element && event.target.closest("button, input, select, textarea, a, form")) {
                    return;
                }
                openTask(task.id);
            });
            card.addEventListener("keydown", event => {
                if (event.target !== card || !["Enter", " "].includes(event.key)) {
                    return;
                }
                event.preventDefault();
                openTask(task.id);
            });
        }

        async function updateTask(task, update, showFeedback = false) {
            try {
                await window.roomieCloud.updateTask(task.id, update);
                loadError = "";
                const updatedTask = {
                    ...task,
                    ...update,
                    ...(update.status === "completed" ? { completed: true } : {}),
                    ...(update.status && update.status !== "completed" ? { completed: false } : {})
                };
                assignedTasks = assignedTasks.map(item => item.id === task.id ? updatedTask : item);
                if (showFeedback) {
                    feedback = { task: updatedTask, status: update.status };
                    openTaskId = null;
                }
                renderTasks();
            } catch (error) {
                console.error("Could not save the household task update.", error);
                loadError = "Could not save this task update. Please try again.";
                renderTasks();
            }
        }

        function createTaskSummary(task, options = {}) {
            const canToggleCompletion = options.allowCompletion && isAssignedToCurrentUser(task) &&
                (["accepted", "completed"].includes(task.status) || canCompleteOwnRequest(task));
            const card = document.createElement("article");
            card.className = `task-list-card roomie-card roomie-task-card roomie-person-card${canToggleCompletion ? " task-completable" : ""}`;
            if (task.status === "completed") {
                card.classList.add("completed");
            }
 
            const assignedNames = Array.isArray(task.assignedTo)
                ? task.assignedTo
                : String(task.assignedTo || "Household").split(",").map(name => name.trim()).filter(Boolean);
            // Match by account first, so a renamed person keeps their color on old tasks
            const assignees = taskAssignees(task);

            // The card takes the color of the person the task is for, not the person who assigned it
            setMemberCardColor(card, assignees[0], "#ffffff");
 
            function buildAvatar(member, fallbackName) {
                const circle = createMemberAvatar(
                    member,
                    "task-list-avatar",
                    fallbackName?.charAt(0).toUpperCase() || "?",
                    "span",
                    "#e5f1ee"
                );
                circle.style.color = "#080808";
                if (member?.photo) {
                    const image = document.createElement("img");
                    image.src = member.photo;
                    image.alt = member.name;
                    image.style.cssText = "width:100%;height:100%;object-fit:cover;border-radius:50%;";
                    circle.style.overflow = "hidden";
                    circle.append(image);
                }
                circle.title = member?.name || fallbackName || "";
                return circle;
            }
 
            const avatar = document.createElement(canToggleCompletion ? "button" : "span");
            avatar.className = `task-list-avatars${canToggleCompletion ? " task-avatar-details" : ""}`;
            avatar.style.cssText = "display:flex;flex:0 0 auto;align-items:center;";
            if (canToggleCompletion) {
                avatar.type = "button";
                avatar.setAttribute("aria-label", `View task details: ${task.title}`);
                avatar.title = `Assigned to ${assignedNames.join(", ")}`;
                avatar.addEventListener("click", event => {
                    event.stopPropagation();
                    openTask(task.id);
                });
            } else {
                avatar.setAttribute("aria-label", `Assigned to ${assignedNames.join(", ")}`);
            }
            // Up to 3 people show their circle; with more, show 2 and a "+N" circle for the rest
            const shownAssignees = assignees.length > 3 ? assignees.slice(0, 2) : assignees;
            const avatarList = assignees.length
                ? shownAssignees.map(member => buildAvatar(member))
                : [buildAvatar(null, assignedNames[0])];
            if (assignees.length > shownAssignees.length) {
                const more = buildAvatar(null, "+");
                more.textContent = `+${assignees.length - shownAssignees.length}`;
                more.style.backgroundColor = "#eeeeee";
                avatarList.push(more);
            }
            // Three circles overlap a little more so they fit the row
            const overlap = avatarList.length === 3 ? "-14px" : "-8px";
            avatarList.forEach((circle, index) => {
                if (index > 0) {
                    circle.style.marginLeft = overlap;
                }
                avatar.append(circle);
            });
 
            const details = document.createElement("span");
            details.className = "task-list-details";
            const title = document.createElement("strong");
            title.textContent = task.title;
            const due = formatTaskDue(task).replace(/^Due /, "");
            const dueText = document.createElement("span");
            dueText.className = "roomie-due-date";
            dueText.textContent = due;
            details.append(title, dueText);
            details.append(createAttribution(assignedByName(task), "span"));

            appendTaskOverdue(card, task);

            if (canToggleCompletion) {
                const checkbox = document.createElement("input");
                checkbox.className = "task-completion-toggle";
                checkbox.type = "checkbox";
                checkbox.checked = task.status === "completed";
                checkbox.setAttribute("aria-label", `Mark ${task.title} as ${task.status === "completed" ? "not complete" : "complete"}`);
                checkbox.addEventListener("change", () => {
                    updateTask(task, { status: checkbox.checked ? "completed" : (task.previousStatus || "accepted") });
                });
                card.append(checkbox);
                card.addEventListener("click", event => {
                    if (event.target instanceof Element && event.target.closest("button, input")) return;
                    updateTask(task, { status: task.status === "completed" ? "accepted" : "completed" });
                });
            } else if (task.status === "completed") {
                const status = document.createElement("span");
                status.className = "status completed";
                status.textContent = "Completed";
                card.append(status);
            } else if (options.showStatus && task.status !== "completed") {
                const status = document.createElement("span");
                status.className = `status ${task.status}`;
                status.textContent = task.status.charAt(0).toUpperCase() + task.status.slice(1);
                card.append(status);
            }
 
            card.prepend(avatar, details);
            if (options.openable !== false && !canToggleCompletion) {
                makeTaskCardOpenable(card, task);
            }
            return card;
        }

        function renderRequest(task) {
            const card = document.createElement("article");
            card.className = "task-request-card roomie-card roomie-task-card roomie-person-card";
            const assignees = taskAssignees(task);
            const assignee = assignees.find(member => member.id === meId) || assignees[0];
            setMemberCardColor(card, assignee, "#ffffff");

            const title = document.createElement("h3");
            title.className = "task-request-title";
            title.textContent = task.title;
            const assignedBy = createAttribution(assignedByName(task));
            assignedBy.classList.add("task-assigned-by");
            const due = document.createElement("p");
            due.className = "task-due roomie-due-date";
            due.textContent = formatTaskDue(task);

            appendTaskOverdue(card, task);

            const actions = document.createElement("div");
            actions.className = "task-request-actions";
            const busy = Boolean(responseDrafts.get(task.id)?.busy);
            [["Accept", "accept-task", "accepted"], ["Reject", "reject-task", "rejected"]]
                .forEach(([label, className, action]) => {
                    const button = document.createElement("button");
                    button.className = `task-action-button ${className}`;
                    button.type = "button";
                    button.textContent = label;
                    button.disabled = busy;
                    button.addEventListener("click", () => openResponse(action));
                    actions.append(button);
                });

            function openResponse(action) {
                const previous = responseDrafts.get(task.id);
                const draft = {
                    reason: previous?.reason || "",
                    date: previous?.date ?? task.date ?? "",
                    time: previous?.time ?? task.time ?? "",
                    action, error: "", busy: false
                };
                // Accepting sends right away; reject needs an explanation first
                if (action === "accepted") {
                    responseDrafts.set(task.id, draft);
                    sendTaskResponse(task, draft, "");
                    return;
                }
                responseDrafts.set(task.id, draft);
                renderTasks();
                document.getElementById(`response-reason-${task.id}`)?.focus();
            }

            const rescheduleButton = document.createElement("button");
            rescheduleButton.className = "task-action-button reschedule-task";
            rescheduleButton.type = "button";
            rescheduleButton.textContent = "Reschedule";
            rescheduleButton.disabled = busy;
            rescheduleButton.addEventListener("click", () => openResponse("rescheduled"));

            card.append(title, assignedBy, due, actions, rescheduleButton);
            const draft = responseDrafts.get(task.id);
            if (draft?.action === "accepted") {
                // Accepts are sent automatically, so only a failed send is shown here
                if (draft.error) {
                    const error = document.createElement("p");
                    error.className = "family-message task-response-error";
                    error.setAttribute("role", "alert");
                    error.textContent = draft.error;
                    card.append(error);
                }
            } else if (draft) {
                card.append(createResponseForm(task, draft));
            }
            makeTaskCardOpenable(card, task);
            return card;
        }

        function createResponseForm(task, draft) {
            const form = document.createElement("form");
            form.className = "task-response-form";
            // Only reject and reschedule use this form; accepting is sent directly
            const rescheduling = draft.action === "rescheduled";
            if (rescheduling) {
                [["date", "New due date"], ["time", "New due time"]].forEach(([type, text]) => {
                    const label = document.createElement("label");
                    label.textContent = text;
                    const input = document.createElement("input");
                    input.type = type;
                    input.id = `response-${type}-${task.id}`;
                    input.value = draft[type];
                    input.required = type === "date";
                    input.disabled = draft.busy;
                    input.addEventListener("input", () => { draft[type] = input.value; });
                    label.append(input);
                    form.append(label);
                });
            }

            const reasonLabel = document.createElement("label");
            reasonLabel.className = "task-response-reason";
            reasonLabel.textContent = rescheduling ? "Why are you rescheduling?" : "Why are you rejecting this task?";
            const reason = document.createElement("textarea");
            reason.id = `response-reason-${task.id}`;
            reason.required = true;
            reason.maxLength = 1000;
            reason.rows = 3;
            reason.value = draft.reason;
            reason.disabled = draft.busy;
            reason.placeholder = "Explain your reason to the person who assigned this task.";
            reason.addEventListener("input", () => { draft.reason = reason.value; });
            reasonLabel.append(reason);

            const help = document.createElement("p");
            help.className = "form-help task-response-help";
            help.textContent = `Your explanation will be sent to ${nameOf(task.assignedById || task.assignedBy) || "the person who assigned this task"}.`;
            form.append(reasonLabel, help);
            const error = document.createElement("p");
            error.className = "family-message task-response-error";
            error.setAttribute("role", "alert");
            error.hidden = !draft.error;
            error.textContent = draft.error;
            const send = document.createElement("button");
            send.type = "submit";
            send.id = `response-submit-${task.id}`;
            send.className = "task-action-button accept-task";
            send.textContent = draft.busy ? "Sending…" : rescheduling ? "Save new time" : "Send rejection";
            send.disabled = draft.busy;
            const cancel = document.createElement("button");
            cancel.type = "button";
            cancel.className = "task-action-button reject-task";
            cancel.textContent = "Cancel";
            cancel.disabled = draft.busy;
            cancel.addEventListener("click", () => { responseDrafts.delete(task.id); renderTasks(); });
            form.append(error, send, cancel);
            form.addEventListener("submit", async event => {
                event.preventDefault();
                if (draft.busy) return;
                const explanation = reason?.value.trim() ?? "";
                if (reason && (!explanation || explanation.length > 1000)) {
                    draft.error = "Enter an explanation between 1 and 1000 characters.";
                    error.textContent = draft.error;
                    error.hidden = false;
                    reason.focus();
                    return;
                }
                await sendTaskResponse(task, draft, explanation);
            });
            return form;
        }

        // Small popup after accept, reject or reschedule; hides itself after two seconds unless closed sooner
        let responsePopupTimer = null;
        function showResponsePopup(message) {
            clearTimeout(responsePopupTimer);
            document.getElementById("taskResponsePopup")?.remove();
            const popup = document.createElement("div");
            popup.id = "taskResponsePopup";
            popup.className = "task-response-popup";
            popup.setAttribute("role", "status");
            const text = document.createElement("span");
            text.textContent = message;
            const close = document.createElement("button");
            close.type = "button";
            close.className = "task-response-popup-close";
            close.setAttribute("aria-label", "Close");
            close.textContent = "×";
            const dismiss = () => {
                clearTimeout(responsePopupTimer);
                popup.remove();
            };
            close.addEventListener("click", dismiss);
            popup.append(text, close);
            document.body.append(popup);
            responsePopupTimer = setTimeout(dismiss, 2000);
        }

        // Sends accept, reject or reschedule for a task, then shows the result
        async function sendTaskResponse(task, draft, explanation) {
            const accepting = draft.action === "accepted";
            const rescheduling = draft.action === "rescheduled";
            draft.busy = true;
            draft.error = "";
            renderTasks();
            try {
                const result = await window.roomieCloud.respondToTask(task.id, {
                    action: draft.action, reason: explanation,
                    ...(rescheduling ? { date: draft.date, time: draft.time } : {})
                });
                responseDrafts.delete(task.id);
                loadError = "";
                const messages = { accepted: "Task accepted!", rescheduled: "Task rescheduled", rejected: "Task declined" };
                showResponsePopup(messages[draft.action]);
            } catch (error) {
                console.error("Could not send the task response.", error);
                draft.busy = false;
                draft.error = (accepting ? "Could not send your acceptance. " : "Could not send your explanation. ") + (error.code === "permission-denied"
                    ? "Check your household access and try again."
                    : error.message || "Please try again.");
                loadError = draft.error;
            }
            renderTasks();
        }

        function openTask(id) {
            openTaskId = id;
            feedback = null;
            document.body.classList.remove("show-task-feedback");
            renderTaskDetail();
            window.scrollTo(0, 0);
        }

        function closeTaskDetail() {
            openTaskId = null;
            taskDetailView.hidden = true;
            taskListView.hidden = false;
            renderTasks();
        }

        function openTaskEditor(task) {
            const due = new Date(taskDueDateTime(task));
            const time = String(task.time || task.dueTime || "");
            const date = Number.isFinite(due.getTime())
                ? `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, "0")}-${String(due.getDate()).padStart(2, "0")}`
                : "";
            const values = {
                title: task.title,
                details: task.details || task.description || "",
                date,
                time: time ? time.padStart(5, "0") : ""
            };
            for (const [key, field] of Object.entries(taskEditFields)) field.value = values[key];
            const assignedNames = Array.isArray(task.assignedTo) ? task.assignedTo : String(task.assignedTo || "").split(",");
            const memberIds = task.memberIds?.length ? task.memberIds
                : assignedNames.some(name => name.trim() === "Household") ? familyMembers.map(member => member.id)
                    : taskAssignees(task).map(member => member.id);
            renderAssigneeOptions(memberIds, editTaskAssignees);
            taskEdit = { id: task.id, initial: new FormData(editTaskForm) };
            editTaskError.hidden = true;
            editTaskDialog.showModal();
        }

        function renderTaskDetail() {
            const task = allTasks().find(item => item.id === openTaskId);
            if (!task) {
                closeTaskDetail();
                return;
            }

            const assignees = taskAssignees(task);
            setMemberCardColor(taskDetailHero, assignees[0], "#ffffff");
            taskDetailHero.replaceChildren();

            const top = document.createElement("div");
            top.className = "cal-hero-top";
            const label = document.createElement("p");
            label.className = "cal-form-label";
            label.textContent = "Task";
            top.append(label);

            const body = document.createElement("div");
            body.className = "cal-hero-body";
            const title = document.createElement("h2");
            title.className = "cal-hero-title";
            title.textContent = task.title;

            const normalizedStatus = String(task.status || "requested").toLowerCase();
            body.append(title, createDetailHeroDate("Due", formatTaskDueDate(task)));
            taskDetailHero.append(top, body);

            const assignedTo = assignees.length
                ? assignees.map(member => member.name).join(", ")
                : (Array.isArray(task.assignedTo) ? task.assignedTo.join(", ") : task.assignedTo) || "Household";
            const rows = [
                ["fa-calendar-day", "Due", formatTaskDueDate(task)]
            ];
            const dueTime = formatTaskDueTime(task);
            if (dueTime) {
                rows.push(["fa-clock", "Time", dueTime]);
            }
            rows.push(
                ["fa-circle-check", "Status", normalizedStatus.charAt(0).toUpperCase() + normalizedStatus.slice(1)],
                ["fa-user-group", "Assigned to", assignedTo],
                ["fa-user", "Added by", assignedByName(task)],
                ["fa-align-left", "Details", task.details || task.description || "No details"]
            );
            renderDetailRows(taskDetailCard, rows);

            const isCreator = window.roomieCloud.isTaskCreator?.(task);
            if (isCreator) {
                const editButton = document.createElement("button");
                editButton.type = "button";
                editButton.className = "task-action-button reject-task task-detail-completion";
                editButton.textContent = "Edit task";
                editButton.addEventListener("click", () => openTaskEditor(task));
                taskDetailCard.append(editButton);
            }

            if (isAssignedToCurrentUser(task) && (["accepted", "completed"].includes(normalizedStatus) || canCompleteOwnRequest(task))) {
                const completionButton = document.createElement("button");
                completionButton.type = "button";
                completionButton.className = "task-action-button accept-task task-detail-completion";
                completionButton.textContent = normalizedStatus === "completed" ? "Mark as incomplete" : "Mark as complete";
                completionButton.addEventListener("click", () => {
                    updateTask(task, { status: normalizedStatus === "completed" ? (task.previousStatus || "accepted") : "completed" });
                });
                taskDetailCard.append(completionButton);
            }

            if (isCreator || normalizedStatus === "completed") {
                const deleteButton = document.createElement("button");
                deleteButton.type = "button";
                deleteButton.className = "task-action-button task-detail-completion task-detail-delete";
                deleteButton.textContent = "Delete task";
                deleteButton.addEventListener("click", () => {
                    taskToDelete = task;
                    deleteTaskText.textContent = `Delete "${task.title}" for everyone in the household? This can't be undone.`;
                    deleteTaskError.hidden = true;
                    deleteTaskDialog.showModal();
                });
                taskDetailCard.append(deleteButton);
            }

            if (loadError) {
                const errorNotice = document.createElement("p");
                errorNotice.className = "family-message";
                errorNotice.setAttribute("role", "alert");
                errorNotice.textContent = loadError;
                taskDetailCard.append(errorNotice);
            }

            taskListView.hidden = true;
            taskDetailView.hidden = false;
            feedbackView.hidden = true;
        }

        function renderFeedback() {
            const accepted = feedback.status === "accepted";
            const rescheduled = feedback.status === "rescheduled";
            feedbackView.hidden = false;
            taskListView.hidden = true;
            document.body.classList.add("show-task-feedback");
            feedbackIcon.innerHTML = accepted
                ? '<i class="fa-solid fa-check" aria-hidden="true"></i>'
                : rescheduled ? '<i class="fa-solid fa-calendar-days" aria-hidden="true"></i>'
                    : '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
            feedbackTitle.textContent = accepted ? "Task accepted!" : rescheduled ? "Task rescheduled" : "Task declined";
            const recipient = nameOf(feedback.recipientId);
            feedbackMessage.textContent = accepted
                ? `Your acceptance was sent to ${recipient}. ${feedback.task.title} is now in Your Tasks.`
                : `Your explanation was sent to ${recipient}.`;
            feedbackTaskCard.replaceChildren(createTaskSummary({
                ...feedback.task,
                status: accepted ? "accepted" : rescheduled ? "requested" : "rejected"
            }, { showStatus: true, openable: false }));
        }

        function renderTasks() {
            const active = document.activeElement;
            const restoreId = active?.id?.startsWith("response-") ? active.id : null;
            const selection = restoreId && typeof active.selectionStart === "number"
                ? [active.selectionStart, active.selectionEnd] : null;
            taskRequests.replaceChildren();
            yourTasksList.replaceChildren();
            allTasksList.replaceChildren();
            pastTasksList.replaceChildren();
            const tasks = allTasks();
            const pastTasks = tasks.filter(task =>
                task.status === "completed" && isTaskPastDue(task)
            );
            const activeTasks = tasks.filter(task => !pastTasks.includes(task));
            // Only requests from someone else appear here; self-assigned tasks don't need a response
            const requests = activeTasks.filter(task =>
                task.status === "requested" && isAssignedToCurrentUser(task) &&
                !isMe(task.assignedById || task.assignedBy) && !declinedByMe(task)
            );
            // Tasks you assigned to yourself stay in your list until they're done, even if others decline them
            const mine = activeTasks.filter(task =>
                isAssignedToCurrentUser(task) && (["accepted", "completed"].includes(task.status) ||
                    (["requested", "rejected"].includes(task.status) && isMe(task.assignedById || task.assignedBy)))
            );

            taskRequestsSection.hidden = requests.length === 0 && !loadError;
            requests.forEach(task => taskRequests.append(renderRequest(task)));

            if (mine.length) {
                mine.forEach(task => yourTasksList.append(createTaskSummary(task, { allowCompletion: true })));
            } else {
                const empty = document.createElement("p");
                empty.className = "empty-chores";
                empty.textContent = "You're all caught up. No tasks assigned to you right now.";
                yourTasksList.append(empty);
            }
            yourTasksSection.hidden = false;
            activeTasks.forEach(task => allTasksList.append(createTaskSummary(task, {
                allowCompletion: true,
                showStatus: true
            })));

            if (pastTasks.length) {
                pastTasks.forEach(task => pastTasksList.append(createTaskSummary(task, {
                    allowCompletion: true,
                    showStatus: true
                })));
            } else {
                const empty = document.createElement("p");
                empty.className = "empty-chores";
                empty.textContent = "No completed past-due tasks yet.";
                pastTasksList.append(empty);
            }
            pastTasksList.hidden = !pastTasksExpanded;
            togglePastTasksButton.setAttribute("aria-expanded", String(pastTasksExpanded));
            allTasksList.hidden = !allTasksExpanded;
            toggleAllTasksButton.setAttribute("aria-expanded", String(allTasksExpanded));

            if (loadError) {
                const errorNotice = document.createElement("p");
                errorNotice.className = "family-message";
                errorNotice.textContent = loadError;
                taskRequests.append(errorNotice);
            }

            if (feedback) {
                renderFeedback();
            } else if (openTaskId) {
                renderTaskDetail();
            } else {
                feedbackView.hidden = true;
                taskDetailView.hidden = true;
                taskListView.hidden = false;
            }
            if (restoreId) {
                const restore = document.getElementById(restoreId);
                restore?.focus();
                if (restore && selection) restore.setSelectionRange(...selection);
            }
        }

        function renderAssigneeOptions(selectedIds = [], container = taskAssigneeOptions) {
            container.replaceChildren();
            appendAddAllButton(container);
            familyMembers.forEach((member, index) => {
                const label = document.createElement("label");
                label.className = "task-assignee-option";
                const checkbox = document.createElement("input");
                checkbox.type = "checkbox";
                checkbox.name = "assignees";
                checkbox.value = memberId(member, index);
                checkbox.defaultChecked = selectedIds.includes(checkbox.value);
                checkbox.checked = checkbox.defaultChecked;
                const name = document.createElement("span");
                name.textContent = member.name;
                label.append(checkbox, name);
                container.append(label);
            });
        }

        function loadTasks() {
            loadError = "";
            familyMembers = window.roomieCloud.members.length
                ? [...window.roomieCloud.members]
                : [...householdData.family];
            assignedTasks = [...window.roomieCloud.tasks];

            const selected = [...taskAssigneeOptions.querySelectorAll('input:checked')].map(input => input.value);
            renderAssigneeOptions(selected);
            if (requestedTaskId && assignedTasks.some(task => task.id === requestedTaskId)) {
                openTaskId = requestedTaskId;
                requestedTaskId = null;
            }
            renderTasks();
        }

        document.getElementById("backToTasks").addEventListener("click", () => {
            feedback = null;
            document.body.classList.remove("show-task-feedback");
            renderTasks();
        });
        document.getElementById("backFromTaskDetails").addEventListener("click", closeTaskDetail);
        cancelEditTask.addEventListener("click", () => editTaskDialog.close());
        editTaskDialog.addEventListener("cancel", event => {
            if (saveTaskChanges.disabled) event.preventDefault();
        });
        editTaskForm.addEventListener("submit", async event => {
            event.preventDefault();
            if (saveTaskChanges.disabled || !taskEdit) return;
            editTaskError.hidden = true;
            const data = new FormData(editTaskForm);
            const changes = {};
            for (const key of Object.keys(taskEditFields)) {
                if (data.get(key) !== taskEdit.initial.get(key)) changes[key] = data.get(key).trim();
            }
            if (changes.title === "") {
                editTaskError.textContent = "Enter a task name.";
                editTaskError.hidden = false;
                taskEditFields.title.focus();
                return;
            }
            const memberIds = data.getAll("assignees");
            const initialAssignees = taskEdit.initial.getAll("assignees");
            if (memberIds.length !== initialAssignees.length || memberIds.some(id => !initialAssignees.includes(id))) {
                if (!memberIds.length) {
                    editTaskError.textContent = "Select at least one household member.";
                    editTaskError.hidden = false;
                    return;
                }
                changes.memberIds = memberIds;
            }
            if (!Object.keys(changes).length) {
                editTaskDialog.close();
                return;
            }

            saveTaskChanges.disabled = true;
            cancelEditTask.disabled = true;
            try {
                await window.roomieCloud.editCreatedTask(taskEdit.id, changes);
                editTaskDialog.close();
            } catch (error) {
                console.error("Could not edit the task.", error);
                editTaskError.textContent = "Could not save your changes. Please try again.";
                editTaskError.hidden = false;
            } finally {
                saveTaskChanges.disabled = false;
                cancelEditTask.disabled = false;
            }
        });
        deleteTaskDialog.addEventListener("cancel", event => {
            if (confirmDeleteTask.disabled) event.preventDefault();
        });
        confirmDeleteTask.addEventListener("click", async () => {
            if (confirmDeleteTask.disabled || !taskToDelete) return;
            const task = taskToDelete;
            confirmDeleteTask.disabled = true;
            cancelDeleteTask.disabled = true;
            deleteTaskError.hidden = true;
            try {
                await window.roomieCloud.deleteTask(task.id);
            } catch (error) {
                console.error("Could not delete the task.", error);
                deleteTaskError.textContent = "Could not delete this task. Please try again.";
                deleteTaskError.hidden = false;
                return;
            } finally {
                confirmDeleteTask.disabled = false;
                cancelDeleteTask.disabled = false;
            }
            assignedTasks = assignedTasks.filter(item => item.id !== task.id);
            deleteTaskDialog.close();
            closeTaskDetail();
            (isTaskPastDue(task) ? togglePastTasksButton : toggleAllTasksButton).focus();
        });
        togglePastTasksButton.addEventListener("click", () => {
            pastTasksExpanded = !pastTasksExpanded;
            pastTasksList.hidden = !pastTasksExpanded;
            togglePastTasksButton.setAttribute("aria-expanded", String(pastTasksExpanded));
        });

        toggleAllTasksButton.addEventListener("click", () => {
            allTasksExpanded = !allTasksExpanded;
            allTasksList.hidden = !allTasksExpanded;
            toggleAllTasksButton.setAttribute("aria-expanded", String(allTasksExpanded));
        });

        const taskDateError = "Choose today or a future date.";
        function updateNewTaskDateMinimum() {
            newTaskDate.min = toISODate(new Date());
        }

        function showNewTaskDateError() {
            newTaskMessage.textContent = taskDateError;
            newTaskMessage.hidden = false;
        }

        updateNewTaskDateMinimum();
        addTaskButton.addEventListener("click", updateNewTaskDateMinimum);
        newTaskDate.addEventListener("focus", updateNewTaskDateMinimum);
        newTaskDate.addEventListener("invalid", () => {
            updateNewTaskDateMinimum();
            if (newTaskDate.value && newTaskDate.value < newTaskDate.min) showNewTaskDateError();
        });
        newTaskDate.addEventListener("input", () => {
            if (newTaskMessage.textContent === taskDateError) newTaskMessage.hidden = true;
        });

        addTaskForm.addEventListener("submit", async event => {
            event.preventDefault();
            newTaskMessage.hidden = true;
            const title = newTaskTitle.value.trim();
            const date = newTaskDate.value;
            updateNewTaskDateMinimum();
            if (date && date < newTaskDate.min) {
                showNewTaskDateError();
                newTaskDate.focus();
                return;
            }
            const memberIds = [...taskAssigneeOptions.querySelectorAll('input[name="assignees"]:checked')]
                .map(input => input.value);
            if (!title) {
                newTaskMessage.textContent = "Enter a task name.";
                newTaskMessage.hidden = false;
                newTaskTitle.focus();
                return;
            }
            if (!memberIds.length) {
                newTaskMessage.textContent = "Select at least one family member.";
                newTaskMessage.hidden = false;
                return;
            }

            const assignedTo = familyMembers
                    .filter((member, index) => memberIds.includes(memberId(member, index)))
                    .map(member => member.name)
                    .join(", ");
            // Assigning only yourself needs no response, so it starts accepted
            const onlyMe = memberIds.length === 1 && memberIds[0] === meId;
            try {
                await window.roomieCloud.addTask(title, assignedTo, date, {
                    memberIds,
                    assignedBy: householdData.user.name,
                    assignedById: meId,
                    date,
                    time: newTaskTime.value,
                    status: onlyMe ? "accepted" : "requested"
                });
                addTaskForm.reset();
                renderAssigneeOptions();
                addTaskForm.hidden = true;
                addTaskButton.setAttribute("aria-expanded", "false");
            } catch (error) {
                console.error("Could not save the new household task.", error);
                newTaskMessage.textContent = "Could not save this task. Please try again.";
                newTaskMessage.hidden = false;
            }
        });

        window.addEventListener("roomie:tasks-updated", loadTasks);
        window.addEventListener("roomie:members-updated", loadTasks);

        loadTasks();
        watchTaskDeadlines();
    }


    // --------------------------------
    // FAMILY PAGE
    // --------------------------------

    // --------------------------------
    // SETTINGS PAGE
    // --------------------------------

    const settingsPage = document.getElementById("settingsPage");

    if (settingsPage) {
        const nameForm = document.getElementById("settingsNameForm");
        const nameInput = document.getElementById("settingsName");
        const colorGrid = document.getElementById("settingsColors");
        const nameSettingsMessage = document.getElementById("nameSettingsMessage");
        const colorSettingsMessage = document.getElementById("colorSettingsMessage");

        function showSettingsMessage(messageElement, message, isError = false) {
            messageElement.textContent = message;
            messageElement.classList.toggle("is-error", isError);
            messageElement.hidden = false;
        }

        // Each color can belong to one person; taken colors are shown but disabled
        function renderColors() {
            const me = memberFor(meId);
            colorGrid.replaceChildren();

            householdData.colorPalette.forEach(swatch => {
                const owner = householdData.family.find(member =>
                    member.id !== meId && member.color === swatch.color
                );

                const button = document.createElement("button");
                button.type = "button";
                button.className = "color-swatch";
                button.style.backgroundColor = swatch.color;
                button.setAttribute("aria-pressed", String(me?.color === swatch.color));
                button.disabled = Boolean(owner);
                button.title = owner ? `Taken by ${owner.name}` : "Use this color";
                button.setAttribute("aria-label", owner ? `Taken by ${owner.name}` : "Use this color");
                button.addEventListener("click", () => saveColor(swatch.color));
                colorGrid.append(button);
            });
        }

        function renderName() {
            if (document.activeElement !== nameInput) {
                nameInput.value = memberFor(meId)?.name || householdData.user.name;
            }
        }

        async function saveColor(color) {
            try {
                await window.roomieCloud.updateProfile({ color });
                showSettingsMessage(colorSettingsMessage, "Color saved.");
            } catch (error) {
                console.error("Could not save the color.", error);
                showSettingsMessage(colorSettingsMessage, "Could not save your color. Please try again.", true);
            }
        }

        nameForm.addEventListener("submit", async event => {
            event.preventDefault();
            const name = nameInput.value.trim();
            if (!name) {
                nameInput.focus();
                showSettingsMessage(nameSettingsMessage, "Enter a name.", true);
                return;
            }

            try {
                await window.roomieCloud.updateProfile({ displayName: name });
                householdData.user.name = name;
                showSettingsMessage(nameSettingsMessage, "Name saved.");
            } catch (error) {
                console.error("Could not save the name.", error);
                showSettingsMessage(nameSettingsMessage, "Could not save your name. Please try again.", true);
            }
        });

        const includeTasksToggle = document.getElementById("includeTasksToggle");
        const toggleSettingsMessage = document.getElementById("toggleSettingsMessage");
        const includeTasksKey = storageKey("remindRoomieIncludeTasks");
        includeTasksToggle.checked = localStorage.getItem(includeTasksKey) === "on";
        includeTasksToggle.addEventListener("change", () => {
            try {
                localStorage.setItem(includeTasksKey, includeTasksToggle.checked ? "on" : "off");
                showSettingsMessage(toggleSettingsMessage, "Calendar setting saved.");
            } catch (error) {
                console.error("Could not save the calendar setting.", error);
                includeTasksToggle.checked = !includeTasksToggle.checked;
                showSettingsMessage(toggleSettingsMessage, "Could not save this setting. Please try again.", true);
            }
        });

        function renderSettings() {
            renderName();
            renderColors();
        }

        window.addEventListener("roomie:members-updated", renderSettings);
        renderSettings();
    }

    const familyList = document.getElementById("familyList");

    if (familyList) {
        const cloud = window.roomieCloud;
        const memberForm = document.getElementById("memberForm");
        const addMemberButton = document.getElementById("addMemberButton");
        const memberEmail = document.getElementById("memberEmail");
        const familyMessage = document.getElementById("familyMessage");
        const removeMemberDialog = document.getElementById("removeMemberDialog");
        const removeMemberText = document.getElementById("removeMemberText");
        const removeMemberError = document.getElementById("removeMemberError");
        const cancelRemoveMember = document.getElementById("cancelRemoveMember");
        const confirmRemoveMember = document.getElementById("confirmRemoveMember");
        let memberToRemove = null;
        let familyMembers = cloud.members.length
            ? [...cloud.members]
            : [...householdData.family];

        function showFamilyMessage(message) {
            familyMessage.textContent = message;
            familyMessage.hidden = false;
        }

        function renderFamilyMembers() {
            familyList.replaceChildren();
            familyMembers.forEach(member => {
                const card = document.createElement("div");
                card.className = "task-card roomie-card roomie-person-card";
                setMemberCardColor(card, member, "#ffffff");
                const avatar = createMemberAvatar(
                    member,
                    "task-avatar",
                    member.name.charAt(0).toUpperCase(),
                    "div",
                    "#e7d9f5"
                );
                const info = document.createElement("div");
                info.className = "task-info";
                const name = document.createElement("h4");
                name.textContent = member.name;
                info.append(name);
                const isHead = member.id === cloud.headId;
                const roleText = isHead ? (member.id === meId ? "Head of family · You" : "Head of family") : member.role;
                if (roleText) {
                    const role = document.createElement("p");
                    role.textContent = roleText;
                    info.append(role);
                }
                card.append(avatar, info);
                if (cloud.headId === meId && member.id !== meId) {
                    const remove = document.createElement("button");
                    remove.className = "task-action-button task-detail-delete family-remove-member";
                    remove.type = "button";
                    remove.textContent = "Remove";
                    remove.setAttribute("aria-label", `Remove ${member.name}`);
                    remove.addEventListener("click", () => {
                        memberToRemove = member;
                        removeMemberText.textContent = `Remove ${member.name} from your family circle? They’ll lose access to the household.`;
                        removeMemberError.hidden = true;
                        removeMemberDialog.showModal();
                    });
                    card.append(remove);
                }
                familyList.append(card);
            });
        }

        renderFamilyMembers();

        removeMemberDialog.addEventListener("cancel", event => {
            if (confirmRemoveMember.disabled) event.preventDefault();
        });
        confirmRemoveMember.addEventListener("click", async () => {
            if (!memberToRemove || confirmRemoveMember.disabled) return;
            const member = memberToRemove;
            removeMemberError.hidden = true;
            cancelRemoveMember.disabled = true;
            confirmRemoveMember.disabled = true;
            try {
                await cloud.removeMember(member.id);
                removeMemberDialog.close();
                showFamilyMessage(`${member.name} was removed from your family circle.`);
                addMemberButton.focus();
            } catch (error) {
                console.error("Could not remove the household member.", error);
                removeMemberError.textContent = "Could not remove this member. Please try again.";
                removeMemberError.hidden = false;
            } finally {
                cancelRemoveMember.disabled = false;
                confirmRemoveMember.disabled = false;
            }
        });

        memberForm.addEventListener("submit", async event => {
            event.preventDefault();
            familyMessage.hidden = true;
            try {
                const email = memberEmail.value.trim();
                const code = await window.roomieCloud.createInvitation(email);
                showFamilyMessage(`Send ${email} the household ID ${window.roomieCloud.householdId} and one-time invitation code ${code}.`);
                memberForm.reset();
                memberForm.hidden = true;
                addMemberButton.setAttribute("aria-expanded", "false");
                addMemberButton.focus();
            } catch (error) {
                console.error("Could not create the household invitation.", error);
                showFamilyMessage("Could not create an invitation. Confirm the email and try again.");
            }
        });

        window.addEventListener("roomie:members-updated", () => {
            familyMembers = [...cloud.members];
            householdData.family = familyMembers;
            renderFamilyMembers();
        });
    }


});
