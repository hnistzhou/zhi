import type { Database } from "bun:sqlite";

export const INDEX_SCHEMA_VERSION = 3;

export function initializeSchema(db: Database): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS documents (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      uri TEXT NOT NULL,
      scope TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      ttl_days INTEGER,
      task_state TEXT,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      body TEXT NOT NULL,
      sources_json TEXT NOT NULL,
      entities_json TEXT NOT NULL,
      supersedes_json TEXT NOT NULL,
      superseded_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      etag TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_documents_scope ON documents(scope);
    CREATE INDEX IF NOT EXISTS idx_documents_kind ON documents(kind);
    CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status);
    CREATE INDEX IF NOT EXISTS idx_documents_status_kind ON documents(status, kind);
    CREATE INDEX IF NOT EXISTS idx_documents_uri ON documents(uri);

    CREATE TABLE IF NOT EXISTS chunks (
      chunk_id TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      chunk_index INTEGER NOT NULL,
      heading TEXT NOT NULL,
      content TEXT NOT NULL,
      segmented_content TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_chunks_doc_id ON chunks(doc_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
      chunk_id UNINDEXED,
      doc_id UNINDEXED,
      title,
      heading,
      segmented_content,
      entities_text,
      tokenize = 'unicode61'
    );

    CREATE TABLE IF NOT EXISTS chunk_embeddings (
      chunk_id TEXT PRIMARY KEY REFERENCES chunks(chunk_id) ON DELETE CASCADE,
      doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      model TEXT NOT NULL,
      dims INTEGER NOT NULL,
      vector BLOB NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_embeddings_doc_id ON chunk_embeddings(doc_id);

    CREATE TABLE IF NOT EXISTS relations (
      src_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      dst_key TEXT NOT NULL,
      rel_type TEXT NOT NULL,
      weight REAL NOT NULL DEFAULT 1.0,
      PRIMARY KEY (src_id, dst_key, rel_type)
    );

    CREATE INDEX IF NOT EXISTS idx_relations_dst ON relations(dst_key);
    CREATE INDEX IF NOT EXISTS idx_relations_type ON relations(rel_type);

    CREATE TABLE IF NOT EXISTS doc_telemetry (
      doc_id TEXT PRIMARY KEY,
      recall_count INTEGER NOT NULL DEFAULT 0,
      last_recalled_at TEXT
    );
  `);

  // Non-destructive migration for existing v2 SQLite indexes missing task_state
  const cols = db
    .query("PRAGMA table_info(documents)")
    .all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "task_state")) {
    db.exec("ALTER TABLE documents ADD COLUMN task_state TEXT");
  }

  db.query(
    "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)",
  ).run(String(INDEX_SCHEMA_VERSION));
}

export function resetAllTables(db: Database): void {
  db.exec(`
    DELETE FROM chunk_embeddings;
    DELETE FROM chunks_fts;
    DELETE FROM chunks;
    DELETE FROM relations;
    DELETE FROM documents;
  `);
}
