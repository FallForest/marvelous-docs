import type { PoolClient } from 'pg'
import { pool } from './db.js'

/**
 * The one place a hand-written `BEGIN` / `COMMIT` / `ROLLBACK` belongs.
 *
 * Eleven call sites used to spell the same
 * `try { BEGIN ... } catch { ROLLBACK; throw } finally { release }` block out by
 * hand, and the copies drifted. Two failures only show up in those copies:
 * a missing `release` leaks the connection until the pool hands out nothing, and
 * a `ROLLBACK` that throws - the connection died, the statement that failed left
 * the socket unusable - replaces the error that actually caused the rollback with
 * a connection error that names nothing. Rolling back here is therefore best
 * effort and can never mask the original failure.
 *
 * `work` must not do anything that assumes the writes are durable (broadcast a
 * room mutation, append an activity row, schedule a job). Those belong after this
 * promise resolves, which is the only point where `COMMIT` has returned.
 */
export async function withTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    /*
     * Swallowed on purpose. PostgreSQL has already discarded the transaction by
     * the time a failed connection refuses this, and rethrowing would lose the
     * reason `work` failed - the only error a caller can act on.
     */
    try { await client.query('ROLLBACK') } catch { /* keep the original error */ }
    throw error
  } finally {
    /*
     * In `finally` rather than after `COMMIT`: `BEGIN` itself can fail, and the
     * pool never reclaims a client it handed out.
     */
    client.release()
  }
}
