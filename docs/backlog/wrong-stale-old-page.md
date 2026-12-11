---
worth: later
where: panels/main.js Wrong?
added: 2026-12-11
---
# A page opened before 0.6.0 cannot send Wrong? on a stale row

An Inbox page loaded before the update sends no `rev` with Wrong?, so the host refuses it on a stale row until the page is reloaded. Tell the page to reload when a refusal names a missing rev.
