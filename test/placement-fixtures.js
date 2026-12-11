'use strict'
// Fixtures for the tests of Inbox with a placement provider active (placement, hardening and host tests): a
// placement as Secretary sends one, an Inbox over one mail feed with the owner's and a guest's views open.
const S = require('../dist/lib/settings')
const { createInbox } = require('../dist/host')
const { fakeCtx, fakeFeedV2, fakePlacement, item2, flush, NOW, MAIL } = require('./fakes')

async function settle() {
  for (let i = 0; i < 20; i++) await flush()
}

/** A placement of mail item `id` (judged, in `act`, at `<id>-r1`, unless `o` says otherwise). */
const P = (id, o = {}) => ({ source: 'bronos.mail', id, rev: o.rev || `${id}-r1`, state: o.state || 'judged', ...(o.state === 'pending' ? {} : { group: o.group || 'act' }), ...o.extra })
const GROUPS = [{ id: 'act', name: 'To act on', badge: true }, { id: 'fyi', name: 'FYI' }]

/** Timers that fire only when asked (`fire(maxMs)`). */
function manualTimers() {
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
    fire(maxMs = Infinity) {
      for (const [id, t] of [...list]) {
        if (t.ms > maxMs) continue
        list.delete(id)
        t.fn()
      }
    },
  }
}

// Inbox's own set for these tests: a rule to Now, a rule to Rest, a rule to a group that no longer exists.
const RULES = {
  ...S.defaults(),
  groups: [{ id: 'now', name: 'Now', collapsed: false, badge: true }, { id: 'mail', name: 'Mail', collapsed: false, badge: false }, { id: 'rest', name: 'Rest', collapsed: true, badge: false }],
  rules: [
    { id: 'urgent', enabled: true, group: 'now', when: [{ field: 'title', op: 'contains', value: 'urgent' }] },
    { id: 'bulk', enabled: true, group: 'rest', when: [{ field: 'labels', op: 'has', value: 'bulk' }] },
    { id: 'gone', enabled: true, group: 'deleted-group', when: [{ field: 'title', op: 'contains', value: 'old group' }] },
  ],
}

/**
 * An Inbox over one mail feed with a placement provider picked, the owner's desktop view and a read guest's browser
 * view open (`o.views`: view -> access). `o.items`, `o.sync` (the provider's full set), `o.pl`, `o.annotators`
 * (pluginId -> fake), `o.prepare(ctx)` (before Inbox starts), `o.rules`.
 */
async function active(o = {}) {
  const ctx = fakeCtx({ views: true, provider: true })
  for (const [v, a] of Object.entries(o.views || { desktop: 'owner', 'web:1': 'read' })) ctx.openView(v, a)
  const feed = fakeFeedV2(MAIL, o.items || [])
  ctx.addProvider('bronos.mail', feed)
  for (const [id, ann] of Object.entries(o.annotators || {})) ctx.addAnnotator(id, ann)
  const pl = o.pl || fakePlacement(o.sync || { groups: GROUPS, placements: [], status: { text: 'on' } })
  ctx.addPlacement('bronos.secretary', pl)
  if (o.prepare) await o.prepare(ctx)
  const clock = { t: o.t ?? NOW }
  const timers = manualTimers()
  const inbox = createInbox(ctx, { now: () => clock.t, callMs: 200, jevTimers: timers, timers })
  await inbox.first
  await inbox.saveSettings(o.rules || RULES)
  await settle()
  return { ctx, feed, pl, clock, timers, inbox }
}
/** The last state one view's page got. */
const stateOf = (ctx, view) => [...ctx.postsTo(view)].reverse().find((m) => m.type === 'state')
/** group id -> row ids, groups with rows only. */
const rowsBy = (s) => Object.fromEntries(s.groups.filter((g) => g.rows.length).map((g) => [g.id, g.rows.map((r) => r.id)]))
const rowIn = (s, id) => s.groups.flatMap((g) => g.rows).find((r) => r.id === id)

module.exports = { settle, P, GROUPS, RULES, manualTimers, active, stateOf, rowsBy, rowIn, item2, NOW }
