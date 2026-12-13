import type { DatabaseSync } from 'node:sqlite'

export type TurnWake = {
  sessionId: string
  sourceId: number
  generation: number
  projectId: string
  ticketId: string
  reason: 'deadline' | 'model_failed'
  depth: number
  dueAt: number
  expiresAt: number
  state: 'pending' | 'claimed' | 'completed' | 'cancelled' | 'paused' | 'expired'
}

type ScheduleWake = Pick<TurnWake, 'sessionId' | 'sourceId' | 'reason' | 'depth' | 'dueAt'> & {
  previousGeneration?: number
  uncertainWrite: boolean
}

// Each statement that transfers ownership is one SQLite transaction. In particular,
// no read-then-delete queue and no retry lease that can re-run an external effect.
export class DirectorTurnWakes {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS director_turn_wakes (
        sessionId TEXT PRIMARY KEY, sourceId INTEGER NOT NULL, generation INTEGER NOT NULL,
        projectId TEXT NOT NULL, ticketId TEXT NOT NULL, reason TEXT NOT NULL,
        depth INTEGER NOT NULL, dueAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, state TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS director_wakes_due ON director_turn_wakes(state, dueAt);
      CREATE TRIGGER IF NOT EXISTS director_wake_delete AFTER DELETE ON director_sessions
      BEGIN DELETE FROM director_turn_wakes WHERE sessionId=OLD.id; END;
      CREATE TRIGGER IF NOT EXISTS director_wake_source_deleted AFTER DELETE ON director_messages
      BEGIN UPDATE director_turn_wakes SET state='cancelled', generation=generation+1
        WHERE sessionId=OLD.session_id AND sourceId=OLD.id AND state IN ('pending','claimed'); END;
    `)
  }

  get(sessionId: string): TurnWake | undefined {
    return this.db.prepare('SELECT * FROM director_turn_wakes WHERE sessionId=?').get(sessionId) as TurnWake | undefined
  }

  schedule(input: ScheduleWake): TurnWake | undefined {
    // Capture scope from the source's actual session. A successor may replace only
    // its own claim. No stored prompt copy, raw arguments, upstream error or secret.
    const parent = input.previousGeneration ?? null
    return this.db.prepare(`
      INSERT INTO director_turn_wakes
        (sessionId, sourceId, generation, projectId, ticketId, reason, depth, dueAt, expiresAt, state)
      SELECT s.id,m.id,1,COALESCE(json_extract(s.preferences_json,'$.projectId'),''),s.focus_ticket_id,?,?,?,?,?
      FROM director_sessions s JOIN director_messages m ON s.id=m.session_id
      WHERE s.id=? AND m.id=? AND m.role='user'
        AND (? IS NULL OR EXISTS (
          SELECT 1 FROM director_turn_wakes w WHERE w.sessionId=s.id AND w.sourceId=m.id
            AND w.generation=? AND w.state='claimed' AND w.ticketId=s.focus_ticket_id
            AND w.projectId=COALESCE(json_extract(s.preferences_json,'$.projectId'),'')
        ))
      ON CONFLICT(sessionId) DO UPDATE SET
        generation=generation+1, sourceId=excluded.sourceId, projectId=excluded.projectId,
        ticketId=excluded.ticketId, reason=excluded.reason, depth=excluded.depth, dueAt=excluded.dueAt,
        expiresAt=excluded.expiresAt, state=excluded.state
      WHERE (? IS NULL AND state NOT IN ('pending','claimed')) OR (generation=? AND state='claimed')
      RETURNING *
    `).get(input.reason, input.depth, input.dueAt, input.dueAt + 15 * 60_000, input.uncertainWrite ? 'paused' : 'pending',
      input.sessionId, input.sourceId, parent, parent, parent, parent) as TurnWake | undefined
  }

  pending(now: number): TurnWake[] {
    // If a process vanished after claim, its effects may already have succeeded.
    // Never requeue that ambiguous execution on startup.
    this.db.prepare(`UPDATE director_turn_wakes SET state=CASE WHEN state='claimed' THEN 'paused' ELSE 'expired' END
      WHERE state IN ('pending','claimed') AND expiresAt<=?`).run(now)
    return this.db.prepare("SELECT * FROM director_turn_wakes WHERE state='pending' ORDER BY dueAt").all() as TurnWake[]
  }

  claim(wake: TurnWake, now: number): boolean {
    const row = this.db.prepare(`
      UPDATE director_turn_wakes SET state=CASE
        WHEN expiresAt<=? THEN 'expired'
        WHEN EXISTS (
          SELECT 1 FROM director_sessions s JOIN director_messages m ON m.session_id=s.id
          WHERE s.id=director_turn_wakes.sessionId AND m.id=director_turn_wakes.sourceId AND m.role='user'
            AND s.focus_ticket_id=director_turn_wakes.ticketId
            AND COALESCE(json_extract(s.preferences_json,'$.projectId'),'')=director_turn_wakes.projectId
        ) THEN 'claimed' ELSE 'paused' END
      WHERE sessionId=? AND generation=? AND sourceId=? AND state='pending' AND dueAt<=?
      RETURNING state
    `).get(now, wake.sessionId, wake.generation, wake.sourceId, now)
    return row?.state === 'claimed'
  }

  sourceText(wake: TurnWake): string | undefined {
    const row = this.db.prepare(`SELECT m.content FROM director_turn_wakes w
      JOIN director_messages m ON m.id=w.sourceId AND m.session_id=w.sessionId AND m.role='user'
      WHERE w.sessionId=? AND w.generation=? AND w.state='claimed'`).get(wake.sessionId, wake.generation)
    return typeof row?.content === 'string' ? row.content : undefined
  }

  finish(wake: TurnWake, state: 'completed' | 'paused'): boolean {
    return this.db.prepare(`UPDATE director_turn_wakes SET state=?
      WHERE sessionId=? AND generation=? AND state='claimed'`).run(state, wake.sessionId, wake.generation).changes === 1
  }

  cancel(sessionId: string): boolean {
    return this.db.prepare(`UPDATE director_turn_wakes SET state='cancelled', generation=generation+1
      WHERE sessionId=? AND state IN ('pending','claimed','paused')`).run(sessionId).changes === 1
  }
}
