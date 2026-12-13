import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

interface GithubReview {
  ruleId: string
  repo: string
  kind: 'issues' | 'pull_request'
  number: number
}

/** A bounded local journal, not the event bus: never notify a wildcard webhook or invoke an agent. */
export class GithubReviewInbox {
  constructor(private readonly db: DatabaseSync, private readonly now: () => Date) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS github_review_inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rule_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        kind TEXT NOT NULL,
        number INTEGER NOT NULL,
        delivery_hash TEXT NOT NULL,
        received_at TEXT NOT NULL,
        duplicates INTEGER NOT NULL DEFAULT 0,
        UNIQUE(rule_id, delivery_hash),
        UNIQUE(rule_id, repo, kind, number)
      )
    `)
  }

  receive(item: GithubReview, delivery: string): 'accepted' | 'duplicate' {
    // Delivery IDs are headers, not part of GitHub's signed bytes. Only one opened event
    // exists for each repo/type/number, even if its unsigned delivery header changes.
    const digest = createHash('sha256').update(delivery.toLowerCase()).digest('hex')
    const args = [item.ruleId, item.repo, item.kind, item.number, digest] as const
    const result = this.db.prepare(`
      INSERT INTO github_review_inbox (rule_id, repo, kind, number, delivery_hash, received_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
    `).run(...args, this.now().toISOString())
    if (result.changes === 0) {
      this.db.prepare(`
        UPDATE github_review_inbox SET duplicates = duplicates + 1
        WHERE id = (SELECT id FROM github_review_inbox
          WHERE rule_id = ? AND ((repo = ? AND kind = ? AND number = ?) OR delivery_hash = ?)
          ORDER BY id DESC LIMIT 1)
      `).run(...args)
      return 'duplicate'
    }
    this.db.prepare(`
      DELETE FROM github_review_inbox WHERE id <=
        (SELECT id FROM github_review_inbox ORDER BY id DESC LIMIT 1 OFFSET 500)
    `).run()
    return 'accepted'
  }

  list() {
    return this.db.prepare(`
      SELECT id, rule_id AS ruleId, repo, kind, number, received_at AS receivedAt, duplicates
      FROM github_review_inbox ORDER BY id DESC LIMIT 50
    `).all()
  }
}
