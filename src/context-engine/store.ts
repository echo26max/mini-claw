import { Database } from "bun:sqlite";
import type { Message, SessionInfo } from "./types";

export class TranscriptStore {
  private db: Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL
      )`
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
        content TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 0,
        is_summary INTEGER NOT NULL DEFAULT 0,
        metadata TEXT DEFAULT '{}',
        FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
      )`
    );
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, timestamp ASC)"
    );
  }

  ensureSession(sessionId: string): void {
    const now = Date.now();
    this.db.prepare(
      `INSERT INTO sessions (session_id, created_at, last_active_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(session_id) DO UPDATE SET last_active_at = ?3`
    ).run(sessionId, now, now);
  }

  getSession(sessionId: string): SessionInfo | null {
    const row = this.db.prepare(
      `SELECT s.session_id, s.created_at, s.last_active_at,
              COUNT(m.id) as message_count,
              COALESCE(SUM(m.tokens), 0) as estimated_tokens
       FROM sessions s
       LEFT JOIN messages m ON m.session_id = s.session_id
       WHERE s.session_id = ?
       GROUP BY s.session_id`
    ).get(sessionId) as any;
    if (!row) return null;
    return {
      sessionId: row.session_id,
      createdAt: row.created_at,
      lastActiveAt: row.last_active_at,
      messageCount: row.message_count,
      estimatedTokens: row.estimated_tokens,
    };
  }

  listSessions(): SessionInfo[] {
    const rows = this.db.prepare(
      `SELECT s.session_id, s.created_at, s.last_active_at,
              COUNT(m.id) as message_count,
              COALESCE(SUM(m.tokens), 0) as estimated_tokens
       FROM sessions s
       LEFT JOIN messages m ON m.session_id = s.session_id
       GROUP BY s.session_id
       ORDER BY s.last_active_at DESC`
    ).all() as any[];
    return rows.map((r) => ({
      sessionId: r.session_id,
      createdAt: r.created_at,
      lastActiveAt: r.last_active_at,
      messageCount: r.message_count,
      estimatedTokens: r.estimated_tokens,
    }));
  }

  deleteSession(sessionId: string): void {
    this.db.prepare("DELETE FROM sessions WHERE session_id = ?").run(sessionId);
  }

  insertMessage(msg: Message): boolean {
    const existing = this.db.prepare("SELECT id FROM messages WHERE id = ?").get(msg.id);
    if (existing) return false;
    this.db.prepare(
      `INSERT INTO messages (id, session_id, role, content, timestamp, tokens, is_summary, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      msg.id, msg.sessionId, msg.role, msg.content,
      msg.timestamp, msg.tokens, msg.isSummary ? 1 : 0,
      JSON.stringify(msg.metadata ?? {})
    );
    this.db.prepare("UPDATE sessions SET last_active_at = ? WHERE session_id = ?")
      .run(Date.now(), msg.sessionId);
    return true;
  }

  getMessages(sessionId: string, limit?: number): Message[] {
    const sql = limit
      ? "SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp ASC LIMIT ?"
      : "SELECT * FROM messages WHERE session_id = ? ORDER BY timestamp ASC";
    const rows = (limit
      ? this.db.prepare(sql).all(sessionId, limit)
      : this.db.prepare(sql).all(sessionId)) as any[];
    return rows.map(this.rowToMessage);
  }

  getMessageCount(sessionId: string): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) as cnt FROM messages WHERE session_id = ?"
    ).get(sessionId) as any;
    return row.cnt;
  }

  getTotalTokens(sessionId: string): number {
    const row = this.db.prepare(
      "SELECT COALESCE(SUM(tokens), 0) as total FROM messages WHERE session_id = ?"
    ).get(sessionId) as any;
    return row.total;
  }

  deleteMessagesBefore(sessionId: string, beforeTimestamp: number): number {
    const result = this.db.prepare(
      "DELETE FROM messages WHERE session_id = ? AND timestamp < ? AND is_summary = 0"
    ).run(sessionId, beforeTimestamp);
    return result.changes;
  }

  compactMessages(sessionId: string, deleteBeforeTimestamp: number, summaryMessage: Message): void {
    this.db.transaction(() => {
      this.db.prepare(
        "DELETE FROM messages WHERE session_id = ? AND timestamp < ? AND is_summary = 0"
      ).run(sessionId, deleteBeforeTimestamp);
      this.insertMessage(summaryMessage);
    })();
  }

  private rowToMessage(row: any): Message {
    return {
      id: row.id,
      sessionId: row.session_id,
      role: row.role,
      content: row.content,
      timestamp: row.timestamp,
      tokens: row.tokens,
      isSummary: row.is_summary === 1,
      metadata: JSON.parse(row.metadata || "{}"),
    };
  }

  close(): void {
    this.db.close();
  }
}
