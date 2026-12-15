'use strict'
// The Inbox panel v2 (docs/design-v2.md "The panel"): draws the host's `{ type: 'state', version: 2 }`
// message (dist/host.js `snapshot`) with the app's component stylesheet and posts what the person does
// back by row key; the host finds the item, its source and its actions itself and never takes an id,
// a rev or an action list from this page. Every text from a source goes in through textContent, never
// as markup; a colour is a palette name used as a class. The decisions (rows, groups, chips, source
// lines, keys) live in rowlogic.js, pure and tested; this file only builds elements and handles input.
//
// Built once: the toolbar (the search field must keep its caret and text while state messages
// redraw the rest). Redrawn on every state: the chips, the source lines, the groups or the Read view
// or the search results, the undo toast. The app draws the title bar (updated time, refresh, the gear
// to Inbox's settings page) and the agenda slot; this page draws no settings.
//
// The page tells the host when it comes into sight or its window gets focus (`visible`), so a snooze in
// another window shows here at once. A 15 s timer redraws the ages; a 1 s one drops the undo toast
// when its time is up.

let state = null
/** The annotators' labels of the last state (rowlogic annotatorLabels), for the rows' hover. */
let annotatorNames = new Map()
/** The placement provider's name (the owner's state only), for a placed row's summary hover. */
let placementName = ''
const ui = {
  filter: 'all',
  sel: null,
  menu: null,
  // A group's open state as the person left it on this page, by group id, over the one the host
  // remembers for every window (state.groupsOpen: a page has an opaque origin, no localStorage).
  // Groups never touched follow their setting.
  open: {},
  searching: false,
  notice: null,
  // The open Wrong? form: `{ key, group, actions, note, improve }`, what the person entered so far (a state
  // message redraws the page, so the form is drawn again from this, with the focus and caret put back).
  wrong: null,
}
let noticeTimer = null

/** A line at the top of the panel for 8 seconds: the host's notices and the page's own. */
function showNotice(text) {
  ui.notice = text
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => {
    ui.notice = null
    gate.request()
  }, 8000)
  gate.request()
}
let searchTimer = null
let searchSynced = false
let model = null
// Redraws from a state message or a timer wait while a mouse button is down (rowlogic.js
// createRenderGate: a redraw between press and release loses the click). Redraws a click itself asks
// for call render() directly.
const gate = createRenderGate(() => render())
document.addEventListener('pointerdown', () => gate.down(), true)
document.addEventListener('pointerup', () => gate.up(), true)
document.addEventListener('pointercancel', () => gate.up(), true)

const post = (type, extra) => ccPanel.post({ type, ...extra })
const $ = (id) => document.getElementById(id)

function el(tag, props, ...children) {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') n.className = v
    else if (k === 'text') n.textContent = v
    else if (k === 'onclick') n.addEventListener('click', v)
    else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : String(v))
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) n.append(c)
  return n
}

/** A button whose click does not also reach the row under it. */
function button(label, onclick, title, cls) {
  return el('button', { type: 'button', title, class: cls, onclick: (ev) => { ev.stopPropagation(); onclick() } }, label)
}

// ---- the toolbar (built once) ----

const search = el('input', { type: 'search', id: 'q', placeholder: 'Search', 'aria-label': 'Search every item, Rest and read ones included (/)', autocomplete: 'off', spellcheck: 'false' })
const chips = el('div', { class: 'chips', role: 'group', 'aria-label': 'Show' })

function sendSearch() {
  clearTimeout(searchTimer)
  searchTimer = null
  post('search', { query: search.value })
}

search.addEventListener('input', () => {
  ui.searching = search.value.trim() !== ''
  clearTimeout(searchTimer)
  searchTimer = setTimeout(sendSearch, 200)
})
search.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') {
    ev.preventDefault()
    leaveSearch()
  } else if (ev.key === 'Enter' || ev.key === 'ArrowDown') {
    // From the field into the results: the first row takes the keyboard.
    ev.preventDefault()
    if (searchTimer) sendSearch()
    const keys = model ? selectableKeys(model) : []
    if (keys.length) {
      ui.sel = keys[0]
      render()
      focusSel()
    }
  }
})

function leaveSearch() {
  const had = search.value !== '' || (state && state.search)
  search.value = ''
  ui.searching = false
  if (had) sendSearch()
  search.blur()
  focusSel()
}

// ---- rows ----

function snoozeMenu(key) {
  const box = el('div', { class: 'menu', role: 'menu', 'aria-label': 'Snooze until' }, el('div', { class: 'menu-h cc-muted', text: 'Snooze until…' }))
  for (const c of snoozeChoices(Date.now())) {
    box.append(el('button', { type: 'button', role: 'menuitem', class: 'cc-ghost', onclick: (ev) => { ev.stopPropagation(); snooze(key, c.choice) } }, el('span', { text: c.label }), el('kbd', { class: 'cc-kbd', text: c.key })))
  }
  return box
}

function rowShell(key, m, extraClass) {
  const selected = ui.sel === key
  return el('li', {
    class: ['cc-row', 'inbox-row', extraClass].filter(Boolean).join(' '),
    tabindex: selected ? '0' : '-1',
    'aria-selected': selected ? 'true' : 'false',
    'data-key': key,
  }, el('span', { class: `cc-badge ${m.color}`, text: m.badge, title: m.source }))
}

function onRowClick(li, key, canOpen) {
  li.addEventListener('click', () => {
    // Selecting text in a row is not a click on it.
    if (window.getSelection && String(window.getSelection()).length) return
    ui.sel = key
    ui.menu = null
    if (canOpen) post('open', { key })
    render()
  })
}

/** The first line: the title (or a chat row's place · sender) and the time column at its right end. */
function firstLineEl(m) {
  let title
  if (m.head) {
    const h = m.head
    title = el('span', { class: 'cc-row-title head', title: [h.place, h.thread, h.from].filter(Boolean).join(' · ') })
    if (h.dm) title.append(el('span', { class: 'dm', text: 'DM', title: 'A direct message' }))
    title.append(document.createTextNode(h.place))
    if (h.thread) title.append(el('span', { class: 'sep', text: ' › ' }), document.createTextNode(h.thread))
    if (h.from) title.append(el('span', { class: 'sep', text: ' · ' }), el('span', { class: 'from', text: h.from }))
  } else title = el('span', { class: 'cc-row-title', text: m.title, title: m.title })
  return el('div', { class: 'l1' }, title, m.due ? el('span', { class: 'due', text: `due ${m.due}`, title: `Due: ${m.due}` }) : null, m.when ? el('span', { class: 'when', text: m.when, title: m.whenTitle }) : null)
}

/** The Wrong? form under a row (the placement provider's): where it belongs, which of its actions were wrong, a note. */
function wrongFormEl(r, groupId) {
  const f = wrongForm(state, r, groupId, ui.wrong)
  const keep = () => {
    ui.wrong = { key: f.key, rev: f.rev, stale: f.stale, group: f.group, actions: f.choices.filter((c) => c.on).map((c) => c.id), note: f.note, improve: f.improve }
  }
  keep()
  // The words are the approved mock-up's (wrong.html); what the form sends is the same one 'wrong' message.
  // Not a <form>: the panel frame is sandboxed without allow-forms, so a submit never fires (Chromium blocks it before
  // the event and only logs "Blocked form submission"). Save as a case was a submit button and did nothing at all in
  // the app, the form staying open with no notice and no message to the host. Its click sends instead.
  const form = el('div', { class: 'wrong-form', role: 'form', 'aria-labelledby': 'wrong-title' }, el('div', { id: 'wrong-title', class: 'wrong-title', text: 'What should have happened?' }))
  // A click or a key in the form is the form's, never the row's (the row click opens the item).
  form.addEventListener('click', (ev) => ev.stopPropagation())
  // Esc anywhere in the form is Cancel (the page's key handler skips fields, so Esc in the note or the select did
  // nothing), and the keyboard goes back to the row.
  form.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape' || ev.altKey || ev.ctrlKey || ev.metaKey) return
    ev.preventDefault()
    ev.stopPropagation()
    ui.wrong = null
    render()
    focusSel()
  })
  const select = el('select', { name: 'group', 'aria-label': 'Right group' })
  for (const g of f.groups) select.append(el('option', { value: g.id, selected: g.id === f.group, text: g.now ? `${g.name} (now)` : g.name }))
  select.addEventListener('change', () => {
    f.group = select.value
    keep()
  })
  form.append(el('label', { class: 'line' }, el('span', { text: 'Right group' }), select))
  // With no groups from the provider the select is empty and Send stays off: say why, and tie it to Send.
  if (!f.groups.length) form.append(el('p', { id: 'wrong-nogroups', class: 'wrong-help', text: `${placementName || 'The sorter'} has no groups to choose from: check its instructions.` }))
  if (f.choices.length) {
    const box = el('fieldset', { class: 'choices' }, el('legend', { class: 'cc-muted', text: 'Actions' }))
    for (const c of f.choices) {
      const cb = el('input', { type: 'checkbox', name: `c:${c.id}`, checked: c.on })
      cb.addEventListener('change', () => {
        c.on = cb.checked
        keep()
      })
      box.append(el('label', { class: 'check' }, cb, c.label))
    }
    form.append(box)
  }
  const note = el('textarea', { name: 'note', rows: '2', maxlength: '500', placeholder: 'What was wrong (optional)' })
  note.value = f.note
  note.addEventListener('input', () => {
    f.note = note.value.slice(0, 500)
    keep()
  })
  form.append(note)
  const improve = el('input', { type: 'checkbox', name: 'improve', checked: f.improve })
  improve.addEventListener('change', () => {
    f.improve = improve.checked
    keep()
  })
  form.append(el('label', { class: 'check' }, improve, 'Improve with Claude'))
  // Both buttons carry a name: a redraw puts the focus back on the form's control with the same name (render's
  // `inForm`), and without one the focus fell to the row on each state message or 15 s tick.
  const cancel = button('Cancel', () => { ui.wrong = null; render(); focusSel() }, 'Close without sending', 'cc-ghost')
  cancel.name = 'cancel'
  const send = () => {
    post('wrong', wrongMessage(f))
    ui.wrong = null
    render()
    focusSel()
  }
  form.append(el('div', { class: 'buttons' }, el('button', { type: 'button', name: 'send', class: 'cc-primary', disabled: f.group ? undefined : true, 'aria-describedby': f.groups.length ? undefined : 'wrong-nogroups', onclick: send }, 'Save as a case'), cancel))
  return form
}

/** Wrong? opens the row's form with the keyboard in it (its group select), or closes it and goes back to the row. */
function toggleWrong(key) {
  ui.sel = key
  ui.wrong = ui.wrong && ui.wrong.key === key ? null : { key }
  render()
  const first = ui.wrong && document.querySelector('.wrong-form select, .wrong-form input, .wrong-form textarea')
  if (first) first.focus({ preventScroll: true })
  else focusSel()
}

function rowEl(r, groupId) {
  const m = rowModel(r, Date.now(), annotatorNames, placementName)
  const li = rowShell(m.key, m, m.unread ? 'cc-unread' : '')
  // The meta text in a span of its own: the CSS drops the dot before the first part, and a bare text
  // node is no :first-child, so a mark after it would lose its dot.
  const meta = el('span', { class: 'cc-row-meta' }, m.meta ? el('span', { text: m.meta }) : null)
  for (const mark of m.marks) meta.append(el('span', { class: 'mark', text: mark }))
  if (m.reason) meta.append(el('span', { class: 'reason', text: m.reason }))
  const main = el('div', { class: 'cc-row-main' }, firstLineEl(m))
  // An annotator's line: the row's main text, led by a teal ✦ whose hover names the annotator, then
  // the source's own text as one dim line. Nothing else of the row changes.
  const summary = m.summary
    ? [el('span', { class: 'sum' }, el('span', { class: 'mk', text: '✦', title: m.summaryTitle }), m.summary),
       m.original ? el('span', { class: 'orig', text: m.original }) : null]
    : []
  // A chat row: the message (or the summary and the original), then the meta (marks, reason).
  // Others: the meta (from · place), then the preview (or the summary and the original).
  if (m.message) main.append(el('span', { class: 'msg', text: m.message, title: m.message }))
  const chatSummary = m.head !== null
  if (chatSummary) for (const s of summary) if (s) main.append(s)
  if (m.meta || m.marks.length || m.reason) main.append(meta)
  if (!chatSummary) for (const s of summary) if (s) main.append(s)
  if (m.preview) main.append(el('span', { class: 'preview cc-muted', text: m.preview }))
  // The placement provider's reason, a dim line (two at most; the hover keeps the whole text).
  if (m.why) main.append(el('span', { class: 'why', text: m.why, title: m.why }))
  if (m.labels.length || m.notes.length) {
    const labels = el('span', { class: 'labels' })
    for (const n of m.notes) labels.append(el('span', { class: `cc-chip note note-${noteKind(n)}`, text: n }))
    for (const l of m.labels) labels.append(el('span', { class: 'cc-chip', text: l }))
    main.append(labels)
  }
  // A row the provider acted on (it offers Undo: filed, marked read) shows Undo and Wrong? as a line of its own, as the
  // approved mock-up does: undoing is the first thing a person looks for there, and a hover strip hides it. The strip
  // then leaves those two out, so no button is there twice.
  const undo = m.rowActions.find((a) => a.id === 'undo')
  const wrong = m.rowActions.find((a) => a.id === 'wrong')
  const undoBtn = (a) => button(a.label, () => post('rowAction', { key: m.key, action: 'undo' }), `${a.label}: take back what ${placementName || 'it'} did`)
  const wrongBtn = (a, cls) => button(a.label, () => toggleWrong(m.key), 'Say where it belongs and what was wrong', cls)
  if (undo) main.append(el('span', { class: 'undo-line' }, undoBtn(undo), wrong ? wrongBtn(wrong, 'cc-ghost') : null))
  li.append(main)
  // The strip: Inbox's own Snooze, the source's actions (Mark read `e`, Mark unread `u`), then Wrong? (the mock-up's order).
  const strip = []
  for (const a of m.actions) {
    if (a.own && a.id === 'snooze') strip.push(button('Snooze', () => { ui.sel = m.key; ui.menu = ui.menu === m.key ? null : m.key; render() }, 'Snooze (s)'))
    else if (!a.own && (a.id === 'markRead' || a.id === 'markUnread')) strip.push(button(a.label, () => sourceAct(m.key, a.id), `${a.label} in ${m.source} (${a.id === 'markRead' ? 'e' : 'u'})`))
    else strip.push(button(a.label, () => post('act', { key: m.key, action: a.id }), `${a.label} in ${m.source}`))
  }
  if (!undo && wrong) strip.push(wrongBtn(wrong))
  if (strip.length) li.append(el('span', { class: 'cc-row-actions' }, ...strip))
  if (ui.menu === m.key) li.append(snoozeMenu(m.key))
  onRowClick(li, m.key, m.canOpen)
  // The open Wrong? form goes in a list item of its own under the row, at the list's full width: inside the row (a
  // flex line that does not wrap) it became a narrow third column beside the badge and the text, under the row's
  // action strip.
  if (ui.wrong && ui.wrong.key === m.key && m.rowActions.some((a) => a.id === 'wrong')) return [li, el('li', { class: 'wrong-item' }, wrongFormEl(r, groupId))]
  return [li]
}

function groupEl(g) {
  // One count per header in the provider's special group (Filed): its "· N today" alone, as the mock-up does ("Filed ·
  // 12 today"); "FILED 1 · 1 TODAY" read as two counts of one thing (QA I4). Other groups keep their count.
  const today = g.today !== undefined ? el('span', { class: 'today cc-muted', text: `· ${g.today} today` }) : null
  const head = () => [el('span', { text: g.name }), g.special && today ? null : el('span', { class: 'cc-count', text: String(g.count) }), today]
  // Not judged yet is always open (viewModel): drawn as details it showed a chevron, a click shut it and the next
  // redraw sprang it open again. It is the style guide's header that never collapses instead.
  if (g.notJudged) {
    const box = el('div', { class: 'cc-group', 'data-group': g.id }, el('div', { class: 'cc-group-title', 'data-group': g.id }, ...head()))
    const list = el('ul', { class: 'cc-list', 'aria-label': g.name })
    for (const r of g.rows) list.append(...rowEl(r, g.id))
    box.append(list)
    if (g.more > 0) box.append(el('div', { class: 'more cc-muted', text: `${g.more} more not shown: search or narrow by source` }))
    return box
  }
  // The provider's special group (Filed: what it put away) has a dim header, so the groups that want a look lead.
  const d = el('details', { class: 'cc-group', open: g.open, 'data-group': g.id },
    el('summary', { class: 'cc-group-title', 'data-group': g.id }, ...head()))
  if (g.special) d.classList.add('special')
  // Setting `open` while building fires a `toggle` too: only a change from what was drawn is the person's.
  d.addEventListener('toggle', () => {
    if (d.open === g.open) return
    // Search shows every group open: a click there does nothing (and is not remembered for the list).
    if (!(model && model.kind === 'search')) {
      ui.open[g.id] = d.open
      post('groupOpen', { id: g.id, open: d.open })
    }
    render()
  })
  const ul = el('ul', { class: 'cc-list', 'aria-label': g.name })
  for (const r of g.rows) ul.append(...rowEl(r, g.id))
  d.append(ul)
  if (g.more > 0) d.append(el('div', { class: 'more cc-muted', text: `${g.more} more not shown: search or narrow by source` }))
  return d
}

function emptyEl(text) {
  if (text === 'loading') return el('div', { class: 'cc-empty' }, el('span', { class: 'cc-spinner' }), el('p', { text: 'Loading the sources…' }))
  const box = el('div', { class: 'cc-empty' }, el('p', { text }))
  if (model && model.kind === 'search') box.append(button('Clear search', () => leaveSearch(), 'Clear search (Esc)'))
  else if (ui.filter !== 'all') box.append(button('Back to Inbox', () => { ui.filter = 'all'; render() }, 'Show every source'))
  return box
}

// ---- render ----

function renderChips() {
  const focused = document.activeElement && document.activeElement.closest && document.activeElement.closest('.chips [data-filter]')
  const was = focused ? focused.getAttribute('data-filter') : null
  chips.textContent = ''
  for (const c of chipsModel(state, ui.filter)) {
    const b = el('button', {
      type: 'button',
      class: 'cc-chip',
      'aria-pressed': c.on ? 'true' : 'false',
      'data-filter': c.filter,
      title: c.problem ? `${c.label}: see the line below` : undefined,
      onclick: () => {
        ui.filter = chipFilter(ui.filter, c.filter)
        ui.menu = null
        render()
      },
    }, c.color ? el('i', { class: `dot ${c.color}` }) : null, c.label, el('span', { class: 'cc-count', text: String(c.count) }), c.problem ? el('span', { class: 'problem', text: '!' }) : null)
    chips.append(b)
  }
  if (was) {
    const n = chips.querySelector(`[data-filter="${CSS.escape(was)}"]`)
    if (n) n.focus({ preventScroll: true })
  }
}

function render() {
  const body = $('body')
  const lines = $('lines')
  const toast = $('toast')
  const notice = $('notice')
  const a = document.activeElement
  const hadFocus = Boolean(a && a.closest && a.closest('.inbox-row'))
  // A group opened or closed from the keyboard keeps focus on its summary through the redraw.
  const sum = a && a.closest && a.closest('summary[data-group]')
  const hadSummary = sum ? sum.getAttribute('data-group') : null
  // A field of the Wrong? form keeps the focus and the caret through the redraw.
  const inForm = a && a.closest && a.closest('.wrong-form') && a.getAttribute('name') ? { name: a.getAttribute('name'), start: a.selectionStart, end: a.selectionEnd } : null
  body.textContent = ''
  lines.textContent = ''
  toast.textContent = ''
  notice.textContent = ''
  if (ui.notice) notice.append(el('div', { class: 'cc-error-line', role: 'alert', text: ui.notice }))
  // The placement provider's status (the owner's state only: a guest's has none), in the page, never the header. Its
  // node stays; the text is written only when it changed, so a screen reader hears a change once.
  const pline = state && !state.fatal ? placementLine(state) : ''
  const pnode = $('placementLine')
  if (pnode.textContent !== pline) pnode.textContent = pline
  pnode.hidden = !pline
  if (!state) {
    body.append(emptyEl('loading'))
    return
  }
  if (state.fatal) {
    $('toolbar').hidden = true
    body.append(el('div', { class: 'cc-error-line', role: 'alert', text: String(state.fatal) }))
    return
  }
  $('toolbar').hidden = false
  // The host cut the list to fit the app's message limit (host.js fittedSnapshot): said for as long as it lasts.
  if (typeof state.limited === 'string' && state.limited) notice.append(el('div', { class: 'cc-muted', role: 'status', text: state.limited }))
  ui.filter = validFilter(state, ui.filter)
  model = viewModel(state, ui)
  // Keep the selection on a row that is still drawn.
  const keys = selectableKeys(model)
  if (!keys.includes(ui.sel)) ui.sel = keys[0] || null
  if (ui.menu && !keys.includes(ui.menu)) ui.menu = null

  if (ui.wrong && !keys.includes(ui.wrong.key)) ui.wrong = null
  // A new version of the item came while the form was open: what was entered judged the old one.
  if (wrongStale(model, ui.wrong)) {
    ui.wrong = null
    showNotice('The item changed while the Wrong? form was open: open it again to say what was wrong now.')
  }

  renderChips()
  for (const line of sourceLines(state, ui.filter)) lines.append(el('div', { class: 'cc-error-line', text: line }))

  if (model.kind === 'search') {
    body.append(el('div', { class: 'search-h cc-muted', text: searchHeader(model) }))
  }
  for (const g of model.groups) body.append(groupEl(g))
  if (model.read.length) {
    const ul = el('ul', { class: 'cc-list', 'aria-label': 'Read' })
    for (const r of model.read) ul.append(...rowEl(r, null))
    if (model.kind === 'search') body.append(el('div', { class: 'cc-group' }, el('div', { class: 'cc-group-title', text: 'Read' }), ul))
    else body.append(ul)
    if (model.more > 0) body.append(el('div', { class: 'more cc-muted', text: `${model.more} older not shown` }))
  }
  if (model.empty) body.append(emptyEl(model.empty))

  if (state.undo && Date.now() < state.undo.until) {
    toast.append(el('div', { class: 'toast', role: 'status' }, el('span', { class: 'text', text: String(state.undo.label || '') }), button('Undo', () => post('undo', { id: state.undo.until }), 'Undo (u)', 'cc-ghost')))
  }
  if (inForm) {
    const n = body.querySelector(`.wrong-form [name="${CSS.escape(inForm.name)}"]`)
    if (n) {
      n.focus({ preventScroll: true })
      if (typeof inForm.start === 'number' && typeof n.setSelectionRange === 'function') n.setSelectionRange(inForm.start, inForm.end)
    }
  } else if (hadFocus) focusSel()
  else if (hadSummary) {
    const n = body.querySelector(`summary[data-group="${CSS.escape(hadSummary)}"]`)
    if (n) n.focus({ preventScroll: true })
  }
}

// ---- actions ----

/** A drawn row as keyAction reads it: read or snoozed, and what the source offers (open, Mark read, Mark unread). */
function keyRow(r) {
  const has = (id) => Array.isArray(r.actions) && r.actions.some((a) => a && a.id === id)
  return { read: r.read === true, snoozed: r.snoozed === true, canOpen: r.canOpen === true, canRead: has('markRead'), canUnread: has('markUnread') }
}

function rowByKey(key) {
  if (!model) return null
  for (const g of model.groups) for (const r of g.rows) if (r.key === key) return keyRow(r)
  for (const r of model.read) if (r.key === key) return keyRow(r)
  return null
}

function leave(key, msg) {
  // Move the selection now, so the next `e` does not land on nothing while the host answers.
  const before = model ? selectableKeys(model) : []
  ui.sel = nextSelection(before, key, before.filter((k) => k !== key))
  ui.menu = null
  post(msg.type, msg)
  render()
}
// Mark read and unread are the source's actions: the row leaves its list once the source says so, so the selection
// moves now (a button click and `e` / `u` alike). The host shows Undo after a Mark read.
const sourceAct = (key, action) => leave(key, { type: 'act', key, action })
const snooze = (key, choice) => leave(key, { type: 'snooze', key, choice })

function focusSel() {
  const n = document.querySelector('.inbox-row[aria-selected="true"]')
  if (n) {
    n.focus({ preventScroll: true })
    n.scrollIntoView({ block: 'nearest' })
  }
}

document.addEventListener('keydown', (ev) => {
  if (!state || state.fatal || !model) return
  if (ev.target && ev.target.closest && ev.target.closest('input, select, textarea')) return
  // A key on a button (Enter, Space) is that button's.
  if ((ev.key === 'Enter' || ev.key === ' ') && ev.target && ev.target.closest && ev.target.closest('button, summary')) return
  const undoLive = Boolean(state.undo && Date.now() < state.undo.until)
  const act = keyAction({ ...ui, undo: undoLive }, ev.key, selectableKeys(model), rowByKey, { alt: ev.altKey, ctrl: ev.ctrlKey, meta: ev.metaKey })
  if (!act) return
  ev.preventDefault()
  if (act.type === 'select') {
    ui.sel = act.key
    render()
    focusSel()
  } else if (act.type === 'open') post('open', { key: act.key })
  else if (act.type === 'act') sourceAct(act.key, act.action)
  else if (act.type === 'menu') {
    ui.menu = act.key
    render()
  } else if (act.type === 'snooze') snooze(act.key, act.choice)
  else if (act.type === 'closeMenu') {
    ui.menu = null
    render()
    focusSel()
  } else if (act.type === 'undo') post('undo', state.undo ? { id: state.undo.until } : {}) // the toast's id: a replaced one is refused
  else if (act.type === 'search') {
    search.focus()
    search.select()
  } else if (act.type === 'leaveSearch') leaveSearch()
})

// A click anywhere else closes the snooze menu.
document.addEventListener('click', () => {
  if (ui.menu) {
    ui.menu = null
    render()
  }
})

ccPanel.onMessage((m) => {
  if (!m || typeof m !== 'object') return
  if (m.type === 'state') {
    state = m
    annotatorNames = annotatorLabels(m)
    placementName = m.placement && typeof m.placement.label === 'string' ? m.placement.label : ''
    // The query lives in the host and outlives this page: a reloaded page shows it in the field.
    if (!searchSynced) {
      searchSynced = true
      if (m.search && typeof m.search.query === 'string' && search.value === '') {
        search.value = m.search.query
        ui.searching = m.search.query !== ''
      }
    }
    gate.request()
  } else if (m.type === 'notice' && typeof m.text === 'string') showNotice(m.text)
})

// Another window may have snoozed something: ask for the shared state again when seen.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') post('visible')
})
window.addEventListener('focus', () => post('visible'))
// The ages; not while the snooze menu is open.
setInterval(() => {
  if (state && !ui.menu) gate.request()
}, 15000)
setInterval(() => {
  if (state && state.undo && Date.now() >= state.undo.until && $('toast').firstChild) gate.request()
}, 1000)

$('toolbar').append(search, chips)
render()
post('hello')
