import type Database from "better-sqlite3";

export function migrateConversations(db: Database.Database): void {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_topics (
        id TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id),
        bill_id TEXT, label TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(contact_id,bill_id)
      );
      CREATE TABLE IF NOT EXISTS conversation_focus (
        contact_id TEXT PRIMARY KEY REFERENCES contacts(id),
        topic_id TEXT REFERENCES conversation_topics(id), updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversation_questions (
        id TEXT PRIMARY KEY, contact_id TEXT NOT NULL REFERENCES contacts(id),
        topic_id TEXT NOT NULL REFERENCES conversation_topics(id),
        inbox_id INTEGER UNIQUE REFERENCES split_inbox(id),
        legacy_event_id INTEGER UNIQUE REFERENCES payment_chat_events(id),
        question TEXT NOT NULL, kind TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'waiting_owner',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS owner_conversation_messages (
        chat_id TEXT NOT NULL, thread_id INTEGER NOT NULL DEFAULT 0, message_id INTEGER NOT NULL,
        question_id TEXT NOT NULL REFERENCES conversation_questions(id),
        PRIMARY KEY(chat_id,thread_id,message_id)
      );
      CREATE TABLE IF NOT EXISTS conversation_traces (
        id INTEGER PRIMARY KEY, turn_key TEXT NOT NULL, stage TEXT NOT NULL,
        payload TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS conversation_trace_turn ON conversation_traces(turn_key,id);
      CREATE INDEX IF NOT EXISTS conversation_trace_expiry ON conversation_traces(expires_at);
      CREATE INDEX IF NOT EXISTS conversation_question_contact ON conversation_questions(contact_id,state);
    `);
    for (const [table, name, type] of [
      ["split_inbox", "topic_id", "TEXT REFERENCES conversation_topics(id)"],
      ["split_outbox", "sent_at", "TEXT"],
      ["split_outbox", "context_signature", "TEXT"],
      ["split_outbox", "topic_id", "TEXT REFERENCES conversation_topics(id)"],
      [
        "split_outbox",
        "question_id",
        "TEXT REFERENCES conversation_questions(id)",
      ],
      ["split_outbox", "answers_question", "INTEGER NOT NULL DEFAULT 0"],
    ]) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as {
        name: string;
      }[];
      if (!columns.some((c) => c.name === name))
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
    db.exec(
      "CREATE INDEX IF NOT EXISTS split_outbox_question ON split_outbox(question_id)",
    );
    // Preserve unresolved legacy questions without guessing their intended bill or sending anything.
    db.exec(`INSERT OR IGNORE INTO conversation_topics(id,contact_id,label,created_at,updated_at)
      SELECT 'legacy-question:' || id,contact_id,'Question about a shared expense',created_at,created_at
      FROM payment_chat_events WHERE review_status='pending_owner' AND NOT EXISTS (SELECT 1 FROM conversation_questions q WHERE q.legacy_event_id=payment_chat_events.id);
      INSERT OR IGNORE INTO conversation_questions(id,contact_id,topic_id,legacy_event_id,question,kind,created_at,updated_at)
      SELECT 'legacy-question:' || id,contact_id,'legacy-question:' || id,id,text,COALESCE(intent,'question'),created_at,created_at
      FROM payment_chat_events WHERE review_status='pending_owner' AND NOT EXISTS (SELECT 1 FROM conversation_questions q WHERE q.legacy_event_id=payment_chat_events.id);`);
  })();
}
