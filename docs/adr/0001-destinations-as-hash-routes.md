# ADR-0001: The wallet's destinations are hash routes in one document

- **Status:** accepted, 29 December 2026
- **Context:** Each destination needs an address, back and forward, and a deep link. The assistant's conversation, codes typed but never saved, and the filled form live in memory and must survive moving between destinations. The site is static files.
- **Options:** (a) one HTML file per destination: simple, but every move drops the conversation and codes, or forces us to save codes we promise not to save. (b) path routes: need a rewrite rule on every host. (c) hash routes in `app.html`.
- **Decision:** (c). The public pages stay separate documents.
- **Consequences:** Works on any static host. Nothing after `#` reaches a server, so a statement's address is not logged. Without JavaScript the app cannot run, and says so; the public pages can still be read.
