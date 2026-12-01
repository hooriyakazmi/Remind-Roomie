const { test, expect } = require('@playwright/test');

async function backend(context) {
  await context.route('https://cdnjs.cloudflare.com/**', route => route.abort());
  await context.route('https://www.gstatic.com/**', route => route.abort());
  await context.route('**/js/firebase-app.js', route => route.fulfill({contentType:'application/javascript', body:`
    const uid = new URL(location.href).searchParams.get('as') || 'george';
    const members = [{id:'george',name:'George',initials:'G'}, {id:'max',name:'Max',initials:'M'}, {id:'other',name:'Other',initials:'O'}];
    const me = members.find(person => person.id === uid);
    const now = new Date();
    const date = [now.getFullYear(), String(now.getMonth()+1).padStart(2,'0'), String(now.getDate()).padStart(2,'0')].join('-');
    window.householdData.user = me;
    window.householdData.family = members;
    window.householdData.calendar = {personal:[],housemates:[],shared:[]};
    const tasks = [
      {id:'to-me',title:'Assigned to George',memberIds:['george'],assignedById:'max',date,status:'accepted'},
      {id:'by-me',title:'Assigned by George',memberIds:['max'],assignedById:'george',date,status:'requested'},
      {id:'unrelated',title:'Unrelated task',memberIds:['max'],assignedById:'other',date,status:'accepted'}
    ];
    const cloud = window.roomieCloud = {
      user:{uid}, members, membersReady:Promise.resolve(), tasks, events:[],
      removedEventIds:JSON.parse(localStorage.getItem('testEventRemovals:' + uid) || '[]'),
      removeSelfFromEvent:async id => {
        const ids = [...new Set([...cloud.removedEventIds, id])];
        localStorage.setItem('testEventRemovals:' + uid, JSON.stringify(ids));
        cloud.removedEventIds = ids;
        window.dispatchEvent(new CustomEvent('roomie:events-updated'));
      },
      addEvent:async event => {
        const result = {...event, id:crypto.randomUUID(), createdBy:uid, _remote:true};
        const events = [...JSON.parse(localStorage.getItem('testEvents') || '[]'), result];
        localStorage.setItem('testEvents', JSON.stringify(events));
        apply(events);
        return result.id;
      },
      updateEvent:async (id, changes) => {
        const events = cloud.events.map(event => event.id === id ? {...event,...changes} : event);
        localStorage.setItem('testEvents', JSON.stringify(events)); apply(events);
      },
      deleteEvent:async id => {
        if (window.failEventDelete) throw new Error('Connection lost.');
        const events = cloud.events.filter(event => event.id !== id);
        localStorage.setItem('testEvents', JSON.stringify(events)); apply(events);
      }
    };
    function apply(events) {
      cloud.events = events;
      window.householdData.calendar.shared = events;
      window.dispatchEvent(new CustomEvent('roomie:events-updated'));
    }
    apply(JSON.parse(localStorage.getItem('testEvents') || '[]'));
    window.addEventListener('storage', event => {
      if (event.key === 'testEvents') apply(JSON.parse(event.newValue));
    });
    window.roomieHouseholdReady = Promise.resolve(cloud);
  `}));
}

async function open(page, actor = 'george', path = 'calendar.html') {
  await page.goto('/' + path + '?as=' + actor);
  await expect.poll(() => page.evaluate(() => window.roomieAppState)).toBe('ready');
}
async function create(page, title) {
  await page.locator('#addEventButton').click();
  await page.locator('#eventTitle').fill(title);
  await page.getByRole('combobox', {name:'Start time, type a time',exact:true}).fill('10:00 AM');
  await page.locator('#eventTitle').focus();
  await page.getByRole('combobox', {name:'End time, type a time',exact:true}).fill('11:00 AM');
}
async function submit(page) {
  await page.locator('#eventTitle').focus();
  await page.locator('#addEventForm').evaluate(form => form.requestSubmit());
  await expect(page.locator('#calendarView')).toBeVisible();
}

test('George personal event reaches Max Shared live, with creator-only edit/delete', async ({context, page}) => {
  await backend(context);
  const max = await context.newPage();
  await open(page);
  await open(max, 'max');
  await max.locator('[data-scope="shared"]').click();
  await create(page, 'George dentist');
  await page.locator('#eventAssignees input[value="george"]').check();
  await submit(page);
  await expect(page.locator('#dayEvents')).toContainText('George dentist');
  await expect(max.locator('#dayEvents')).toContainText('George dentist');
  await max.locator('[data-scope="personal"]').click();
  await expect(max.locator('#dayEvents')).not.toContainText('George dentist');
  await max.locator('[data-scope="shared"]').click();
  await max.locator('#dayEvents .cal-event').click();
  await expect(max.getByRole('button', {name:'Edit event',exact:true})).toHaveCount(0);
  await max.locator('#backToCalendar').click();
  await page.locator('#dayEvents .cal-event').click();
  await page.getByRole('button', {name:'Edit event',exact:true}).click();
  await page.locator('#editTitle').fill('Dentist updated');
  await page.locator('#editEventForm').evaluate(form => form.requestSubmit());
  await expect(max.locator('#dayEvents')).toContainText('Dentist updated');
  await page.getByRole('button', {name:'Delete event',exact:true}).click();
  await page.locator('#confirmDelete').click();
  await expect(max.locator('#dayEvents')).not.toContainText('Dentist updated');
});

test('event assignment starts with everyone unchecked and Add all selects the household', async ({ context, page }) => {
  await backend(context);
  await open(page);
  await create(page, 'Household dinner');
  const assignees = page.locator('#eventAssignees input[type="checkbox"]');
  await expect(assignees).toHaveCount(3);
  expect(await assignees.evaluateAll(inputs => inputs.map(input => input.checked))).toEqual([false, false, false]);
  await page.locator('#eventAssignees').getByRole('button', { name: 'Add all' }).click();
  expect(await assignees.evaluateAll(inputs => inputs.map(input => input.checked))).toEqual([true, true, true]);
  await submit(page);
  await expect.poll(() => page.evaluate(() => window.roomieCloud.events.at(-1)?.attendees))
    .toEqual(['george', 'max', 'other']);
});

test('Personal follows guest list even when the creator is excluded', async ({context, page}) => {
  await backend(context);
  const max = await context.newPage();
  await open(page);
  await open(max, 'max');
  await create(page, 'Max invitation');
  await page.locator('#eventAssignees input[value="george"]').uncheck();
  await page.locator('#eventAssignees input[value="max"]').check();
  await submit(page);
  await expect(max.locator('#dayEvents')).toContainText('Max invitation');
  await page.locator('[data-scope="personal"]').click();
  await expect(page.locator('#dayEvents')).not.toContainText('Max invitation');
  await page.locator('[data-scope="shared"]').click();
  await expect(page.locator('#dayEvents')).toContainText('Max invitation');
  await page.locator('#dayEvents').getByText('Max invitation').click();
  await page.getByRole('button', { name: 'Edit event', exact: true }).click();
  await page.locator('#editTitle').fill('Updated invitation');
  await page.locator('#editEventForm').evaluate(form => form.requestSubmit());
  await expect(max.locator('#dayEvents')).toContainText('Updated invitation');
  await page.getByRole('button', { name: 'Delete event', exact: true }).click();
  await page.locator('#confirmDelete').click();
  await expect(max.locator('#dayEvents')).not.toContainText('Updated invitation');
});

test('a participant can remove a shared event from their personal calendar without removing it from the shared calendar', async ({context, page}) => {
  await backend(context);
  const creator = await context.newPage();
  await open(creator);
  await create(creator, 'Shared picnic');
  await creator.locator('#eventAssignees input[value="max"]').check();
  await submit(creator);
  await expect(creator.locator('#dayEvents')).toContainText('Shared picnic');

  await open(page, 'max');
  await expect(page.locator('#dayEvents')).toContainText('Shared picnic');
  await page.locator('#dayEvents .cal-event').click();
  await page.getByRole('button', { name: 'Remove me from event' }).click();
  await expect(page.locator('#calendarView')).toBeVisible();
  await expect(page.locator('#dayEvents')).not.toContainText('Shared picnic');
  await page.locator('[data-scope="shared"]').click();
  await expect(page.locator('#dayEvents')).toContainText('Shared picnic');

  await page.reload();
  await expect(page.locator('#dayEvents')).not.toContainText('Shared picnic');
  await page.locator('[data-scope="shared"]').click();
  await expect(page.locator('#dayEvents')).toContainText('Shared picnic');
  await creator.locator('[data-scope="shared"]').click();
  await expect(creator.locator('#dayEvents')).toContainText('Shared picnic');
});

test('the creator can delete a past event from its details and retry a failed deletion', async ({ context, page }) => {
  await backend(context);
  await open(page);
  await page.evaluate(() => {
    const event = {
      id: 'past-event', title: 'Past appointment', date: '2020-11-12',
      time: '10:00', endTime: '11:00', createdBy: 'george',
      attendees: ['george'], scope: 'personal', _remote: true
    };
    window.roomieCloud.events = [event];
    window.householdData.calendar.shared = [event];
    window.dispatchEvent(new CustomEvent('roomie:events-updated'));
  });
  await page.getByRole('button', { name: 'Past Events' }).click();
  await page.locator('#pastEvents').getByText('Past appointment').click();
  const remove = page.getByRole('button', { name: 'Delete event', exact: true });
  await expect(remove).toHaveText('Delete event');
  await remove.click();
  const confirmation = page.getByRole('dialog', { name: 'Delete event?' });
  await page.evaluate(() => { window.failEventDelete = true; });
  await confirmation.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(confirmation.getByRole('alert')).toContainText('Could not delete this event');
  await page.evaluate(() => { window.failEventDelete = false; });
  await confirmation.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.locator('#pastEvents')).toHaveText('No past events.');
});

test.describe('event assignment date', () => {
  test.use({ timezoneId: 'America/Chicago' });

  test('rejects a past date and allows an event dated today', async ({ context, page }) => {
    await page.clock.setFixedTime(new Date('2026-11-22T02:00:00Z'));
    await backend(context);
    await open(page);
    await create(page, 'Household dinner');
    await page.locator('#eventAssignees').getByRole('button', { name: 'Add all' }).click();

    const date = page.locator('#eventDate');
    await expect(date).toHaveAttribute('min', '2026-11-21');
    await date.fill('2026-11-15');
    await page.locator('#addEventForm').evaluate(form => form.requestSubmit());
    await expect(page.locator('#eventMessage')).toHaveText('Choose today or a future date.');
    await expect(page.locator('#addEventView')).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.roomieCloud.events.length)).toBe(0);

    await date.fill('2026-11-21');
    await submit(page);
    await expect(page.locator('#dayEvents')).toContainText('Household dinner');
  });

  test('does not allow changing an event date to the past', async ({ context, page }) => {
    await page.clock.setFixedTime(new Date('2026-11-22T02:00:00Z'));
    await backend(context);
    await open(page);
    await page.evaluate(() => {
      const event = {
        id: 'future-event', title: 'Dinner', date: '2026-11-21',
        time: '18:00', endTime: '19:00', createdBy: 'george',
        attendees: ['george'], scope: 'personal', _remote: true
      };
      window.roomieCloud.events = [event];
      window.householdData.calendar.shared = [event];
      window.dispatchEvent(new CustomEvent('roomie:events-updated'));
    });

    await page.locator('#dayEvents .cal-event').click();
    await page.getByRole('button', { name: 'Edit event', exact: true }).click();
    await page.locator('#editDate').fill('2026-11-15');
    await page.locator('#editEventForm').evaluate(form => form.requestSubmit());
    await expect(page.locator('#editMessage')).toHaveText('Choose today or a future date.');
    await expect.poll(() => page.evaluate(() => window.roomieCloud.events[0].date)).toBe('2026-11-21');

    await page.locator('#editDate').fill('2026-11-22');
    await page.locator('#editEventForm').evaluate(form => form.requestSubmit());
    await expect.poll(() => page.evaluate(() => window.roomieCloud.events[0].date)).toBe('2026-11-22');
  });
});

test('Settings toggle includes tasks assigned to or by the user and updates an open calendar', async ({context, page}) => {
  await backend(context);
  await open(page);
  const settings = await context.newPage();
  await open(settings, 'george', 'settings.html');
  await expect(page.locator('#dayEvents')).not.toContainText('Assigned to George');
  await settings.locator('.switch-track').click();
  await expect(page.locator('#dayEvents')).toContainText('Assigned to George');
  await expect(page.locator('#dayEvents')).toContainText('Assigned by George');
  await expect(page.locator('#dayEvents')).not.toContainText('Unrelated task');
  await page.locator('[data-scope="shared"]').click();
  await expect(page.locator('#dayEvents')).not.toContainText('Assigned to George');
  await page.locator('[data-scope="personal"]').click();
  await page.reload();
  await expect(page.locator('#dayEvents')).toContainText('Assigned to George');
  await settings.locator('.switch-track').click();
  await expect(page.locator('#dayEvents')).not.toContainText('Assigned to George');
  await expect(page.locator('#dayEvents')).not.toContainText('Assigned by George');
});
