-- The notes table. src/db.mjs migrate() creates pgvector's extension before any migration runs.
CREATE TABLE notes (
  id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title TEXT NOT NULL,
  tags TEXT[] NOT NULL DEFAULT '{}',
  embedding vector(3)
);
