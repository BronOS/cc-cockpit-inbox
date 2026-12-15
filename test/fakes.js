'use strict'
// Fakes shared by the suites: a cc-cockpit ctx written from `ccc guide api` (0.10.0), with
// `ctx.services.useAll('inbox-feed')` over providers a test adds and removes, a `jev` provider behind
// `ctx.services.use`, an app-wide store two "windows" can share, and recorded posts, badges, headers,
// slot placements, overlay type buttons, notifications and opened links. Every name and id here is
// example data (Ann Example, APP-1). (bronos.calendar's fakes.js, with the services of a collector.)

const NOW = Date.parse('2026-11-03T12:42:00Z')
const HOUR = 3600000

/** A v2 FeedItem (design-v2 "The item") as a provider emits it. */
function item2(id, o = {}) {
  return {
    id,
    rev: o.rev || `${id}-r1`,
    title: o.title || `Item ${id}`,
    time: o.time === undefined ? NOW - HOUR : o.time,
    read: o.read === undefined ? false : o.read,
    actions: o.actions || [{ id: 'open', label: 'Open' }],
    ...(o.preview !== undefined ? { preview: o.preview } : {}),
    ...(o.labels !== undefined ? { labels: o.labels } : {}),
    ...(o.extra || {}),
  }
}

/**
 * A fake `inbox-feed` v2 provider: `snapshot()` answers `{ items: feed.items, state, message, asOf }`.
 * `feed.hold()` makes the next snapshot wait until the returned `release()` is called, answering what
 * `feed.items` held when the snapshot was asked (a snapshot that resolves late, after newer events).
 * `feed.throwOn` = 'snapshot' | 'describe' | 'act' makes that call reject; `feed.actReply` is what `act` answers.
 */
function fakeFeedV2(describe, items = [], opts = {}) {
  const feed = {
    items,
    state: 'ok',
    message: undefined,
    calls: [],
    throwOn: null,
    /** Called after a successful `act` (readable: a source that flips its read state and emits the item). */
    onAct: null,
    held: null,
    hold() {
      let release
      const gate = new Promise((r) => (release = r))
      feed.held = gate
      return () => release()
    },
    impl: {
      async describe() {
        feed.calls.push(['describe'])
        if (feed.throwOn === 'describe') throw new Error('describe broke')
        return describe
      },
      async features() {
        feed.calls.push(['features'])
        return opts.features || []
      },
      async snapshot() {
        feed.calls.push(['snapshot'])
        if (feed.throwOn === 'snapshot') throw new Error('snapshot broke')
        const answer = { items: structuredClone(feed.items), state: feed.state, asOf: NOW, ...(feed.message ? { message: feed.message } : {}) }
        if (feed.held) {
          const gate = feed.held
          feed.held = null
          await gate
        }
        return answer
      },
      async act(id, action, ...opts) {
        // A third argument (the open's `{ closeOnAction }`) is recorded only when one was passed.
        feed.calls.push(['act', id, action, ...opts])
        if (feed.throwOn === 'act') throw new Error(feed.throwMessage || 'act broke')
        const reply = feed.actReply || { ok: true }
        if (feed.onAct && reply.ok) feed.onAct(id, action)
        return reply
      },
    },
  }
  return feed
}

/** The actions of a readable item: Mark read while unread, Mark unread while read (as Gmail and Chat offer them). */
const readActions = (read) => [{ id: 'open', label: 'Open' }, read ? { id: 'markUnread', label: 'Mark unread' } : { id: 'markRead', label: 'Mark read' }]

/**
 * Make `feed` (provider `pluginId` of `ctx`) act like a real source on Mark read / Mark unread: the item's `read` flips,
 * its actions swap, its `rev` stays (a read change is not a new version), and the source emits the item.
 */
function readable(ctx, pluginId, feed) {
  feed.onAct = (id, action) => {
    if (action !== 'markRead' && action !== 'markUnread') return
    const at = feed.items.findIndex((x) => x.id === id)
    if (at < 0) return
    const read = action === 'markRead'
    feed.items[at] = { ...feed.items[at], read, actions: readActions(read) }
    ctx.emitFeed(pluginId, 'item', feed.items[at])
  }
  return feed
}

const CHAT = { label: 'Chat', badge: 'CHAT', color: 'green', kind: 'chat' }
const MAIL = { label: 'Mail', badge: 'MAIL', color: 'red', kind: 'mail' }
const JIRA = { label: 'Jira', badge: 'JIRA', color: 'blue', kind: 'issues' }

/**
 * A fake `inbox-annotate` v1 provider: `snapshot()` answers `{ annotations: ann.annotations }`;
 * `ann.hold()` and `ann.throwOn` ('snapshot' | 'describe') as the feed's; `ann.answer` replaces the
 * whole snapshot answer (a malformed one).
 */
function fakeAnnotator(describe = { label: 'Summary' }, annotations = []) {
  const ann = {
    annotations,
    calls: [],
    throwOn: null,
    held: null,
    answer: undefined,
    hold() {
      let release
      const gate = new Promise((r) => (release = r))
      ann.held = gate
      return () => release()
    },
    impl: {
      async describe() {
        ann.calls.push(['describe'])
        if (ann.throwOn === 'describe') throw new Error('describe broke')
        return describe
      },
      async features() {
        ann.calls.push(['features'])
        return []
      },
      async snapshot() {
        ann.calls.push(['snapshot'])
        if (ann.throwOn === 'snapshot') throw new Error('snapshot broke')
        const answer = ann.answer !== undefined ? ann.answer : { annotations: structuredClone(ann.annotations) }
        if (ann.held) {
          const gate = ann.held
          ann.held = null
          await gate
        }
        return answer
      },
    },
  }
  return ann
}

/**
 * A fake `inbox-placement` v1 provider (Secretary's side, docs/design-v2.md "The placement contract"):
 * `snapshot()` answers `pl.sync` (or `pl.answer` when set: a malformed one); `memory` and `rowAction` are
 * recorded, `rowAction` answers `pl.reply`. `pl.hold()` and `pl.throwOn` as the feed's. Every call counts
 * against a cap (200): a host that loops on it fails the test in a moment instead of spinning.
 */
function fakePlacement(sync = { groups: [], placements: [], status: { text: '' } }, describe = { label: 'Secretary', features: [] }) {
  const CAP = 200
  const pl = {
    sync,
    answer: undefined,
    reply: { ok: true },
    calls: [],
    throwOn: null,
    held: null,
    hold() {
      let release
      const gate = new Promise((r) => (release = r))
      pl.held = gate
      return () => release()
    },
    count: (name) => pl.calls.filter((c) => c[0] === name).length,
    impl: {},
  }
  const record = (call) => {
    if (pl.calls.length >= CAP) throw new Error('fakePlacement: call cap reached (a loop?)')
    pl.calls.push(call)
  }
  pl.impl = {
    async describe() {
      record(['describe'])
      if (pl.throwOn === 'describe') throw new Error('describe broke')
      return describe
    },
    async snapshot() {
      record(['snapshot'])
      if (pl.throwOn === 'snapshot') throw new Error('snapshot broke')
      const answer = pl.answer !== undefined ? pl.answer : structuredClone(pl.sync)
      if (pl.held) {
        const gate = pl.held
        pl.held = null
        await gate
      }
      return answer
    },
    async memory(arg) {
      record(['memory', arg])
      if (pl.throwOn === 'memory') throw new Error('memory broke')
      return { ok: true }
    },
    async rowAction(ref, action, data) {
      record(['rowAction', ref, action, data])
      if (pl.throwOn === 'rowAction') throw new Error('rowAction broke')
      return pl.reply
    },
  }
  return pl
}

/** A handle like the app's: every property but `on` is an async method, data copied both ways. */
function handleOf(getImpl, label, service = 'inbox-feed', on = () => () => {}) {
  return new Proxy(
    { on },
    {
      get(target, prop) {
        if (prop in target) return target[prop]
        if (prop === 'then') return undefined
        return async (...args) => {
          const impl = getImpl()
          if (!impl) throw new Error(`plugin ${label} no longer provides service "${service}"`)
          if (typeof impl[prop] !== 'function') throw new Error(`service "${service}" (plugin ${label}) has no method "${String(prop)}"`)
          return structuredClone(await impl[prop](...structuredClone(args)))
        }
      },
    }
  )
}

/**
 * One collected name's set, as the app keeps one per service: its own providers (pluginId -> fake, in
 * insertion order), event listeners and onChange listeners. Both names have a `sync` event, so an
 * event reaches only the listeners of its own service, as in the app.
 */
function collectedSet(service) {
  const providers = new Map()
  const eventListeners = []
  const changeListeners = []
  let changeQueued = false
  const changed = () => {
    if (changeQueued) return
    changeQueued = true
    queueMicrotask(() => {
      changeQueued = false
      for (const fn of changeListeners) fn()
    })
  }
  return {
    providers,
    listeners: () => eventListeners.length + changeListeners.length,
    add(pluginId, p) {
      providers.set(pluginId, p)
      changed()
    },
    remove(pluginId) {
      providers.delete(pluginId)
      changed()
    },
    emit(pluginId, event, data = {}) {
      for (const l of eventListeners) if (l.event === event) queueMicrotask(() => l.fn(structuredClone(data), pluginId))
    },
    set: Object.freeze({
      providers: () => [...providers.keys()].map((pluginId) => ({ pluginId, handle: handleOf(() => providers.get(pluginId)?.impl, pluginId, service) })),
      on: (event, fn) => {
        const l = { event, fn }
        eventListeners.push(l)
        return () => eventListeners.splice(eventListeners.indexOf(l), 1)
      },
      onChange: (fn) => {
        changeListeners.push(fn)
        return () => changeListeners.splice(changeListeners.indexOf(fn), 1)
      },
    }),
  }
}

/**
 * The collector's side of the services API: `useAll('inbox-feed')` and `useAll('inbox-annotate')`,
 * one set each. `addProvider` / `removeProvider` / `emitFeed(pluginId, event, data)` for feeds,
 * `addAnnotator` / `removeAnnotator` / `emitAnnotate` for annotators; a change fires onChange once a
 * turn. `opts.noAnnotate`: `useAll('inbox-annotate')` throws (an app that refuses the name).
 */
function fakeServices(ctx, opts) {
  const sets = { 'inbox-feed': collectedSet('inbox-feed'), 'inbox-annotate': collectedSet('inbox-annotate') }
  const feeds = sets['inbox-feed']
  const annotators = sets['inbox-annotate']
  ctx.feedListenerCount = () => feeds.listeners() + annotators.listeners() + placementListeners.length
  ctx.addProvider = (pluginId, feed) => feeds.add(pluginId, feed)
  ctx.removeProvider = (pluginId) => feeds.remove(pluginId)
  ctx.emitFeed = (pluginId, event, data) => feeds.emit(pluginId, event, data)
  ctx.addAnnotator = (pluginId, ann) => annotators.add(pluginId, ann)
  ctx.removeAnnotator = (pluginId) => annotators.remove(pluginId)
  ctx.emitAnnotate = (pluginId, event, data) => annotators.emit(pluginId, event, data)
  // The placement providers (pluginId -> fakePlacement) and the project's pick; the `use` listeners hear
  // only the picked provider's events, as core delivers them.
  const placements = new Map()
  const placementListeners = []
  ctx.placementPick = null
  ctx.addPlacement = (pluginId, pl, pick = true) => {
    placements.set(pluginId, pl)
    if (pick) ctx.placementPick = pluginId
  }
  ctx.removePlacement = (pluginId) => {
    placements.delete(pluginId)
    if (ctx.placementPick === pluginId) ctx.placementPick = null
  }
  ctx.emitPlacement = (pluginId, event, data = {}) => {
    if (pluginId !== ctx.placementPick) return
    for (const l of [...placementListeners]) if (l.event === event) queueMicrotask(() => l.fn(structuredClone(data)))
  }
  ctx.placementListenerCount = () => placementListeners.length
  const services = {
    useAll(name) {
      if (!Object.hasOwn(sets, name) || (name === 'inbox-annotate' && opts.noAnnotate)) throw new Error(`plugin bronos.inbox does not declare service "${name}" in services.collects`)
      // `opts.brokenAnnotate`: a set whose subscribe throws (a store's start() must not throw past its caller).
      if (name === 'inbox-annotate' && opts.brokenAnnotate) return Object.freeze({ ...sets[name].set, on: () => { throw new Error('on broke') } })
      return sets[name].set
    },
    use(name) {
      if (name === 'inbox-placement') {
        // `use` resolves the provider on every call, as the app does: the project's pick at call time.
        const on = (event, fn) => {
          const l = { event, fn }
          placementListeners.push(l)
          return () => placementListeners.splice(placementListeners.indexOf(l), 1)
        }
        return handleOf(() => (ctx.placementPick ? (placements.get(ctx.placementPick) || {}).impl : undefined), 'the placement provider', name, on)
      }
      if (name !== 'jev') throw new Error(`plugin bronos.inbox does not declare service "${name}" in services.uses`)
      return handleOf(() => ctx.jev && ctx.jev.impl, 'bronos.jev')
    },
    // `opts.provider`: an app with `services.provider` (left out otherwise, as on an older app). It throws for a
    // collected name, as the app does; `ctx.providerThrows` makes every read throw.
    provider(name) {
      if (ctx.providerThrows) throw new Error('provider read failed (test)')
      if (Object.hasOwn(sets, name)) throw new Error(`service "${name}" is collected: read useAll("${name}").providers()`)
      if (name === 'inbox-placement') return ctx.placementPick && placements.has(ctx.placementPick) ? ctx.placementPick : null
      if (name === 'jev') return ctx.jev ? 'bronos.jev' : null
      throw new Error(`plugin bronos.inbox does not declare service "${name}" in services.uses`)
    },
    available: (name) => (name === 'jev' ? Boolean(ctx.jev) : Object.hasOwn(sets, name) && sets[name].providers.size > 0),
    // Inbox provides `inbox` (groups, the `new` event): recorded as the app would deliver them (copies).
    provide(name, impl) {
      if (name !== 'inbox') throw new Error(`plugin bronos.inbox does not declare service "${name}" in services.provides`)
      ctx.provided[name] = impl
    },
    emit(name, event, data) {
      if (name !== 'inbox') throw new Error(`plugin bronos.inbox does not provide service "${name}"`)
      ctx.emitted.push({ name, event, data: structuredClone(data) })
    },
    caller: () => undefined,
  }
  if (opts.old || (opts.missing || []).includes('useAll')) delete services.useAll
  if (!opts.provider) delete services.provider
  // `opts.noProvide`: an app whose services have no provide and emit (Inbox must run on as before).
  if (opts.noProvide) {
    delete services.provide
    delete services.emit
  }
  return services
}

/**
 * A fake `jev` provider: `grid(items, questions)` answers `score(item, question)` (default 0.9) for
 * every item as a `noul` answer and records each call. `jev.fail` makes the next calls reject.
 */
function fakeJev(score = () => 0.9) {
  const jev = {
    calls: [],
    fail: false,
    score,
    impl: {
      async grid(items, questions) {
        jev.calls.push({ items, questions })
        if (jev.fail) throw new Error('jev: cap reached')
        const [qid, q] = Object.entries(questions)[0]
        const results = {}
        for (const it of items) results[it.id] = { answers: { [qid]: { noul: jev.score(it, q.instructions) } } }
        return { results, stats: {} }
      },
    },
  }
  return jev
}

/**
 * The app-wide store (ctx.appStorage), shared by two ctxs to play two windows. Calls are atomic, a
 * get-then-set is not. `failNext(method, n = 1)` makes the next `n` calls of `get`, `set`, `delete`
 * or `keys` reject (a storage hiccup: main busy, the file locked), for the host's error paths.
 */
function fakeAppStorage() {
  const store = new Map()
  const failing = { get: 0, set: 0, delete: 0, keys: 0 }
  const trip = (m) => {
    if (failing[m] > 0) {
      failing[m]--
      throw new Error(`appStorage.${m} failed (test)`)
    }
  }
  return {
    map: store,
    failNext(method, n = 1) {
      if (!(method in failing)) throw new Error(`failNext: unknown method ${method}`)
      failing[method] += n
    },
    async get(k) {
      trip('get')
      return store.has(k) ? structuredClone(store.get(k)) : undefined
    },
    async set(k, v) {
      trip('set')
      if (typeof k !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(k)) throw new Error(`bad storage key ${k}`)
      store.set(k, structuredClone(v))
    },
    async delete(k) {
      trip('delete')
      store.delete(k)
    },
    async keys() {
      trip('keys')
      return [...store.keys()]
    },
    async increment(k, by = 1) {
      const v = store.has(k) ? store.get(k) : 0
      if (typeof v !== 'number') throw new Error(`${k} is not a number`)
      store.set(k, v + by)
      return v + by
    },
  }
}

/**
 * A ctx good enough for dist/host.js. `opts.old`: an app before 0.10.0 (no `useAll`, `slots` or
 * `overlay.buttons`); `opts.missing`: a list of those names to leave out one by one. `opts.appStorage`:
 * share one store. `opts.jev`: a `fakeJev` provider (none by default).
 */
function fakeCtx(opts = {}) {
  const panelListeners = []
  const actionListeners = []
  const pageOpeners = []
  const ctx = {
    api: 1,
    pluginId: 'bronos.inbox',
    settings: Object.freeze({ project: {}, app: {} }),
    posts: [],
    postOpts: [],
    badges: [],
    logs: [],
    external: [],
    notes: [],
    schedules: [],
    jev: opts.jev || null,
    headers: [],
    slotPlacements: [],
    overlayButtons: new Map(),
    provided: {},
    emitted: [],
    /** The `new` events emitted so far (data only). */
    news: () => ctx.emitted.filter((e) => e.event === 'new').map((e) => e.data),
    appStorage: opts.appStorage || fakeAppStorage(),
    storage: fakeAppStorage(),
    log: {
      info: (...a) => ctx.logs.push(['info', a.join(' ')]),
      warn: (...a) => ctx.logs.push(['warn', a.join(' ')]),
      error: (...a) => ctx.logs.push(['error', a.join(' ')]),
    },
    badge: (panel, v) => ctx.badges.push(v),
    schedule(seconds, fn) {
      const s = { seconds, fn, stopped: false }
      ctx.schedules.push(s)
      return () => {
        s.stopped = true
      }
    },
    async notify(text, o) {
      ctx.notes.push({ text, opts: o === undefined ? undefined : structuredClone(o) })
      return { clicked: false }
    },
    async openExternal(url) {
      ctx.external.push(url)
    },
    panels: {
      post: (panel, m, o) => {
        if (JSON.stringify(m).length > 1024 * 1024) throw new Error('panel message over 1 MiB')
        ctx.posts.push(structuredClone(m))
        // The options beside each post (`{ view }`: that view's page only), kept apart so `posts` keeps its shape.
        ctx.postOpts.push(o === undefined ? null : structuredClone(o))
      },
      onMessage: (panel, fn) => {
        panelListeners.push(fn)
        return () => panelListeners.splice(panelListeners.indexOf(fn), 1)
      },
      header: (panel, spec) => ctx.headers.push(structuredClone(spec)),
      onAction: (panel, fn) => {
        actionListeners.push(fn)
        return () => actionListeners.splice(actionListeners.indexOf(fn), 1)
      },
      slots: (panel, placements) => ctx.slotPlacements.push(structuredClone(placements)),
      show() {},
    },
    slots: {
      onOpen() {
        throw new Error('Inbox provides no slot')
      },
      available: async () => true,
    },
    overlay: {
      buttons: (type, provider) => {
        ctx.overlayButtons.set(type, provider)
        return () => ctx.overlayButtons.delete(type)
      },
    },
    settingsPage: {
      onOpen: (fn) => {
        pageOpeners.push(fn)
        return () => pageOpeners.splice(pageOpeners.indexOf(fn), 1)
      },
    },
    /**
     * The settings page opened in this window: the host's `onOpen` listeners get a page like the app's
     * (`scope`, `post`, `onMessage`, `onClose`). Resolves `{ posts, send(m), close(), last(type) }`;
     * `send` waits for the host's handlers, `posts` are copies, as the port's JSON would make them.
     */
    openSettingsPage(scope = 'app') {
      const listeners = []
      const closers = []
      const page = {
        posts: [],
        async send(m) {
          for (const fn of listeners) await fn(structuredClone(m))
        },
        close() {
          for (const fn of closers.splice(0)) fn()
        },
        last(type) {
          return [...page.posts].reverse().find((m) => m.type === type)
        },
      }
      const instance = Object.freeze({
        scope,
        post: (m) => {
          if (JSON.stringify(m).length > 1024 * 1024) throw new Error('settings page message over 1 MiB')
          page.posts.push(JSON.parse(JSON.stringify(m)))
        },
        onMessage: (fn) => {
          listeners.push(fn)
          return () => listeners.splice(listeners.indexOf(fn), 1)
        },
        onClose: (fn) => {
          closers.push(fn)
          return () => closers.splice(closers.indexOf(fn), 1)
        },
      })
      for (const fn of pageOpeners) fn(instance)
      return page
    },
    /** The header action `id` clicked. */
    clickAction(id) {
      for (const fn of actionListeners) fn(id)
    },
    /** The overlay type buttons Inbox shows for an `inbox-item` overlay with this data. */
    async buttonsFor(data, type = 'inbox-item') {
      const provider = ctx.overlayButtons.get(type)
      return provider ? provider(structuredClone({ type: { name: type, data }, title: 'An item', opener: 'bronos.mail' })) : []
    },
    /** A panel message; `from` (`{ view, access }`) is what the app passes as the listener's second argument. */
    async sendPanel(m, from) {
      for (const fn of panelListeners) await fn(structuredClone(m), from === undefined ? undefined : structuredClone(from))
    },
    /** The posts one view's page got: the broadcast ones and those for that view. */
    postsTo(view) {
      return ctx.posts.filter((m, i) => ctx.postOpts[i] === null || ctx.postOpts[i].view === view)
    },
    cli: {
      register: (name, fn) => {
        ctx.cliName = name
        ctx.cliHandler = fn
        return () => {
          ctx.cliHandler = null
        }
      },
    },
    /** `ccc inbox <argv>`; `stdin` is what a `stdin: true` command gets ('' when nothing is piped). */
    async runCli(argv, stdin = '', signal = new AbortController().signal) {
      return ctx.cliHandler(argv, { stdin, cwd: '/tmp', signal })
    },
    /** What a host still holds on this ctx: panel and action listeners, overlay providers, running timers, the CLI, feed subscriptions. */
    live() {
      return {
        panel: panelListeners.length,
        actions: actionListeners.length,
        overlay: ctx.overlayButtons.size,
        timers: ctx.schedules.filter((s) => !s.stopped).length,
        cli: Boolean(ctx.cliHandler),
        feed: ctx.feedListenerCount(),
        settingsPage: pageOpeners.length,
      }
    },
    lastState() {
      return [...ctx.posts].reverse().find((m) => m.type === 'state')
    },
  }
  ctx.services = fakeServices(ctx, opts)
  // `opts.views`: an app with `ctx.views` (guests). `openView(view, access)` / `closeView(view)` play a page
  // connecting and the last one closing; a new listener first hears every view already open.
  if (opts.views) {
    const open = new Map()
    const viewListeners = []
    ctx.views = Object.freeze({
      access: (view) => open.get(view),
      onChange(fn) {
        viewListeners.push(fn)
        for (const [view, access] of open) fn({ view, access })
        return () => viewListeners.splice(viewListeners.indexOf(fn), 1)
      },
    })
    ctx.openView = (view, access) => {
      open.set(view, access)
      for (const fn of [...viewListeners]) fn({ view, access })
    }
    ctx.closeView = (view) => {
      open.delete(view)
      for (const fn of [...viewListeners]) fn({ view, access: undefined })
    }
    ctx.viewListenerCount = () => viewListeners.length
  }
  const missing = opts.old ? ['slots', 'overlay.buttons'] : opts.missing || []
  if (missing.includes('slots')) delete ctx.slots
  if (missing.includes('overlay.buttons')) delete ctx.overlay.buttons
  return ctx
}

/** Let queued microtasks and promise continuations run. */
const flush = () => new Promise((r) => setImmediate(r))

module.exports = { NOW, HOUR, item2, readActions, readable, fakeFeedV2, fakeAnnotator, fakePlacement, fakeJev, fakeAppStorage, fakeCtx, flush, CHAT, MAIL, JIRA }
