# A Pendulum bench repository

A throwaway repository one bench scenario runs on: its Objectives add small function modules. Plain Node.js ES modules; nothing to install.

## Modules

- `src/math.mjs` holds the digit functions; each Objective adds `src/<name>.mjs` in that shape and changes `src/math.mjs` only when its issue says so.
- A non-integer argument to a digit function throws a `RangeError`.

## Tests

- `npm test` runs `test/*.test.mjs` under `node:test`. It is the whole validation, and CI's `test` job, the required check, runs it.
- Each module has its own test file, `test/<name>.test.mjs`, with exact values.
