'use strict'
// Search over everything Inbox knows (design-v2 "The panel": `/`): a case-insensitive substring over
// title, preview, from, place, labels and an annotator's line (the host's merged item carries a line only
// while it is current) of every live item, whatever group it is in (Rest included) and read ones too
// (the host lists those in the results' Read section). Plain substring, no regex (the query is typed by
// the person but runs over up to 1000 items per source). Pure.

const MAX_QUERY = 200
const norm = (s) => String(s).normalize('NFKC').toLowerCase()

/** The searchable strings of a live feed item. */
function fieldsOf(item) {
  const out = [item.title, item.preview]
  if (item.from) out.push(item.from.name, item.from.address)
  if (item.place) out.push(item.place.kind, item.place.name, item.place.status)
  if (Array.isArray(item.labels)) out.push(...item.labels)
  if (item.line) out.push(item.line)
  return out.filter((v) => typeof v === 'string' && v !== '')
}

/**
 * `items`: every live item (read, snoozed or not). `extra(item)`, when given: more strings of that item to look in
 * (the owner's state while a placement provider is active: its summary and `why`; never a guest's, so a guest's
 * search cannot find a row by the provider's text). Returns `{ pluginId, id, title, item }` for each match, in the
 * order given. An empty query matches nothing.
 */
function search(query, items, extra = null) {
  const q = norm(String(query || '').trim().slice(0, MAX_QUERY))
  if (!q) return []
  const out = []
  for (const item of items) {
    const fields = extra ? [...fieldsOf(item), ...extra(item).filter((v) => typeof v === 'string' && v !== '')] : fieldsOf(item)
    if (fields.some((f) => norm(f).includes(q))) out.push({ pluginId: item.source, id: item.id, title: item.title || '', item })
  }
  return out
}

module.exports = { search, fieldsOf, MAX_QUERY }
