---
worth: later
where: dist/host.js (per-view posts)
added: 2026-12-11
---
# Apps without ctx.views still broadcast annotations

S5 (run 008) posts per view and gives guests no annotator text, but only when ctx.views exists; on an older app the state is broadcast, guests included. Refuse annotators' lines entirely when ctx.views is missing, or require the app version that has it.
