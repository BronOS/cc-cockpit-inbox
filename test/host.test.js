'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const host = require('../dist/host')
const { createInbox } = host
const S = require('../dist/lib/settings')
const { fakeCtx, fakeFeedV2, fakeJev, fakeAppStorage, item2, readActions, readable, flush, NOW, HOUR, CHAT, MAIL, JIRA } = require('./fakes')

const MIN = 60000
/** Let the host's chains of awaits run out (each source read is a few hops). */
async function settle() {
  for (let i = 0; i < 20; i++) await flush()
}

/** Manual timers for lib/jev.js: `fire(maxMs)` runs every pending timer of at most that delay. */
function fakeTimers() {
  const list = new Map()
  let n = 0
  return {
    set(fn, ms) {
      list.set(++n, { fn, ms })
      return n
    },
    clear(id) {
      list.delete(id)
    },
    fire(maxMs = 2000) {
      for (const [id, t] of [...list]) {
        if (t.ms > maxMs) continue
        list.delete(id)
        t.fn()
      }
    },
    size: () => list.size,
  }
}

/** A host over v2 fake feeds with a movable clock and manual Jev timers. */
function setup(o = {}) {
  const ctx = o.ctx || fakeCtx(o.ctxOpts)
  const clock = { t: o.t ?? NOW }
  for (const [id, feed] of Object.entries(o.feeds || {})) ctx.addProvider(id, feed)
  const timers = fakeTimers()
  const inbox = createInbox(ctx, { now: () => clock.t, callMs: o.callMs ?? 200, jevTimers: timers })
  return { ctx, clock, timers, inbox }
}
/** group id → item ids, groups with rows only. */
const groups = (ctx) => Object.fromEntries(ctx.lastState().groups.filter((g) => g.rows.length).map((g) => [g.id, g.rows.map((r) => r.id)]))
const rowOf = (ctx, id) => ctx.lastState().groups.flatMap((g) => g.rows).find((r) => r.id === id)
/** The Read view's item ids, as the last state lists them. */
const readIds = (ctx) => ctx.lastState().read.rows.map((r) => r.id)
const sourceCalls = (feed) => feed.calls.filter((c) => c[0] === 'act')

const chatFeed = (items) => fakeFeedV2(CHAT, items)
const mailFeed = (items) => fakeFeedV2(MAIL, items)
const jiraFeed = (items) => fakeFeedV2(JIRA, items)
const actions = (...ids) => ids.map((id) => ({ id, label: id === 'open' ? 'Open' : id === 'markRead' ? 'Mark read' : id }))

test('two sources, then a third: each placed by the default rules, newest first; described once', async () => {
  const chat = chatFeed([item2('c1', { time: NOW - HOUR }), item2('c2', { time: NOW - MIN, extra: { mentionsMe: true } })])
  const mail = mailFeed([item2('m1'), item2('m2', { read: true })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.chat': chat, 'bronos.mail': mail } })
  await inbox.first
  await settle()
  // The read m2 is in no group: the Read view lists it.
  assert.deepEqual(groups(ctx), { now: ['c2'], chat: ['c1'], mail: ['m1'] })
  assert.deepEqual(readIds(ctx), ['m2'])
  const jira = jiraFeed([item2('APP-1')])
  ctx.addProvider('bronos.jira', jira)
  await settle()
  assert.deepEqual(groups(ctx), { now: ['c2'], chat: ['c1'], mail: ['m1'], jira: ['APP-1'] })
  assert.deepEqual(ctx.lastState().sources.map((s) => [s.badge, s.count]), [['CHAT', 2], ['MAIL', 2], ['JIRA', 1]])
  for (const f of [chat, mail, jira]) assert.equal(f.calls.filter((c) => c[0] === 'describe').length, 1)
  const r = rowOf(ctx, 'c2')
  assert.equal(r.reason, 'rule 1: sourceKind is chat and mentionsMe is true')
  assert.equal(r.badge, 'CHAT')
  assert.deepEqual(r.actions, [], 'open is the row click, not a row action')
  assert.equal(r.canOpen, true)
  inbox.dispose()
})

test('a chat row: the host adds the source kind for the layout, the title stays the message rules read', async () => {
  // The panel draws a chat row as place · sender, then the message; that is the page's layout only.
  // The item's title is still what `title contains` sees (Inbox rules here, Autopilot's the same field).
  const msg = 'Can you look at the failover alerts before the call?'
  const chat = chatFeed([item2('spaces/S/threads/T', { title: msg, preview: 'the second spike is at 08:12', extra: { from: { name: 'Ann Example' }, to: 'group', place: { kind: 'channel', name: 'Alerts' } } })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.chat': chat } })
  await inbox.first
  await inbox.saveSettings({ ...S.defaults(), rules: [{ id: 'failover', enabled: true, group: 'now', when: [{ field: 'title', op: 'contains', value: 'failover alerts' }] }, ...S.defaults().rules] })
  await settle()
  assert.deepEqual(groups(ctx), { now: ['spaces/S/threads/T'] })
  const r = rowOf(ctx, 'spaces/S/threads/T')
  assert.equal(r.title, msg)
  assert.equal(r.kind, 'chat')
  assert.equal(r.reason, 'rule 1: title contains failover alerts')
  assert.equal(rowOf(ctx, 'spaces/S/threads/T').preview, 'the second spike is at 08:12')
  inbox.dispose()
})

test('a source leaving takes its rows and its line with it', async () => {
  const { ctx, inbox } = setup({ feeds: { 'bronos.chat': chatFeed([item2('c1')]), 'bronos.mail': mailFeed([item2('m1')]) } })
  await inbox.first
  ctx.removeProvider('bronos.chat')
  await settle()
  assert.deepEqual(groups(ctx), { mail: ['m1'] })
  assert.deepEqual(ctx.lastState().sources.map((s) => s.pluginId), ['bronos.mail'])
  inbox.dispose()
})

test('an item event re-places that item only; a rules change re-places every item', async () => {
  const { ctx, clock, inbox } = setup({ feeds: { 'bronos.mail': mailFeed([item2('m1', { time: NOW - 30 * MIN }), item2('m2', { time: NOW - 30 * MIN })]) } })
  await inbox.first
  // A time rule: m1 and m2 are newer than 40 minutes when placed.
  await inbox.saveSettings({ ...S.defaults(), rules: [{ id: 'fresh', enabled: true, group: 'now', when: [{ field: 'time', op: 'newerThan', value: 40 }] }, ...S.defaults().rules] })
  await settle()
  assert.deepEqual(groups(ctx), { now: ['m1', 'm2'] })
  // Time passes: nothing moves by itself (placements stay until something about the item changes).
  clock.t = NOW + HOUR
  await inbox.tick()
  assert.deepEqual(groups(ctx), { now: ['m1', 'm2'] })
  ctx.emitFeed('bronos.mail', 'item', item2('m1', { time: NOW - 30 * MIN, title: 'new title' }))
  await settle()
  assert.deepEqual(groups(ctx), { now: ['m2'], mail: ['m1'] }, 'only the item that changed was placed again')
  assert.equal(rowOf(ctx, 'm1').title, 'new title')
  // A rules change (the settings page) places every item again, at once in this window.
  await inbox.saveSettings({ ...S.defaults() })
  await settle()
  assert.deepEqual(groups(ctx), { mail: ['m1', 'm2'] })
  inbox.dispose()
})

test('settings saved in another window apply on the next read here', async () => {
  const store = fakeAppStorage()
  const w1 = setup({ ctx: fakeCtx({ appStorage: store }), feeds: { 'bronos.mail': mailFeed([item2('m1')]) } })
  const w2 = setup({ ctx: fakeCtx({ appStorage: store }), feeds: { 'bronos.mail': mailFeed([item2('m1')]) } })
  await Promise.all([w1.inbox.first, w2.inbox.first])
  const rules = [{ id: 'all', enabled: true, group: 'now', when: [{ field: 'sourceKind', op: 'is', value: 'mail' }] }]
  await w1.inbox.saveSettings({ ...S.defaults(), rules })
  await settle()
  assert.deepEqual(groups(w1.ctx), { now: ['m1'] })
  assert.deepEqual(groups(w2.ctx), { mail: ['m1'] })
  await w2.ctx.sendPanel({ type: 'visible' })
  await settle()
  assert.deepEqual(groups(w2.ctx), { now: ['m1'] })
  w1.inbox.dispose()
  w2.inbox.dispose()
})

const bossRule = { id: 'boss', enabled: true, group: 'now', when: [{ field: 'sourceKind', op: 'is', value: 'mail' }], jev: { question: 'Is this urgent?', min: 0.8 } }
const withBoss = () => ({ ...S.defaults(), rules: [bossRule, ...S.defaults().rules] })

test('a Jev rule: pending first ("Jev…"), the item moves once when the answer comes, then stays', async () => {
  const store = fakeAppStorage()
  await S.saveSettings(store, withBoss())
  const jev = fakeJev((it) => (it.text.startsWith('Urgent') ? 0.95 : 0.1))
  const mail = mailFeed([item2('m1', { title: 'Urgent: the release' }), item2('m2', { title: 'Newsletter', time: NOW - 2 * HOUR })])
  const { ctx, timers, inbox } = setup({ ctx: fakeCtx({ appStorage: store, jev }), feeds: { 'bronos.mail': mail, 'bronos.chat': chatFeed([item2('c1')]) } })
  await inbox.first
  await settle()
  assert.deepEqual(groups(ctx), { chat: ['c1'], mail: ['m1', 'm2'] })
  assert.equal(rowOf(ctx, 'm1').jev, 'pending')
  assert.match(rowOf(ctx, 'm1').reason, /rule 1: Jev…/)
  timers.fire()
  await settle()
  assert.equal(jev.calls.length, 1, 'one grid for the question; chat never asked (pre-filter)')
  assert.deepEqual(jev.calls[0].items.map((i) => i.text).sort(), ['Newsletter', 'Urgent: the release'])
  assert.deepEqual(groups(ctx), { now: ['m1'], chat: ['c1'], mail: ['m2'] })
  assert.equal(rowOf(ctx, 'm1').reason, 'rule 1: sourceKind is mail and Jev 0.95')
  assert.equal(rowOf(ctx, 'm1').jev, null)
  // Read (same rev): out to the Read view; unread again: placed again from the cache, no new request.
  ctx.emitFeed('bronos.mail', 'item', item2('m1', { title: 'Urgent: the release', read: true }))
  await settle()
  assert.deepEqual(groups(ctx), { chat: ['c1'], mail: ['m2'] })
  assert.deepEqual(readIds(ctx), ['m1'])
  ctx.emitFeed('bronos.mail', 'item', item2('m1', { title: 'Urgent: the release', read: false }))
  await settle()
  timers.fire()
  await settle()
  assert.equal(jev.calls.length, 1)
  assert.deepEqual(groups(ctx), { now: ['m1'], chat: ['c1'], mail: ['m2'] })
  inbox.dispose()
})

test('a full placement drops queued Jev requests of a question that went; dispose stops Jev', async () => {
  const store = fakeAppStorage()
  await S.saveSettings(store, withBoss())
  const jev = fakeJev()
  const { timers, inbox } = setup({ ctx: fakeCtx({ appStorage: store, jev }), feeds: { 'bronos.mail': mailFeed([item2('m1')]) } })
  await inbox.first
  await settle()
  assert.equal(inbox.jev.pending(), 1)
  await inbox.saveSettings(S.defaults())
  await settle()
  assert.equal(inbox.jev.pending(), 0, 'the edited rules ask nothing: the queued request is dropped')
  timers.fire()
  await settle()
  assert.equal(jev.calls.length, 0)
  // Queued again, then the plugin stops: no timer is left and nothing is asked.
  await inbox.saveSettings(withBoss())
  await settle()
  assert.equal(inbox.jev.pending(), 1)
  inbox.dispose()
  assert.equal(timers.size(), 0)
  assert.equal(jev.calls.length, 0)
})

test('Jev unavailable: the rule is skipped with its reason, and the item is placed again when a provider appears', async () => {
  const store = fakeAppStorage()
  await S.saveSettings(store, withBoss())
  const ctx = fakeCtx({ appStorage: store })
  const { timers, inbox } = setup({ ctx, feeds: { 'bronos.mail': mailFeed([item2('m1')]) } })
  await inbox.first
  await settle()
  assert.equal(rowOf(ctx, 'm1').reason, 'rule 5: sourceKind is mail · rule 1 skipped: Jev unavailable')
  ctx.jev = fakeJev(() => 0.9)
  // The minute check sees the provider and hands the parked item over: it is asked, then moves.
  timers.fire(60000)
  await settle()
  timers.fire()
  await settle()
  assert.equal(ctx.jev.calls.length, 1)
  assert.deepEqual(groups(ctx), { now: ['m1'] })
  inbox.dispose()
})

test('no overlay button of Inbox\'s own: Done (Inbox) is gone, an item overlay has its source\'s buttons only', async () => {
  const mail = mailFeed([item2('m1', { actions: actions('open', 'markRead') })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail } })
  await inbox.first
  await settle()
  assert.equal(ctx.overlayButtons.size, 0)
  assert.deepEqual(await ctx.buttonsFor({ source: 'bronos.mail', id: 'm1' }), [])
  inbox.dispose()
})

test('closeOnAction: the open tells the source the setting in force, at click time', async () => {
  const mail = mailFeed([item2('m1', { actions: actions('open', 'markRead') })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail } })
  await inbox.first
  await settle()
  await ctx.sendPanel({ type: 'open', key: 'bronos.mail\u0000m1' })
  assert.deepEqual(sourceCalls(mail).at(-1), ['act', 'm1', 'open', { closeOnAction: true }])
  await inbox.saveSettings({ ...S.defaults(), closeOnAction: false })
  await settle()
  await ctx.sendPanel({ type: 'open', key: 'bronos.mail\u0000m1' })
  assert.deepEqual(sourceCalls(mail).at(-1), ['act', 'm1', 'open', { closeOnAction: false }])
  inbox.dispose()
})

test('Mark read (row action, `e`) goes to the source; the row moves to the Read view; the toast\'s Undo runs Mark unread', async () => {
  const mail = mailFeed([item2('m1', { actions: readActions(false) }), item2('m2', { time: NOW - 2 * HOUR, actions: readActions(false) })])
  const { ctx, clock, inbox } = setup({ feeds: { 'bronos.mail': mail } })
  readable(ctx, 'bronos.mail', mail)
  await inbox.first
  await settle()
  // `e` and the row's button post the same message: the source's own action.
  await ctx.sendPanel({ type: 'act', key: rowOf(ctx, 'm1').key, action: 'markRead' })
  await settle()
  assert.deepEqual(groups(ctx), { mail: ['m2'] })
  assert.deepEqual(readIds(ctx), ['m1'])
  assert.equal(ctx.lastState().read.count, 1)
  assert.deepEqual(ctx.lastState().read.rows[0].actions, [{ id: 'markUnread', label: 'Mark unread' }], "the source's row actions")
  assert.equal(ctx.lastState().read.rows[0].badge, 'MAIL')
  assert.equal(ctx.lastState().undo.label, 'Read: Item m1')
  await ctx.sendPanel({ type: 'undo' })
  await settle()
  assert.deepEqual(sourceCalls(mail).map((c) => c[2]), ['markRead', 'markUnread'])
  assert.deepEqual(groups(ctx), { mail: ['m1', 'm2'] })
  assert.deepEqual(readIds(ctx), [])
  assert.equal(ctx.lastState().undo, null)
  // `u` in the Read view (no toast): Mark unread on the row, the same act message; no undo for it.
  await ctx.sendPanel({ type: 'act', key: rowOf(ctx, 'm2').key, action: 'markRead' })
  await settle()
  clock.t += 7000
  await ctx.sendPanel({ type: 'act', key: 'bronos.mail\u0000m2', action: 'markUnread' })
  await settle()
  assert.deepEqual(groups(ctx), { mail: ['m1', 'm2'] })
  assert.equal(ctx.lastState().undo, null)
  // A source refusal of the undo's Mark unread: a notice, nothing else.
  await ctx.sendPanel({ type: 'act', key: rowOf(ctx, 'm1').key, action: 'markRead' })
  await settle()
  mail.actReply = { ok: false, message: 'signed out' }
  await ctx.sendPanel({ type: 'undo' })
  assert.equal(ctx.posts.filter((m) => m.type === 'notice').at(-1).text, 'Undo failed: signed out')
  assert.deepEqual(readIds(ctx), ['m1'])
  inbox.dispose()
})

test('Undo of a read: before the source\'s item event it still runs Mark unread; refused once expired, for another toast, or on a new rev', async () => {
  const mail = mailFeed([item2('m1', { actions: readActions(false) }), item2('m2', { actions: readActions(false) })])
  const { ctx, clock, inbox } = setup({ feeds: { 'bronos.mail': mail } })
  await inbox.first
  await settle()
  // No readable(): the source never sends the read item, so m1 still lists markRead only.
  await ctx.sendPanel({ type: 'act', key: rowOf(ctx, 'm1').key, action: 'markRead' })
  await settle()
  await ctx.sendPanel({ type: 'undo', id: ctx.lastState().undo.until })
  assert.deepEqual(sourceCalls(mail).map((c) => c[2]), ['markRead', 'markUnread'])
  // Plain act paths still need the action listed.
  await ctx.sendPanel({ type: 'act', key: rowOf(ctx, 'm2').key, action: 'markUnread' })
  assert.equal(sourceCalls(mail).length, 2)
  // Another toast's id: refused.
  await ctx.sendPanel({ type: 'act', key: rowOf(ctx, 'm2').key, action: 'markRead' })
  await settle()
  await ctx.sendPanel({ type: 'undo', id: 1 })
  assert.equal(sourceCalls(mail).length, 3)
  // A new rev since the read: refused.
  ctx.emitFeed('bronos.mail', 'item', item2('m2', { rev: 'm2-r2', actions: readActions(false) }))
  await settle()
  await ctx.sendPanel({ type: 'undo' })
  assert.equal(sourceCalls(mail).length, 3)
  // Expired: refused.
  await ctx.sendPanel({ type: 'act', key: rowOf(ctx, 'm1').key, action: 'markRead' })
  await settle()
  clock.t += 7000
  await ctx.sendPanel({ type: 'undo' })
  assert.equal(sourceCalls(mail).length, 4)
  inbox.dispose()
})

test('the Read view: every live read item newest first, snoozed or not; a source\'s `read: null` stays in All', async () => {
  const items = [
    item2('a', { read: true, time: NOW - 3 * MIN }),
    item2('b', { read: true, time: NOW - MIN }),
    item2('n', { read: null }),
    item2('u'),
  ]
  const mail = mailFeed(items)
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail } })
  await inbox.first
  await settle()
  assert.deepEqual(groups(ctx), { mail: ['n', 'u'] })
  assert.deepEqual(readIds(ctx), ['b', 'a'])
  // Snooze hides from All only: a snoozed item that is then read is in the Read view.
  await ctx.sendPanel({ type: 'snooze', key: rowOf(ctx, 'u').key, choice: 'changes' })
  ctx.emitFeed('bronos.mail', 'item', item2('u', { read: true }))
  await settle()
  assert.deepEqual(readIds(ctx), ['b', 'a', 'u'], 'by the item\'s time')
  // No Done any more: a 0.6 page's message does nothing.
  await ctx.sendPanel({ type: 'done', key: rowOf(ctx, 'n').key })
  await ctx.sendPanel({ type: 'restore', key: 'bronos.mail\u0000a' })
  assert.deepEqual(groups(ctx), { mail: ['n'] })
  assert.equal('done' in ctx.lastState(), false)
  inbox.dispose()
})

test('0.7.0: an older Inbox\'s Done entry is ignored (left in the store, never deleted); the item is back in All when unread', async () => {
  const store = fakeAppStorage()
  await store.set('st:bronos.mail:m1', { pluginId: 'bronos.mail', id: 'm1', title: 'Item m1', badge: 'MAIL', kind: 'done', rev: 'm1-r1', at: NOW - HOUR, seen: NOW - HOUR })
  await store.set('st:bronos.mail:m2', { pluginId: 'bronos.mail', id: 'm2', title: 'Item m2', badge: 'MAIL', kind: 'done', rev: 'm2-r1', at: NOW - HOUR, seen: NOW - HOUR })
  const mail = mailFeed([item2('m1'), item2('m2', { read: true })])
  const { ctx, inbox } = setup({ ctx: fakeCtx({ appStorage: store }), feeds: { 'bronos.mail': mail } })
  await inbox.first
  await settle()
  assert.deepEqual(groups(ctx), { mail: ['m1'] })
  assert.deepEqual(readIds(ctx), ['m2'])
  assert.equal(store.map.get('st:bronos.mail:m1').kind, 'done', 'not deleted: a delete could erase a snooze another window wrote')
  inbox.dispose()
})

test('the agenda slot follows the setting: placed at start, moved and removed on a change, never repeated', async () => {
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mailFeed([]) } })
  await inbox.first
  assert.deepEqual(ctx.slotPlacements, [[{ type: 'agenda', position: 'top', height: 140 }]])
  await inbox.saveSettings({ ...S.defaults(), agenda: 'bottom' })
  await inbox.saveSettings({ ...S.defaults(), agenda: 'bottom' })
  await inbox.saveSettings({ ...S.defaults(), agenda: 'off' })
  await settle()
  assert.deepEqual(ctx.slotPlacements.slice(1), [[{ type: 'agenda', position: 'bottom', height: 140 }], null])
  assert.equal(ctx.lastState().agenda, 'off')
  inbox.dispose()
})

test('the agenda setting stored before start is placed from the start', async () => {
  const store = fakeAppStorage()
  await S.saveSettings(store, { ...S.defaults(), agenda: 'off' })
  const { ctx, inbox } = setup({ ctx: fakeCtx({ appStorage: store }) })
  await inbox.first
  assert.deepEqual(ctx.slotPlacements, [null])
  inbox.dispose()
})

test('the badge counts unread items of badge groups only', async () => {
  const mail = mailFeed([item2('m1'), item2('m2'), item2('m3', { read: true })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail, 'bronos.chat': chatFeed([item2('c1', { read: null })]) } })
  await inbox.first
  await settle()
  // m3 is read (the Read view, no badge); c1 has no read state.
  assert.equal(ctx.badges.at(-1), 2)
  await ctx.sendPanel({ type: 'snooze', key: rowOf(ctx, 'm1').key, choice: 'changes' })
  assert.equal(ctx.badges.at(-1), 1)
  await inbox.saveSettings({ ...S.defaults(), groups: S.defaults().groups.map((g) => ({ ...g, badge: false })) })
  await settle()
  assert.equal(ctx.badges.at(-1), null)
  inbox.dispose()
})

test("row actions go to act(id, action) on the item's own source; a refusal shows its message", async () => {
  const mail = mailFeed([item2('m1', { actions: actions('open', 'markRead') })])
  const chat = chatFeed([item2('c1')])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail, 'bronos.chat': chat } })
  await inbox.first
  await settle()
  const key = rowOf(ctx, 'm1').key
  assert.deepEqual(rowOf(ctx, 'm1').actions, [{ id: 'markRead', label: 'Mark read' }])
  await ctx.sendPanel({ type: 'open', key })
  await ctx.sendPanel({ type: 'act', key, action: 'markRead' })
  assert.deepEqual(sourceCalls(mail), [['act', 'm1', 'open', { closeOnAction: true }], ['act', 'm1', 'markRead']], 'the close setting goes with open only')
  assert.deepEqual(sourceCalls(chat), [])
  mail.actReply = { ok: false, message: 'Google refused the change' }
  await ctx.sendPanel({ type: 'act', key, action: 'markRead' })
  assert.equal(ctx.posts.at(-1).text, 'Mark read failed: Google refused the change')
  // An action the item does not list never reaches the source.
  await ctx.sendPanel({ type: 'act', key, action: 'delete' })
  assert.equal(sourceCalls(mail).length, 3)
  assert.match(ctx.posts.at(-1).text, /no such action/)
  await ctx.sendPanel({ type: 'act', key: 'bronos.mail\u0000nope', action: 'open' })
  assert.match(ctx.posts.at(-1).text, /no longer in the Inbox/)
  mail.throwOn = 'act'
  await ctx.sendPanel({ type: 'open', key })
  assert.match(ctx.posts.at(-1).text, /^Open failed: act broke/)
  inbox.dispose()
})

test('the header: updated time and refresh only; refresh asks every source for its snapshot', async () => {
  const mail = mailFeed([item2('m1')])
  const chat = chatFeed([])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail, 'bronos.chat': chat } })
  await inbox.first
  const h = ctx.headers.at(-1)
  assert.match(h.meta, /^updated \d\d:\d\d$/)
  assert.deepEqual(h.actions.map((a) => a.id), ['refresh'])
  const snaps = () => [mail, chat].map((f) => f.calls.filter((c) => c[0] === 'snapshot').length)
  const before = snaps()
  mail.items = [item2('m1'), item2('m9')]
  ctx.clickAction('refresh')
  await settle()
  assert.deepEqual(snaps(), before.map((n) => n + 1))
  assert.deepEqual(groups(ctx), { mail: ['m1', 'm9'] })
  inbox.dispose()
})

test('a source that is not ok: its line says so and its last list stays, marked stale', async () => {
  const mail = mailFeed([item2('m1')])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail } })
  await inbox.first
  ctx.emitFeed('bronos.mail', 'sync', { items: [], state: 'signedOut', message: 'sign in again', asOf: NOW })
  await settle()
  const line = ctx.lastState().sources[0]
  assert.equal(line.state, 'signedOut')
  assert.equal(line.message, 'sign in again')
  assert.equal(line.stale, true)
  assert.deepEqual(groups(ctx), { mail: ['m1'] })
  inbox.dispose()
})

test('search: every item, read ones too; unread hits grouped as the list (snoozed marked), read hits in their own list', async () => {
  const mail = mailFeed([item2('m1', { title: 'Budget review' }), item2('m2', { title: 'Lunch', preview: 'about the budget', time: NOW - 2 * HOUR }), item2('m3', { title: 'Old budget', read: true }), item2('m4', { title: 'Older budget', read: true, time: NOW - 3 * HOUR })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail } })
  await inbox.first
  await settle()
  await ctx.sendPanel({ type: 'snooze', key: rowOf(ctx, 'm1').key, choice: '1h' })
  await ctx.sendPanel({ type: 'search', query: '  BUDGET ' })
  const s = ctx.lastState().search
  assert.equal(s.query, 'BUDGET')
  assert.equal(s.count, 4)
  assert.deepEqual(s.groups.map((g) => [g.id, g.rows.map((r) => [r.id, r.snoozed])]), [['mail', [['m1', true], ['m2', false]]]])
  assert.deepEqual(s.read.map((r) => [r.id, r.read, r.badge]), [['m3', true, 'MAIL'], ['m4', true, 'MAIL']])
  assert.equal('reason' in s.read[0], false, 'a read hit was placed by nothing')
  assert.equal('done' in s, false)
  await ctx.sendPanel({ type: 'search', query: '' })
  assert.equal(ctx.lastState().search, null)
  inbox.dispose()
})

test('snooze hides an item; when it wakes the rules place it, marked back, announced once', async () => {
  const { ctx, clock, inbox } = setup({ feeds: { 'bronos.chat': chatFeed([item2('c1')]) } })
  await inbox.first
  await settle()
  await ctx.sendPanel({ type: 'snooze', key: rowOf(ctx, 'c1').key, choice: '1h' })
  assert.deepEqual(groups(ctx), {})
  clock.t = NOW + HOUR + MIN
  await inbox.tick()
  assert.deepEqual(groups(ctx), { chat: ['c1'] })
  assert.equal(rowOf(ctx, 'c1').back, true)
  assert.deepEqual(ctx.notes.map((n) => n.text), ['Item c1'])
  await inbox.tick()
  assert.equal(ctx.notes.length, 1)
  inbox.dispose()
})

for (const missing of ['useAll', 'slots']) {
  test(`an app without ${missing}: the panel says which cc-cockpit to get, nothing is read`, async () => {
    const mail = mailFeed([item2('m1')])
    const ctx = fakeCtx({ missing: [missing] })
    if (missing !== 'useAll') ctx.addProvider('bronos.mail', mail)
    const inbox = createInbox(ctx, { now: () => NOW })
    await settle()
    await ctx.sendPanel({ type: 'hello' })
    assert.match(ctx.lastState().fatal, /needs cc-cockpit 0\.10\.0/)
    assert.deepEqual(mail.calls, [])
    inbox.dispose()
  })
}

test('an app without overlay.buttons still runs: 0.7.0 registers no overlay button', async () => {
  const mail = mailFeed([item2('m1')])
  const ctx = fakeCtx({ missing: ['overlay.buttons'] })
  ctx.addProvider('bronos.mail', mail)
  const inbox = createInbox(ctx, { now: () => NOW })
  await inbox.first
  await settle()
  assert.equal(ctx.lastState().fatal, undefined)
  assert.ok(rowOf(ctx, 'm1'))
  inbox.dispose()
})

test('junk from the panel is ignored', async () => {
  const mail = mailFeed([item2('m1')])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail } })
  await inbox.first
  await settle()
  for (const m of [null, 'x', 5, { type: 7 }, { type: 'done', key: 5 }, { type: 'snooze', key: rowOf(ctx, 'm1').key, choice: 'never' }, { type: 'restore', key: {} }, { type: 'search', query: { a: 1 } }]) await ctx.sendPanel(m)
  assert.deepEqual(groups(ctx), { mail: ['m1'] })
  assert.deepEqual(sourceCalls(mail), [])
  inbox.dispose()
})

test('no sources: empty groups, no badge, and the CLI says so', async () => {
  const { ctx, inbox } = setup()
  await inbox.first
  assert.deepEqual(groups(ctx), {})
  assert.deepEqual(ctx.lastState().sources, [])
  assert.equal(ctx.badges.at(-1), null)
  assert.equal((await ctx.runCli([])).stdout, 'Inbox zero.\n')
  inbox.dispose()
})

test('two windows: a snooze in one shows in the other when its panel becomes visible', async () => {
  const store = fakeAppStorage()
  const w1 = setup({ ctx: fakeCtx({ appStorage: store }), feeds: { 'bronos.mail': mailFeed([item2('m1'), item2('m2')]) } })
  const w2 = setup({ ctx: fakeCtx({ appStorage: store }), feeds: { 'bronos.mail': mailFeed([item2('m1'), item2('m2')]) } })
  await Promise.all([w1.inbox.first, w2.inbox.first])
  await settle()
  await w1.ctx.sendPanel({ type: 'snooze', key: rowOf(w1.ctx, 'm1').key, choice: 'changes' })
  await w1.ctx.sendPanel({ type: 'snooze', key: rowOf(w1.ctx, 'm2').key, choice: '1h' })
  assert.deepEqual(groups(w1.ctx), {})
  assert.deepEqual(groups(w2.ctx), { mail: ['m1', 'm2'] }, 'not yet: the other window reads on hello, visible and tick')
  await w2.ctx.sendPanel({ type: 'visible' })
  await settle()
  assert.deepEqual(groups(w2.ctx), {})
  w1.inbox.dispose()
  w2.inbox.dispose()
})

test('an action that hangs fails at the call limit and never holds the other sources', async () => {
  const mail = mailFeed([item2('m1', { actions: actions('open', 'markRead') })])
  const chat = chatFeed([item2('c1')])
  mail.impl.act = () => new Promise(() => {})
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail, 'bronos.chat': chat }, callMs: 30 })
  await inbox.first
  await settle()
  await ctx.sendPanel({ type: 'act', key: rowOf(ctx, 'm1').key, action: 'markRead' })
  assert.match(ctx.posts.at(-1).text, /failed: Mail markRead did not answer/)
  await ctx.sendPanel({ type: 'open', key: rowOf(ctx, 'c1').key })
  assert.deepEqual(sourceCalls(chat), [['act', 'c1', 'open', { closeOnAction: true }]])
  inbox.dispose()
})

test('same item id in two sources: each action goes to its own source', async () => {
  const mail = mailFeed([item2('x1', { actions: actions('open', 'markRead') })])
  const chat = chatFeed([item2('x1', { actions: actions('open', 'markRead') })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail, 'bronos.chat': chat } })
  await inbox.first
  await settle()
  const rows = ctx.lastState().groups.flatMap((g) => g.rows).filter((r) => r.id === 'x1')
  assert.equal(rows.length, 2)
  assert.notEqual(rows[0].key, rows[1].key)
  const mailRow = rows.find((r) => r.badge === 'MAIL')
  await ctx.sendPanel({ type: 'act', key: mailRow.key, action: 'markRead' })
  assert.deepEqual(sourceCalls(mail), [['act', 'x1', 'markRead']])
  assert.deepEqual(sourceCalls(chat), [])
  await ctx.sendPanel({ type: 'snooze', key: mailRow.key, choice: 'changes' })
  assert.deepEqual(rows.filter((r) => r.badge === 'CHAT').map((r) => rowOf(ctx, r.id).badge), ['CHAT'], 'the chat item stays')
  inbox.dispose()
})

test('opening a back item ends its mark only when the source opened it', async () => {
  const mail = mailFeed([item2('m1', { actions: actions('open') })])
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mail } })
  await inbox.first
  await settle()
  await ctx.sendPanel({ type: 'snooze', key: rowOf(ctx, 'm1').key, choice: 'changes' })
  ctx.emitFeed('bronos.mail', 'item', item2('m1', { rev: 'm1-r2', actions: actions('open') }))
  await settle()
  assert.equal(rowOf(ctx, 'm1').back, true)
  mail.actReply = { ok: false, message: 'no' }
  await ctx.sendPanel({ type: 'open', key: rowOf(ctx, 'm1').key })
  await settle()
  assert.equal(rowOf(ctx, 'm1').back, true, 'a failed open keeps the mark')
  mail.actReply = { ok: true }
  await ctx.sendPanel({ type: 'open', key: rowOf(ctx, 'm1').key })
  await settle()
  assert.notEqual(rowOf(ctx, 'm1').back, true)
  inbox.dispose()
})

test('dispose removes every listener, provider, timer, command and subscription; exports.deactivate disposes', async () => {
  const idle = fakeCtx().live()
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mailFeed([item2('m1')]) } })
  await inbox.first
  const live = ctx.live()
  // One of each, the feed's four event subscriptions (onChange, item, gone, sync) and the annotate
  // set's four (onChange, annotation, cleared, sync).
  // No overlay button provider since 0.7.0 (Done (Inbox) went with Done).
  assert.deepEqual(live, { panel: 1, actions: 1, overlay: 0, timers: 1, cli: true, feed: 8, settingsPage: 1 })
  inbox.dispose()
  assert.deepEqual(ctx.live(), { ...idle, feed: 0 })

  const c2 = fakeCtx()
  c2.addProvider('bronos.mail', mailFeed([item2('m1')]))
  host.activate(c2)
  assert.ok(c2.live().cli)
  host.deactivate()
  assert.deepEqual(c2.live(), { ...idle, feed: 0 })
  host.deactivate()
})

// ---- storage and notify failures (ctx.appStorage is main's RPC: it can reject) ----

test('a failed shared read keeps what this window had; the next tick recovers', async () => {
  const store = fakeAppStorage()
  const w1 = setup({ ctx: fakeCtx({ appStorage: store }), feeds: { 'bronos.mail': mailFeed([item2('m1'), item2('m2')]) } })
  const w2 = setup({ ctx: fakeCtx({ appStorage: store }), feeds: { 'bronos.mail': mailFeed([item2('m1'), item2('m2')]) } })
  await Promise.all([w1.inbox.first, w2.inbox.first])
  await settle()
  await w2.ctx.sendPanel({ type: 'snooze', key: rowOf(w2.ctx, 'm1').key, choice: 'changes' })
  // Settings (a get) and the snooze entries (keys) both fail on w1's next read.
  store.failNext('get')
  store.failNext('keys')
  await w1.inbox.tick()
  assert.deepEqual(groups(w1.ctx), { mail: ['m1', 'm2'] }, 'the rows stay as they were')
  const warns = w1.ctx.logs.filter((l) => l[0] === 'warn').map((l) => l[1])
  assert.ok(warns.some((w) => /^settings: appStorage\.get failed/.test(w)), warns.join('\n'))
  assert.ok(warns.some((w) => /^state: appStorage\.keys failed/.test(w)), warns.join('\n'))
  await w1.inbox.tick()
  assert.deepEqual(groups(w1.ctx), { mail: ['m2'] }, 'the next read sees the other window\'s snooze')
  w1.inbox.dispose()
  w2.inbox.dispose()
})

test('a snooze or undo whose write fails: a notice, the row unchanged, the next one works', async () => {
  const store = fakeAppStorage()
  const mail = mailFeed([item2('m1'), item2('m2', { time: NOW - 2 * HOUR })])
  const { ctx, inbox } = setup({ ctx: fakeCtx({ appStorage: store }), feeds: { 'bronos.mail': mail } })
  await inbox.first
  await settle()
  const lastNotice = () => [...ctx.posts].reverse().find((m) => m.type === 'notice')
  // Read from memory (no reload from the store in between): a failed write is taken back.
  const shown = () => inbox.snapshot().groups.flatMap((g) => g.rows.map((r) => r.id))
  store.failNext('set')
  await ctx.sendPanel({ type: 'snooze', key: rowOf(ctx, 'm1').key, choice: '1h' })
  assert.match(lastNotice().text, /^Snooze failed: appStorage\.set failed/)
  assert.deepEqual(shown(), ['m1', 'm2'], 'a snooze never stored is not snoozed here either')
  assert.equal(ctx.lastState().undo, null)
  // The queue goes on: the next snooze works, then its undo fails and changes nothing.
  await ctx.sendPanel({ type: 'snooze', key: rowOf(ctx, 'm1').key, choice: 'changes' })
  assert.deepEqual(groups(ctx), { mail: ['m2'] })
  store.failNext('delete')
  await ctx.sendPanel({ type: 'undo' })
  assert.match(lastNotice().text, /^Undo failed: appStorage\.delete failed/)
  assert.deepEqual(shown(), ['m2'])
  // `ccc inbox snooze` reports the failure with exit 1.
  store.failNext('set')
  const r = await ctx.runCli(['snooze', 'bronos.mail:m2', '1h'])
  assert.equal(r.code, 1)
  assert.match(r.stderr, /^snooze failed: appStorage\.set failed/)
  assert.deepEqual(groups(ctx), { mail: ['m2'] })
  assert.deepEqual(sourceCalls(mail), [])
  inbox.dispose()
})

test('a woken snooze: a notify that rejects is logged, a failed mark is logged, the tick still publishes', async () => {
  const store = fakeAppStorage()
  const ctx = fakeCtx({ appStorage: store })
  ctx.notify = async () => {
    throw new Error('notifications off')
  }
  const { clock, inbox } = setup({ ctx, feeds: { 'bronos.chat': chatFeed([item2('c1')]) } })
  await inbox.first
  await settle()
  await ctx.sendPanel({ type: 'snooze', key: rowOf(ctx, 'c1').key, choice: '1h' })
  clock.t = NOW + HOUR + MIN
  const posted = ctx.posts.length
  store.failNext('set')
  await inbox.tick()
  await settle()
  assert.deepEqual(groups(ctx), { chat: ['c1'] }, 'woken and published')
  assert.ok(ctx.posts.length > posted)
  const warns = ctx.logs.filter((l) => l[0] === 'warn').map((l) => l[1])
  assert.ok(warns.some((w) => w === 'notify: notifications off'), warns.join('\n'))
  assert.ok(warns.some((w) => /^state: appStorage\.set failed/.test(w)), warns.join('\n'))
  // The mark was not stored, so the next tick tries again (the store works now) and stores it.
  await inbox.tick()
  await settle()
  const e = [...store.map.values()].find((v) => v && v.id === 'c1')
  assert.equal(e.notified, true)
  inbox.dispose()
})

test('a first read whose storage fails still starts the panel', async () => {
  const store = fakeAppStorage()
  store.failNext('get', 3)
  store.failNext('keys', 3)
  const { ctx, inbox } = setup({ ctx: fakeCtx({ appStorage: store }), feeds: { 'bronos.mail': mailFeed([item2('m1')]) } })
  await inbox.first
  await settle()
  assert.deepEqual(groups(ctx), { mail: ['m1'] })
  inbox.dispose()
})

test('a heavy inbox: the state is cut to fit the post limit, said in the panel, and still posted', async () => {
  const big = (id, o) =>
    item2(id, {
      title: `${id} ${'t'.repeat(290)}`,
      preview: 'p'.repeat(1000),
      labels: Array.from({ length: 20 }, (_, i) => `${'l'.repeat(36)}${i}`),
      actions: [{ id: 'open', label: 'Open' }, ...Array.from({ length: 7 }, (_, i) => ({ id: `a${i}`, label: 'x'.repeat(40) }))],
      ...o,
    })
  const many = (prefix, n) => Array.from({ length: n }, (_, i) => big(`${prefix}${i}`, { time: NOW - i * MIN, read: i % 2 === 0 }))
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mailFeed(many('m', 500)), 'bronos.chat': chatFeed(many('c', 500)), 'bronos.jira': jiraFeed(many('j', 500)) } })
  await inbox.first
  await settle()
  await ctx.sendPanel({ type: 'search', query: 'ttt' })
  const s = ctx.lastState()
  assert.ok(JSON.stringify(s).length <= 800 * 1024, 'under the budget')
  assert.match(s.limited, /too large to show in full/)
  const rows = s.groups.flatMap((g) => g.rows)
  assert.ok(rows.length > 0, 'rows still listed')
  assert.ok(rows.every((r) => r.preview === undefined), 'previews dropped first')
  const mail = s.groups.find((g) => g.id === 'mail')
  assert.equal(mail.count, 250, 'the counts stay whole, so the panel says how many more')
  assert.ok(mail.rows.length < 200)
  assert.equal(ctx.logs.filter((l) => l[0] === 'error').length, 0)
  // Back under the limit: the line goes.
  await ctx.sendPanel({ type: 'search', query: '' })
  ctx.emitFeed('bronos.mail', 'sync', { items: [item2('m1')], state: 'ok', asOf: NOW })
  ctx.emitFeed('bronos.chat', 'sync', { items: [], state: 'ok', asOf: NOW })
  ctx.emitFeed('bronos.jira', 'sync', { items: [], state: 'ok', asOf: NOW })
  await settle()
  assert.equal(ctx.lastState().limited, null)
  inbox.dispose()
})

test('a group\'s open state is remembered app-wide: carried in the state, kept over a restart, junk ignored', async () => {
  const store = fakeAppStorage()
  const first = setup({ ctx: fakeCtx({ appStorage: store }), feeds: { 'bronos.mail': mailFeed([item2('m1')]) } })
  await first.inbox.first
  await settle()
  assert.deepEqual(first.ctx.lastState().groupsOpen, {})
  await first.ctx.sendPanel({ type: 'groupOpen', id: 'rest', open: true })
  await first.ctx.sendPanel({ type: 'groupOpen', id: 'mail', open: false })
  for (const junk of [{ id: 'nope', open: true }, { id: 'mail', open: 'yes' }, { id: '__proto__', open: true }, { id: 5, open: true }]) await first.ctx.sendPanel({ type: 'groupOpen', ...junk })
  await first.ctx.sendPanel({ type: 'visible' })
  assert.deepEqual(first.ctx.lastState().groupsOpen, { rest: true, mail: false })
  first.inbox.dispose()
  // A new window (or the next start) reads it.
  const again = setup({ ctx: fakeCtx({ appStorage: store }), feeds: { 'bronos.mail': mailFeed([item2('m1')]) } })
  await again.inbox.first
  await settle()
  await again.ctx.sendPanel({ type: 'hello' })
  assert.deepEqual(again.ctx.lastState().groupsOpen, { rest: true, mail: false })
  again.inbox.dispose()
})

// Per-project rule sets: a window whose set lacks another project's groups must not wipe their state.
test('a toggle keeps the stored open state of groups this window does not have', async () => {
  const store = fakeAppStorage()
  await store.set('ui:groupsOpen', { work: false, rest: false })
  const w = setup({ ctx: fakeCtx({ appStorage: store }), feeds: { 'bronos.mail': mailFeed([item2('m1')]) } })
  await w.inbox.first
  await settle()
  await w.ctx.sendPanel({ type: 'hello' })
  assert.deepEqual(w.ctx.lastState().groupsOpen, { rest: false })
  await w.ctx.sendPanel({ type: 'groupOpen', id: 'rest', open: true })
  assert.deepEqual(await store.get('ui:groupsOpen'), { work: false, rest: true })
  w.inbox.dispose()
})

// ---- a project's own rule set (design-v2 "Rules" › "Per project") ----

const bossRules = (agenda = 'off') => ({
  version: 2,
  groups: [{ id: 'boss', name: 'Boss' }, { id: 'rest', name: 'Rest', collapsed: true }],
  rules: [{ id: 'b', enabled: true, group: 'boss', when: [{ field: 'from.address', op: 'is', value: 'lead@example.com' }] }],
  agenda,
})

test("a project's own set places this window's items at once; another project keeps the global set; snooze stays app-wide", async () => {
  const store = fakeAppStorage()
  const items = () => [item2('m1', { extra: { from: { name: 'Lead', address: 'lead@example.com' } } }), item2('m2')]
  const work = setup({ ctx: fakeCtx({ appStorage: store }), feeds: { 'bronos.mail': mailFeed(items()) } })
  const home = setup({ ctx: fakeCtx({ appStorage: store }), feeds: { 'bronos.mail': mailFeed(items()) } })
  await Promise.all([work.inbox.first, home.inbox.first])
  await settle()
  assert.deepEqual(groups(work.ctx), { mail: ['m1', 'm2'] })
  await work.inbox.saveProjectSettings(bossRules())
  await settle()
  assert.deepEqual(groups(work.ctx), { boss: ['m1'], rest: ['m2'] }, 'every item placed again by the project set')
  assert.equal(rowOf(work.ctx, 'm1').reason, 'rule 1: from.address is lead@example.com')
  assert.deepEqual(work.ctx.slotPlacements.at(-1), null, "the project's agenda (off) moved the slot")
  assert.equal(work.ctx.lastState().agenda, 'off')
  await home.inbox.tick()
  assert.deepEqual(groups(home.ctx), { mail: ['m1', 'm2'] }, 'the other project still uses the global set')
  // A global change reaches the project that uses it, not the one with its own set.
  await home.inbox.saveSettings({ ...S.defaults(), rules: [] })
  await settle()
  await work.inbox.tick()
  assert.deepEqual(groups(work.ctx), { boss: ['m1'], rest: ['m2'] })
  assert.deepEqual(groups(home.ctx), { rest: ['m1', 'm2'] })
  // Snooze is per item, app-wide: whatever set placed it.
  await work.ctx.sendPanel({ type: 'snooze', key: rowOf(work.ctx, 'm1').key, choice: 'changes' })
  await home.inbox.tick()
  assert.deepEqual(groups(home.ctx), { rest: ['m2'] })
  // Back to the global set: placed again by it.
  await work.inbox.useGlobalSettings()
  await settle()
  assert.deepEqual(groups(work.ctx), { rest: ['m2'] })
  assert.equal(work.inbox.settingsSet(), 'global')
  work.inbox.dispose()
  home.inbox.dispose()
})

test('a project set written to the store is picked up on the next read like a global change; a damaged one is logged once and the global set applies', async () => {
  const { ctx, inbox } = setup({ feeds: { 'bronos.mail': mailFeed([item2('m1', { extra: { from: { name: 'Lead', address: 'lead@example.com' } } })]) } })
  await ctx.storage.set(S.KEY, 'junk')
  await inbox.first
  await settle()
  assert.deepEqual(groups(ctx), { mail: ['m1'] })
  assert.equal(inbox.settingsSet(), 'global')
  await inbox.tick()
  const damaged = ctx.logs.filter((l) => l[0] === 'warn' && /project rules: the stored set is damaged \(not an object\)/.test(l[1]))
  assert.equal(damaged.length, 1, 'logged once over two reads')
  await ctx.storage.set(S.KEY, bossRules('bottom'))
  await inbox.tick()
  assert.deepEqual(groups(ctx), { boss: ['m1'] })
  assert.deepEqual(ctx.slotPlacements.at(-1), [{ type: 'agenda', position: 'bottom', height: 140 }])
  await ctx.storage.delete(S.KEY)
  await ctx.sendPanel({ type: 'visible' })
  assert.deepEqual(groups(ctx), { mail: ['m1'] })
  inbox.dispose()
})

// ---- the `inbox` service: groups and the `new` event ----

const { fakeAnnotator } = require('./fakes')
/** A host with its own timers for the `new` event's wait (the stores' `timers`), beside Jev's. */
function newsSetup(o = {}) {
  const ctx = o.ctx || fakeCtx(o.ctxOpts)
  const clock = { t: o.t ?? NOW }
  for (const [id, feed] of Object.entries(o.feeds || {})) ctx.addProvider(id, feed)
  for (const [id, ann] of Object.entries(o.annotators || {})) ctx.addAnnotator(id, ann)
  const timers = fakeTimers()
  const waits = fakeTimers()
  const inbox = createInbox(ctx, { now: () => clock.t, callMs: 200, jevTimers: timers, timers: waits })
  return { ctx, clock, timers, waits, inbox }
}
const recent = (id, o = {}) => item2(id, { time: NOW - MIN, ...o })

test('new: a cold start with 50 items says nothing; one arriving a minute later is said once, as the contract has it', { timeout: 5000 }, async () => {
  const mail = mailFeed(Array.from({ length: 50 }, (_, i) => recent(`m${i}`)))
  const { ctx, clock, inbox } = newsSetup({ feeds: { 'bronos.mail': mail } })
  await inbox.first
  await settle()
  assert.deepEqual(ctx.news(), [])
  // `ccc inbox` and a rule test build the list too, but only a publish emits.
  await ctx.runCli(['list'])
  assert.deepEqual(ctx.news(), [])
  clock.t = NOW + MIN
  ctx.emitFeed('bronos.mail', 'item', recent('new1', { time: NOW + MIN, title: 'The contract is signed', extra: { from: { name: 'Ann Example', address: 'ann@example.com' }, mentionsMe: true } }))
  await settle()
  assert.deepEqual(ctx.news(), [{ key: 'bronos.mail:new1:new1-r1', source: 'bronos.mail', sourceLabel: 'Mail', kind: 'mail', group: 'mail', groupName: 'Mail', title: 'The contract is signed', from: 'Ann Example', line: null, time: NOW + MIN, mentionsMe: true }])
  await inbox.tick()
  ctx.emitFeed('bronos.mail', 'item', recent('new1', { time: NOW + MIN, title: 'The contract is signed (edited)' }))
  await settle()
  assert.equal(ctx.news().length, 1, 'the same rev again is not news')
  inbox.dispose()
})

test('new: a re-sync, a refresh snapshot or a source joining later re-adds known items silently', { timeout: 5000 }, async () => {
  const items = [recent('m1'), recent('m2')]
  const mail = mailFeed(items)
  const { ctx, inbox } = newsSetup({ feeds: { 'bronos.mail': mail } })
  await inbox.first
  await settle()
  ctx.emitFeed('bronos.mail', 'sync', { items: structuredClone(items), state: 'ok' })
  await settle()
  await inbox.refresh()
  await settle()
  ctx.emitFeed('bronos.mail', 'sync', { items: [], state: 'signedOut', message: 'Signed out' })
  ctx.emitFeed('bronos.mail', 'sync', { items: structuredClone(items), state: 'ok' })
  await settle()
  ctx.addProvider('bronos.chat', chatFeed([recent('c1'), recent('c2')]))
  await settle()
  assert.deepEqual(ctx.news(), [])
  ctx.emitFeed('bronos.chat', 'item', recent('c3'))
  await settle()
  assert.deepEqual(ctx.news().map((e) => e.key), ['bronos.chat:c3:c3-r1'])
  inbox.dispose()
})

test('new: never old, read or snoozed; a woken snooze is not news, a reply is', { timeout: 5000 }, async () => {
  const mail = mailFeed([recent('d1'), recent('s1')])
  const { ctx, clock, inbox } = newsSetup({ feeds: { 'bronos.mail': mail } })
  await inbox.first
  await settle()
  ctx.emitFeed('bronos.mail', 'item', item2('old', { time: NOW - 16 * MIN }))
  ctx.emitFeed('bronos.mail', 'item', recent('read', { read: true }))
  await settle()
  await ctx.sendPanel({ type: 'snooze', key: rowOf(ctx, 'd1').key, choice: 'changes' })
  await ctx.sendPanel({ type: 'snooze', key: rowOf(ctx, 's1').key, choice: '1h' })
  await settle()
  clock.t = NOW + 61 * MIN
  await inbox.tick()
  assert.ok(rowOf(ctx, 's1'), 'the snooze woke')
  assert.deepEqual(ctx.news(), [], 'old, read, and a woken snooze at the same rev')
  ctx.emitFeed('bronos.mail', 'item', recent('d1', { rev: 'd1-r2', time: clock.t - MIN }))
  await settle()
  assert.deepEqual(ctx.news().map((e) => e.key), ['bronos.mail:d1:d1-r2'], 'a reply wakes the snoozed item, as news')
  inbox.dispose()
})

test('new: with an annotator it waits for the line of that rev, else emits with line null at 20 s', { timeout: 5000 }, async () => {
  const mail = mailFeed([])
  const fm = fakeAnnotator({ label: 'Summary' }, [])
  const { ctx, waits, inbox } = newsSetup({ feeds: { 'bronos.mail': mail }, annotators: { 'bronos.fm': fm } })
  await inbox.first
  await settle()
  ctx.emitFeed('bronos.mail', 'item', recent('a'))
  ctx.emitFeed('bronos.mail', 'item', recent('b'))
  await settle()
  assert.deepEqual(ctx.news(), [], 'both wait for a line')
  ctx.emitAnnotate('bronos.fm', 'annotation', { source: 'bronos.mail', id: 'a', rev: 'a-r1', line: 'Ann wants a yes by Friday', labels: [] })
  await settle()
  assert.deepEqual(ctx.news().map((e) => [e.key, e.line]), [['bronos.mail:a:a-r1', 'Ann wants a yes by Friday']])
  waits.fire(20000)
  await settle()
  assert.deepEqual(ctx.news().map((e) => [e.key, e.line]), [['bronos.mail:a:a-r1', 'Ann wants a yes by Friday']], 'the timer only asks for a build: the clock has not moved')
  inbox.dispose()
})

test('new: the 20 s wait runs out on the clock, then the row is said without a line', { timeout: 5000 }, async () => {
  const { ctx, clock, waits, inbox } = newsSetup({ feeds: { 'bronos.mail': mailFeed([]) }, annotators: { 'bronos.fm': fakeAnnotator({ label: 'Summary' }, []) } })
  await inbox.first
  await settle()
  ctx.emitFeed('bronos.mail', 'item', recent('b'))
  await settle()
  clock.t = NOW + 20000
  waits.fire(20000)
  await settle()
  assert.deepEqual(ctx.news().map((e) => [e.key, e.line]), [['bronos.mail:b:b-r1', null]])
  inbox.dispose()
})

test('new: a source whose first snapshot failed seeds its first good one; only what comes after is news', { timeout: 5000 }, async () => {
  const mail = mailFeed([recent('m1'), recent('m2'), recent('m3')])
  mail.throwOn = 'snapshot'
  const { ctx, clock, inbox } = newsSetup({ feeds: { 'bronos.mail': mail } })
  await inbox.first
  await settle()
  mail.throwOn = null
  await inbox.refresh()
  await settle()
  assert.ok(rowOf(ctx, 'm1'), 'the good snapshot is listed')
  assert.deepEqual(ctx.news(), [], 'three recent unread items, none of them news')
  clock.t = NOW + MIN
  ctx.emitFeed('bronos.mail', 'item', recent('m4', { time: NOW + MIN }))
  await settle()
  assert.deepEqual(ctx.news().map((e) => e.key), ['bronos.mail:m4:m4-r1'])
  inbox.dispose()
})

test('new: an emit that throws loses that event only; the rest of the build is still emitted', { timeout: 5000 }, async () => {
  const mail = mailFeed([recent('m1')])
  const { ctx, inbox } = newsSetup({ feeds: { 'bronos.mail': mail } })
  await inbox.first
  await settle()
  const emit = ctx.services.emit
  let calls = 0
  ctx.services.emit = (...a) => {
    if (++calls === 1) throw new Error('the host refused (test)')
    return emit(...a)
  }
  ctx.emitFeed('bronos.mail', 'sync', { items: [recent('m1'), recent('n1'), recent('n2')], state: 'ok' })
  await settle()
  assert.equal(calls, 2, 'both in one build')
  assert.equal(ctx.news().length, 1)
  assert.ok(ctx.logs.some(([lv, m]) => lv === 'warn' && /new items: emit bronos\.mail:n\d:n\d-r1: the host refused/.test(m)), JSON.stringify(ctx.logs))
  inbox.dispose()
})

test('new: a placement pending on Jev waits for the answer and is said in its group', { timeout: 5000 }, async () => {
  const store = fakeAppStorage()
  await S.saveSettings(store, withBoss())
  const jev = fakeJev((it) => (it.text.startsWith('Urgent') ? 0.95 : 0.1))
  const { ctx, timers, inbox } = newsSetup({ ctx: fakeCtx({ appStorage: store, jev }), feeds: { 'bronos.mail': mailFeed([]) } })
  await inbox.first
  await settle()
  ctx.emitFeed('bronos.mail', 'item', recent('u1', { title: 'Urgent: the release' }))
  await settle()
  assert.equal(rowOf(ctx, 'u1').jev, 'pending')
  assert.deepEqual(ctx.news(), [])
  timers.fire()
  await settle()
  assert.deepEqual(ctx.news().map((e) => [e.key, e.group, e.groupName]), [['bronos.mail:u1:u1-r1', 'now', 'Now']])
  inbox.dispose()
})

test('the inbox service: groups() is the set in force with Rest last; an app with no provide runs as before', { timeout: 5000 }, async () => {
  const { ctx, inbox } = newsSetup({ feeds: { 'bronos.mail': mailFeed([recent('m1')]) } })
  await inbox.first
  assert.deepEqual(await ctx.provided.inbox.groups(), [{ id: 'now', name: 'Now' }, { id: 'chat', name: 'Chat' }, { id: 'mail', name: 'Mail' }, { id: 'jira', name: 'Jira' }, { id: 'rest', name: 'Rest' }])
  await inbox.saveSettings({ ...S.defaults(), groups: [{ id: 'now', name: 'Right now', collapsed: false, badge: true }, { id: 'rest', name: 'Rest', collapsed: true, badge: false }], rules: [] })
  assert.deepEqual(await ctx.provided.inbox.groups(), [{ id: 'now', name: 'Right now' }, { id: 'rest', name: 'Rest' }])
  inbox.dispose()
  const old = newsSetup({ ctxOpts: { noProvide: true }, feeds: { 'bronos.mail': mailFeed([recent('m1')]) } })
  await old.inbox.first
  old.ctx.emitFeed('bronos.mail', 'item', recent('m2'))
  await settle()
  assert.ok(rowOf(old.ctx, 'm2'), 'the list works')
  assert.deepEqual(old.ctx.emitted, [])
  assert.ok(!old.ctx.logs.some((l) => l[0] !== 'info' && /provide|new items/.test(l[1])), 'silently')
  old.inbox.dispose()
})


// ---- a placement provider active: Inbox's memory pushed to it ----------------------------------------
{
  const PF = require('./placement-fixtures')
  const { storageKey } = require('../dist/lib/state')
  const { keyOf } = require('../dist/lib/util')
  const T = { timeout: 10000 }
  const OWNER = { view: 'desktop', access: 'owner' }
  const memoryCalls = (pl) => pl.calls.filter((c) => c[0] === 'memory').map((c) => c[1])
  /** A stored snooze entry ("until it changes"), as lib/state.js writes one. */
  const snoozeEntry = (id, at, rev = `${id}-r1`) => ({ pluginId: 'bronos.mail', id, title: `Item ${id}`, badge: 'MAIL', kind: 'snooze', rev, at, until: null, seen: at })
  /** An older Inbox's Done entry: never sent (0.7.0 drops it). */
  const doneEntry = (id, at) => ({ ...snoozeEntry(id, at), kind: 'done' })

  test('memory: the provider\'s first set gets the snoozed entries of items in the feeds, newest first, at most 1000; never an old Done', T, async () => {
    // Two sources (one holds at most 1000 items): 1200 snoozed items in the feeds.
    const { fakeFeedV2: feedOf, CHAT: chatDesc } = require('./fakes')
    const items = Array.from({ length: 600 }, (_, i) => PF.item2(`d${i}`))
    const { pl, inbox } = await PF.active({
      items,
      prepare: (ctx) => {
        ctx.addProvider('bronos.chat', feedOf(chatDesc, Array.from({ length: 600 }, (_, i) => PF.item2(`c${i}`))))
        for (let i = 0; i < 600; i++) {
          ctx.appStorage.map.set(storageKey('bronos.mail', `d${i}`), snoozeEntry(`d${i}`, NOW - 100000 + 2 * i + 1))
          ctx.appStorage.map.set(storageKey('bronos.chat', `c${i}`), { ...snoozeEntry(`c${i}`, NOW - 100000 + 2 * i), pluginId: 'bronos.chat' })
        }
        // Not in any feed: never sent.
        ctx.appStorage.map.set(storageKey('bronos.mail', 'gone'), snoozeEntry('gone', NOW))
        // An older Inbox's Done of an item in the feed, the newest of all: dropped, never sent.
        ctx.addProvider('x.old', feedOf(chatDesc, [PF.item2('o1')]))
        ctx.appStorage.map.set(storageKey('x.old', 'o1'), { ...doneEntry('o1', NOW), pluginId: 'x.old' })
      },
    })
    const [first, ...rest] = memoryCalls(pl)
    assert.equal(first.full, true)
    assert.equal(first.entries.length, 1000)
    assert.deepEqual(first.entries[0], { source: 'bronos.mail', id: 'd599', rev: 'd599-r1', kind: 'snooze', at: NOW - 100000 + 1199 })
    assert.deepEqual(first.entries.at(-1), { source: 'bronos.chat', id: 'c100', rev: 'c100-r1', kind: 'snooze', at: NOW - 100000 + 200 })
    assert.equal(first.entries.some((e) => e.id === 'gone' || e.id === 'd0' || e.id === 'o1'), false)
    assert.deepEqual(rest, [], 'nothing changed since: no diff push')
    inbox.dispose()
  })

  test('memory: snooze, undo and a snoozed item back on a new rev each push a diff; a Mark read pushes nothing', T, async () => {
    const { ctx, pl, inbox } = await PF.active({ items: [PF.item2('a1'), PF.item2('a2'), PF.item2('a3')] })
    assert.deepEqual(memoryCalls(pl), [{ entries: [], full: true }])
    const pushed = () => memoryCalls(pl).slice(1).map((m) => m.entries.map((e) => [e.id, e.kind, e.rev]))
    await ctx.sendPanel({ type: 'snooze', key: keyOf('bronos.mail', 'a1'), choice: '1h' }, OWNER)
    await PF.settle()
    await ctx.sendPanel({ type: 'undo' }, OWNER)
    await PF.settle()
    await ctx.sendPanel({ type: 'snooze', key: keyOf('bronos.mail', 'a2'), choice: 'changes' }, OWNER)
    await PF.settle()
    await ctx.sendPanel({ type: 'snooze', key: keyOf('bronos.mail', 'a3'), choice: 'changes' }, OWNER)
    await PF.settle()
    ctx.emitFeed('bronos.mail', 'item', PF.item2('a3', { rev: 'a3-r2' }))
    await PF.settle()
    // A read item is a fact from the source, not Inbox's memory: nothing to push.
    ctx.emitFeed('bronos.mail', 'item', PF.item2('a1', { read: true }))
    await PF.settle()
    assert.deepEqual(pushed(), [[['a1', 'snooze', 'a1-r1']], [['a1', 'none', 'a1-r1']], [['a2', 'snooze', 'a2-r1']], [['a3', 'snooze', 'a3-r1']], [['a3', 'none', 'a3-r2']]])
    assert.ok(memoryCalls(pl).slice(1).every((m) => m.full === false))
    inbox.dispose()
  })

  test('memory: a provider that went active by its sync (the snapshot failed), or restarted (a new sync), gets the whole memory again', T, async () => {
    const { fakePlacement } = require('./fakes')
    const pl = fakePlacement({ groups: PF.GROUPS, placements: [], status: { text: 'on' } })
    pl.throwOn = 'snapshot'
    const { ctx, inbox } = await PF.active({
      items: [PF.item2('a1'), PF.item2('a2')],
      pl,
      prepare: (c) => c.appStorage.map.set(storageKey('bronos.mail', 'a1'), snoozeEntry('a1', NOW - 1000)),
    })
    assert.deepEqual(memoryCalls(pl), [], 'no full set yet: nothing pushed')
    pl.throwOn = null
    const SYNC = { groups: PF.GROUPS, placements: [], status: { text: 'on' } }
    ctx.emitPlacement('bronos.secretary', 'sync', SYNC)
    await PF.settle()
    const one = { source: 'bronos.mail', id: 'a1', rev: 'a1-r1', kind: 'snooze', at: NOW - 1000 }
    assert.deepEqual(memoryCalls(pl), [{ entries: [one], full: true }], 'active by its sync: the whole memory')
    // Diffs follow (they were skipped for good before).
    await ctx.sendPanel({ type: 'snooze', key: keyOf('bronos.mail', 'a2'), choice: 'changes' }, OWNER)
    await PF.settle()
    assert.deepEqual(memoryCalls(pl).at(-1).entries.map((e) => [e.id, e.kind]), [['a2', 'snooze']])
    // The provider reloaded (its memory gone): its start sync gets the whole memory again.
    ctx.emitPlacement('bronos.secretary', 'sync', SYNC)
    await PF.settle()
    const last = memoryCalls(pl).at(-1)
    assert.equal(last.full, true)
    assert.deepEqual(last.entries.map((e) => e.id).sort(), ['a1', 'a2'])
    inbox.dispose()
  })

  test('memory: a failed push holds diffs for a minute, then the next carries what was not taken; never a loop', T, async () => {
    const { ctx, pl, clock, inbox } = await PF.active({ items: [PF.item2('a1'), PF.item2('a2')] })
    pl.throwOn = 'memory'
    await ctx.sendPanel({ type: 'snooze', key: keyOf('bronos.mail', 'a1'), choice: 'changes' }, OWNER)
    await PF.settle()
    const tries = pl.count('memory')
    await ctx.sendPanel({ type: 'snooze', key: keyOf('bronos.mail', 'a2'), choice: 'changes' }, OWNER)
    await PF.settle()
    assert.equal(pl.count('memory'), tries, 'held for a minute after the failure')
    pl.throwOn = null
    clock.t += 61000
    await inbox.tick()
    await PF.settle()
    const last = pl.calls.filter((c) => c[0] === 'memory').at(-1)[1]
    assert.deepEqual(last.entries.map((e) => [e.id, e.kind]).sort(), [['a1', 'snooze'], ['a2', 'snooze']])
    assert.ok(pl.count('memory') <= tries + 1)
    inbox.dispose()
  })
}
