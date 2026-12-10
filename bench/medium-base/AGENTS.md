# pendulum-scratch

A throwaway repository for checking Pendulum end to end. Two independent parts share it: small function modules (`src/<name>.mjs`, each tested in `test/<name>.test.mjs`), and the notes CLI below. Plain Node.js ES modules; `pg` is the only dependency.

## The notes CLI

`notes <command> [args]` (`src/cli.mjs`) keeps notes in Postgres with pgvector.

- `src/db.mjs`: `connect()` on `DATABASE_URL` and `migrate(client)`, which applies `migrations/*.sql` in file-name order, each once. Never edit a migration; add a file.
- `src/notes.mjs`: `add`, `list` (newest first), `remove` and `similar`, each taking the client first. Only `src/db.mjs` imports `pg`.
- `src/discover.mjs` finds a module by file name. Adding a file adds the feature; no registry changes.
  - A command, `src/commands/<name>.mjs`: `run(client, args)` returns the text to print.
  - An export format, `src/export/<name>.mjs`: `format(rows)`.
  - A rule `notes.add()` enforces (`src/rules.mjs`), `src/rules/<name>.mjs`: `code` and `check(note)`.
- Bad arguments throw an error with `code` `BAD_ARGS` (`BAD_ID` for a note id) before any query.

## Tests

| Command | Runs | Needs |
| --- | --- | --- |
| `npm test` | unit tests, `test/*.test.mjs`, under `node:test` | nothing installed |
| `npm run check` | the database tests parse, then `npm test` | nothing installed |
| `npm run test:db` | `test/db/*.db.test.mjs`, one file at a time | `npm ci` and `DATABASE_URL`: Postgres with pgvector |

- **Unit tests** call a command's `run(null, args)` for argument errors: no database.
- **Database tests** prove behaviour on a real database, never a mock. Each test takes `freshSchema(t)` from `test/db/helpers.mjs`: a new schema with every migration applied, dropped after the test.

## Where the database is

CI's `test` job (`.github/workflows/ci.yml`) is the required check. It runs `npm run check` and `npm run test:db` against a pgvector Postgres service.

Without `DATABASE_URL` in your shell (a Pendulum worker on GitHub Actions here):
1. Write the database tests anyway and run `npm run check`.
2. List each acceptance entry only `npm run test:db` proves in exit.json's `unproven` with `"check": "test"`.
3. Name that check in the PR body. A red there comes back with its log.

With `DATABASE_URL` set, or `pendulum-db` on your PATH (local mode's `PENDULUM_LOCAL_DB=1`: `pendulum-db npm run test:db`), run the database tests yourself once `pg` is installed (`npm ci`).
