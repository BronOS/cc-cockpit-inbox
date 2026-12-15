# Inbox (bronos.inbox)

A [cc-cockpit](https://github.com/BronOS/cc-cockpit) plugin: one panel with everything that needs
you, from every plugin that offers an inbox feed (Google Chat, Gmail and Jira today), placed in groups
by your own rules, unread items only (read ones move to a Read view), with mark read and unread, snooze,
undo and search. Calendar's agenda sits above or below the list.

Inbox has no account and makes no network call. It reads the other plugins only through their
services; each source keeps its own sign-in.

**Needs cc-cockpit 0.10.0 or newer** (slots, overlay buttons, the html settings page and the
component stylesheet), and sources that provide `inbox-feed` 2: Gmail 0.5.0, Chat 0.3.0, Jira 0.7.0
and, for the agenda, Calendar 0.3.0. A source that still provides version 1 is not listed (the
Plugins page warns about it).

## What it shows

- **Groups** in your order (by default Now, Chat, Mail, Jira and Rest, which starts collapsed), each
  with its count. Inside a group the newest item is first. Only unread items are there: an item its
  source says is read (`read: true`) is in the Read view instead, whatever rule or placement provider
  would place it; one with no read state stays.
- **Rows**: the source's badge, the title, who and where, the first line of the preview, up to three
  labels, and why the row is where it is ("rule 4: sourceKind is chat", "rule 2: Jev 0.86", "no
  rule"). The time sits at the right end of the first line ("39m", "Yesterday", "Mon", "3 Nov"; the
  full date on hover). A chat row reads "space · sender" (a DM: the person, tagged DM), then the
  message on up to two lines; only the layout changed, so rules on `title` match what they did.
  Actions sit on the right on hover: the source's own (Mark read, Mark unread, ...), then Snooze.
- **Source lines** above the groups when a source is signed out or failed (its last list stays,
  marked stale), or when it refused or cut items.
- **Search** (`/`) over title, preview, sender, place and labels of every item, Rest and read ones
  included: unread hits grouped as the list is, read hits in a Read section.
- **Chips**: All (the unread items), one per source, and Read (every read item the sources still list,
  newest first, with the source's badge and its actions, Mark unread among them).
- **Agenda**: Calendar's page in a slot at the top or the bottom; with no Calendar there is nothing.

## Rules

An ordered list; for each item the first enabled rule that holds puts it in its group, otherwise it
goes to Rest. A rule is either **conditions** (all must hold) or **one Jev question with a
threshold** (conditions before it act as a filter, so Jev is asked only for what passes). Fields:
`source`, `sourceKind`, `title`, `preview`, `from.name`, `from.address`, `to`, `mentionsMe`, `read`,
`place.kind|name|status`, `labels`, `time`. Text compares case-insensitively; each field has its own operators:
`is`, `contains`, `startsWith`, `endsWith` and `in` (not all on every field), `isNot` on `source` and
`sourceKind`, `notContains` on `title` and `preview`, `has`, `hasNot` and `hasPrefix` on `labels`,
`newerThan` and `olderThan` (minutes) on `time`; there are no regular expressions.

Jev answers are cached per question and item version (a new message asks again). While one is
pending the row says "Jev…" and moves at most once when the answer comes; with Jev unavailable the
rule counts as not holding and is tried again later.

The rules are global by default, the same in every project. A project can have its own set instead
(groups, rules, agenda and the item overlay setting together), for example work projects with Jira and a rule for mail from
your lead, and personal ones without: see Settings below. Snooze and Jev's answers are shared
by every project either way. The default list: Chat mentions and direct messages go to Now; then each
source to its own group. Read items never reach the rules, so a `read is true` condition is refused
(and a stored rule with one, such as 0.6's default rule 1, is dropped); `read is false` and `read is null` stay.

## Read, snooze, undo

- **Mark read** (`e`, the row's button, `ccc inbox read`) is the source's own action: the item is read at
  the source too and moves to the Read view. **Mark unread** (`u` on a read row, its button, `ccc inbox
  unread`) brings it back to the list, placed where it was (a placement provider's verdict is kept, no
  new model call). A source with no Mark read offers neither.
- **Snooze** (`s`, then `1` to `4`): for 1 hour, until 14:00, until tomorrow 09:00, or until the item
  changes. When it ends the item comes back and you get one notification. Snooze hides from the list
  only: a snoozed item that gets read is in the Read view.
- **Undo** (the toast, `u` while it shows, `ccc inbox undo`) takes back the last Mark read (through the
  source's Mark unread) or snooze within 6 seconds.

Snoozes are kept app-wide on this machine and dropped 14 days after the item was last listed. Inbox 0.7.0
has no Done: entries an older Inbox stored are ignored, and an item marked Done there that is still
unread comes back to the list once.

## Settings

The gear in the panel's title bar opens the settings page: groups (add, rename, reorder, delete, with
collapsed and badge), rules (reorder, enable, duplicate, delete, edit inline), **Test** (how many
current items a rule would place, with examples; Jev rules use cached answers only), the sources
(read-only: state and counts), the agenda position, and **Close the item after Mark read** (on by
default: Mark read in an item's overlay closes it; Mark unread never does). Changes are saved whole with Save, so a
half-typed rule is never applied. A source is kept out with a rule (`source is X` to Rest) or in that
plugin's own settings.

The page under Settings > Plugins edits the global rules. Under This Project it starts with **Use the
global rules**: on (the default) it shows the global set read-only; turn it off and the project gets
a copy of the global set to edit as its own; turn it back on (it asks first) and the project's set is
discarded. `ccc inbox why` says which set placed an item ("by the global rules" or "by this
project's rules").

## Keys

`j` / `k` move, `Enter` opens (the source plugin's own view), `e` mark read, `s` snooze then `1` to `4`,
`u` undo while the toast shows, else mark unread (the Read view), `/` search, `Esc` leaves search or
closes the snooze menu.

## CLI

```
ccc inbox [list]                  the groups (unread items), numbered rows, each with the rule that placed it
ccc inbox list --read             the Read view, newest first (its numbers are the ones unread takes)
ccc inbox open <n|ref>            open an item in its own plugin
ccc inbox act <n|ref> <action>    run one of the item's own actions (markRead, ...)
ccc inbox read <n|ref>            mark it read at its source
ccc inbox unread <n|ref>          mark it unread at its source
ccc inbox undo                    take back the last read or snooze (6 seconds)
ccc inbox why <n|ref>             the full trace: the rule set, every rule, and why it did not hold
ccc inbox snooze <n|ref> <when>   1h, afternoon, tomorrow or changes
ccc inbox help
```

A ref is `<pluginId>:<id>` and stays valid when the numbers shift. Output is bounded: at most 50 rows,
one cut line each, with control characters removed.

The rules and groups can be read and edited from the CLI too, so a Claude tab can do what the settings
page does ("put mail from my lead in Now"):

```
ccc inbox rules                            the set: groups (n, name, id), numbered rules (on/off, what each checks → group), agenda, overlay close
ccc inbox rules export | import            the whole set as JSON on stdout | replace it with JSON from stdin
ccc inbox rules add <json|-> [--at <n>]    add one rule
ccc inbox rules set <n> <json|->           replace rule n (its id and on/off kept when the JSON has none)
ccc inbox rules rm|enable|disable <n>      remove, turn on, turn off rule n
ccc inbox rules move <n> <to>              move rule n
ccc inbox rules test <json|-|n> [--at <n>] dry run over this window's items (Jev: cached answers only); stores nothing
ccc inbox groups add <name> [--badge] [--collapsed] [--at <n>]
ccc inbox groups rename <id|n> <name> | rm <id|n> | move <id|n> <to>
```

- **Which set**: without a flag, the set in effect in this window (this project's own when it has
  one, else the global rules); `--global` the global set; `--project` this project's own set, refused
  when the project has none. The CLI never gives a project a set of its own: that is the settings
  page's "Use the global rules" switch.
- Every change builds the whole set and is checked and saved exactly like a Save on the settings page:
  on any problem nothing is stored and the error names the place, as a JSON path and by position
  (`Nothing stored: rules[1].when[0].op: rule 2, condition 1: labels takes has, hasNot, hasPrefix, not
  "is"`). It applies at once; other windows pick it up on their next read, as with a page save.
- A rule is JSON as stored: `{"group": "now", "when": [{"field": "from.address", "op": "is", "value":
  "lead@example.com"}]}`, or with `"jev": {"question": "...", "min": 0.8}`. A missing id is minted the
  way the editor does (`r1`, `g1`, ...); a given one is kept. `-` reads the JSON from stdin.
- `rules add` without `--at` puts the rule after the leading rules that go to Rest (filters such as
  `read is true`) and before the first that goes to another group, so it beats the per-source
  catch-alls; at the end when every rule goes to Rest. `groups add` puts the group just before Rest.

The plugin ships a Claude skill, `inbox-rules`, with the rule format, the field table and these
commands (`skills/inbox-rules/`), so a Claude tab asked to change the rules knows how.

```
Inbox: 2 items
Chat (1)
1. [CHAT] Lunch? (4m) bronos.chat:c1
     rule 4: sourceKind is chat
Mail (1)
2. [MAIL] Invoice (3h) bronos.mail:m/1:x
     rule 5: sourceKind is mail
```

## Adding a source

Any plugin that provides the `inbox-feed` service, version 2, is a source; Inbox needs no release
for it. The contract, in short (full text in [docs/design-v2.md](docs/design-v2.md)):

- A source is a data provider: every item in its stated scope, facts only, with no level, no
  dropping and no cap for Inbox's sake.
- Methods: `describe()` (label, badge, color, kind `chat`, `mail`, `issues` or `other`, scope),
  `snapshot()` (the whole set and its state) and `act(id, action)` (only the item's own listed actions).
- Events: `item` (a new or changed item, whole), `gone` (an id left the scope) and `sync` (the whole
  set and state replaced, after a reconnect).
- An item: `id`, `rev` (changes on something new, not on a read change), `title`, `preview`, `time`,
  `from`, `to` (`direct`, `group` or `cc`), `mentionsMe`, `read` (or null), `place`, `labels` and
  `actions`. Well-known action ids: `open`, `markRead`, `markUnread`, `done`.
- Everything is validated as untrusted input: strings are capped, unknown fields dropped, a bad item
  left out and counted on the source's line; at most 1000 items per source are kept.

The plugin ships a Claude skill, `inbox-source`, with this contract in full (`skills/inbox-source/`),
so a Claude tab asked to write a source learns it unprompted.

A source may also offer the optional `content(id)` (feature `'content'`): an item's full text and
pictures for other plugins, behind its own "Let other plugins read full items" setting (on by
default). Inbox never calls it.

## Annotations

Any plugin that provides `inbox-annotate`, version 1, can give rows a one-line summary and labels;
Inbox does not know what makes them. The line becomes the row's main text, up to two lines, led by a
small teal ✦ whose hover names the annotator; the source's own preview (a chat row's message) stays
under it as one dim line. A row with no line has no ✦ and looks as before. The annotator's
labels (`needs-reply`, say) join the source's for rules and search. A line counts only for the
message it was made for: after a new message the row shows its preview until the annotator catches
up. With no annotator, or with it paused or removed, the rows are as before. The annotators are
listed on the settings page; the contract is in [docs/design-v2.md](docs/design-v2.md) ("The
annotate contract").

## Placement (Secretary)

A plugin that provides `inbox-placement`, version 1 (Secretary), can place the rows itself. While the one this
project picked is running and has groups, the panel shows **Not judged yet** first (what it has not judged, placed
by your rules' order, with the source's preview), then its groups (rows by its score, then time; "· N today" in a
group's header), then Rest (a rule of yours to Rest still sends a row there). A placed row leads with its summary,
then a dim line with its reason, the deadline beside the time, its notes as chips, and its Undo and **Wrong?**
buttons: Wrong? opens a small form under the row (where it belongs, which of its actions were wrong, a note, and
whether to improve its instructions from this). Its status ("on · 2 would-do") is a line at the top of the panel.

Read items are out of its groups too (the Read view), at once, whatever it judged; Mark unread puts the row back in
its group from the verdict it holds. Snooze and undo stay Inbox's, and Inbox tells the provider about them. Guests see none of it: a read or
write guest's panel is placed by your rules over the sources' own items, as without the plugin, and only your own
views can send Undo or Wrong?. A guest's Read view is built from Inbox's own data the same way. A guest never gets an annotator's summary or labels either, with a provider picked or
not, since they describe your private items. With no provider picked, on an older app (no `ctx.views` or
`services.provider`), or with a provider that has no groups, your own view is exactly as without the plugin. The settings page lists the provider and how it is doing; `ccc inbox`
shows a placed row's summary and who placed it. The contract is in [docs/design-v2.md](docs/design-v2.md) ("The
placement contract").

## Services it provides

Inbox provides the `inbox` service (v1) to the other plugins of the project, for a plugin that tells the
person about new items (Speak reads them aloud). Nothing to set up; on an app without `provide` Inbox works
as before.

- `groups()`: the groups in force in this window, `[{ id, name }]` in order, Rest last. While a placement
  provider is active: Not judged yet (`_unjudged`) first, then its groups, then Rest.
- The event `new`, once per item and rev, when a row becomes visible that is news:
  `{ key, source, sourceLabel, kind, group, groupName, title, from, line, time, mentionsMe }`. `key` is
  `<source>:<id>:<rev>` (the same in every window); `group` is a group id; `from` the sender's name (or
  address), else null; `line` the annotator's summary of that rev, else null.
- News means: not read, not snoozed, at most 15 minutes old by its time, and not seen before at
  that rev. Nothing is said for what a source holds when Inbox starts or when the source joins (its
  first snapshot that answers: after a failed or timed-out first read, the next good one is still the
  seed), nor for a re-sync, a refresh or an undo that brings back what Inbox had. A reply
  (a new rev) is news again.
- With an annotator installed, the event waits up to 20 s for the summary line; a row whose group still
  waits for a Jev answer waits the same 20 s. While a placement provider is active it waits instead for
  the row to be judged (the same 20 s), its `line` is the provider's summary, and a row still not judged
  then goes out in `_unjudged`. The row is checked again just before the event (gone,
  read, snoozed: nothing is said).
- Every project window runs its own Inbox and emits its own events, each placed by that window's rules: a
  listener dedups by `key`.

## Development

The plugin is plain JavaScript with no build and no dependencies. `npm test` runs the node:test
suites in `test/`. To try it from a checkout: `ccc plugin link <path>` in a cc-cockpit tab.

## License

MIT
