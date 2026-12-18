import type { SQLiteDatabase } from "expo-sqlite";

// Older system SQLite builds may lack the trigram tokenizer. The ordinary search
// still handles short terms, JSON escapes and devices without FTS5.
export function createSearchIndex(db: SQLiteDatabase) {
  let setup: Promise<boolean> | undefined;
  const prepare = () =>
    (setup ??= db
      .execAsync(`
    CREATE VIRTUAL TABLE IF NOT EXISTS message_terms USING fts5(body,content='',contentless_delete=1,tokenize='trigram');
    CREATE TABLE IF NOT EXISTS message_sources(
      id INTEGER PRIMARY KEY, environment_id TEXT NOT NULL, kind TEXT NOT NULL, cache_key TEXT NOT NULL,
      UNIQUE(environment_id,kind,cache_key)
    );
    CREATE TRIGGER IF NOT EXISTS index_source AFTER INSERT ON message_sources BEGIN
      INSERT INTO message_terms(rowid,body) SELECT NEW.id,messages FROM client_cache
        WHERE environment_id=NEW.environment_id AND kind=NEW.kind AND cache_key=NEW.cache_key;
    END;
    CREATE TRIGGER IF NOT EXISTS drop_terms AFTER DELETE ON message_sources BEGIN
      DELETE FROM message_terms WHERE rowid=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS drop_source AFTER DELETE ON client_cache BEGIN
      DELETE FROM message_sources WHERE environment_id=OLD.environment_id AND kind=OLD.kind AND cache_key=OLD.cache_key;
    END;
    CREATE TRIGGER IF NOT EXISTS refresh_source AFTER UPDATE OF messages ON client_cache
      WHEN OLD.messages<>NEW.messages BEGIN
      DELETE FROM message_sources WHERE environment_id=OLD.environment_id AND kind=OLD.kind AND cache_key=OLD.cache_key;
    END;
  `)
      .then(
        () => true,
        () => false,
      ));
  const building = new Map<string, Promise<void>>();
  async function fill(id: string) {
    // Limit each transaction so the first search does not block incoming messages.
    let updated;
    do {
      const result = await db.runAsync(
        `INSERT OR IGNORE INTO message_sources(environment_id,kind,cache_key)
        SELECT c.environment_id,c.kind,c.cache_key FROM client_cache c
        WHERE c.environment_id=? AND c.kind IN ('thread','history') AND c.messages!='[]'
          AND NOT EXISTS(SELECT 1 FROM message_sources s WHERE s.environment_id=c.environment_id
            AND s.kind=c.kind AND s.cache_key=c.cache_key)
        LIMIT 24`,
        id,
      );
      updated = result.changes;
    } while (updated === 24);
  }
  return async (id: string, term: string) => {
    if (Array.from(term).length < 3 || /["\\\u0000-\u001f]/.test(term) || !(await prepare()))
      return null;
    let job = building.get(id);
    if (!job) {
      job = fill(id).finally(() => building.delete(id));
      building.set(id, job);
    }
    try {
      await job;
      return '"' + term + '"';
    } catch {
      return null;
    }
  };
}
