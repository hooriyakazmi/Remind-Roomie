const { test, expect } = require('@playwright/test');

test.beforeEach(async ({ context }) => {
  await context.route('https://cdnjs.cloudflare.com/**', route => route.abort());
  await context.route('**/js/firebase-app.js', route => route.fulfill({
    contentType: 'application/javascript',
    body: `
      const uid = 'alice';
      const members = [
        { id: 'alice', name: 'Alice', initials: 'A' },
        { id: 'bob', name: 'Bob', initials: 'B' }
      ];
      const read = key => JSON.parse(localStorage.getItem(key) || '[]');
      function subscribe(sync) {
        sync();
        window.addEventListener('test:notifications', sync);
        return () => window.removeEventListener('test:notifications', sync);
      }
      window.householdData.user = { name: 'Alice', initials: 'A' };
      window.householdData.family = members;
      window.householdData.calendar = { personal: [], housemates: [], shared: [] };
      window.householdData.tasks = [];
      window.roomieCloud = {
        householdId: 'test-home', user: { uid }, members, events: [], tasks: [],
        tasksLoaded: true, eventsLoaded: true, stop: [],
        watchNotifications(_count, callback) {
          callback([]);
          return () => {};
        },
        async markNotificationsRead() {},
        watchChats(callback) {
          return subscribe(() => callback(read('test:chats')));
        },
        watchMessages(chatId, count, callback) {
          const key = chatId ? 'test:messages:' + chatId : 'test:household-messages';
          return subscribe(() => callback(read(key).slice(-count).map(message => ({
            ...message,
            createdAt: { toDate: () => new Date(message.createdAt) }
          }))));
        }
      };
      window.roomieHouseholdReady = Promise.resolve(window.roomieCloud);
      window.roomieCloud.membersReady = Promise.resolve();
    `
  }));
});

test('Home bell counts new assigned tasks, events, and incoming messages as unread', async ({ page }) => {
  await page.goto('/index.html');
  await page.waitForTimeout(20);
  await page.evaluate(() => {
    const now = Date.now();
    window.roomieCloud.tasks = [{
      id: 'task-1', title: 'Take out recycling', memberIds: ['alice'],
      assignedById: 'bob', createdAt: now, status: 'requested'
    }];
    window.dispatchEvent(new Event('roomie:tasks-updated'));
    window.roomieCloud.events = [{
      id: 'event-1', title: 'Movie night', attendees: ['alice'],
      createdBy: 'bob', createdAt: now
    }];
    window.dispatchEvent(new Event('roomie:events-updated'));
    localStorage.setItem('test:chats', JSON.stringify([{
      id: 'direct-1', type: 'direct', memberIds: ['alice', 'bob'], createdAt: now
    }]));
    localStorage.setItem('test:messages:direct-1', JSON.stringify([{
      id: 'message-1', senderId: 'bob', text: 'Dinner at seven', createdAt: now
    }]));
    window.dispatchEvent(new Event('test:notifications'));
  });

  const bell = page.getByRole('button', { name: 'Notifications (3 unread)', exact: true });
  await expect(bell).toBeVisible();
  await bell.click();
  const dialog = page.getByRole('dialog', { name: 'Notifications' });
  await expect(dialog).toContainText('Bob assigned you a task: “Take out recycling”.');
  await expect(dialog).toContainText('Bob invited you to an event: “Movie night”.');
  await expect(dialog).toContainText('Bob sent you a message in Bob: “Dinner at seven”.');
  await expect(page.getByRole('button', { name: 'Notifications', exact: true })).toBeVisible();
});
