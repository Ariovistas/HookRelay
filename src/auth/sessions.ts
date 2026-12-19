// Operator users and dashboard sessions (capability C001).
//
// - Session cookie holds a random value; only its SHA-256 is stored, so a database read does
//   not yield a usable session.
// - A new session ID is issued on every login (no fixation), with a separate CSRF token that the
//   dashboard sends back in X-CSRF-Token on every state-changing request.
// - Absolute and idle expiry; sensitive actions require a password check in the last few minutes.
// - Failed logins are counted per email in the database; too many in the window are refused.

import { randomBytes } from 'node:crypto';
import type { Db } from '../db.ts';
import type { Clock } from '../domain/clock.ts';
import { newId } from '../domain/ids.ts';
import type { SessionConfig } from '../config.ts';
import { hashToken } from '../secrets.ts';
import { hashPassword, passwordProblem, verifyPassword } from './passwords.ts';
import { AppError } from '../errors.ts';

export const ROLES = ['admin', 'operator', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_SCOPES: Record<Role, readonly string[]> = {
  admin: ['events:write', 'events:read', 'endpoints:admin', 'deliveries:replay', 'tenant:admin'],
  operator: ['events:write', 'events:read', 'endpoints:admin', 'deliveries:replay'],
  viewer: ['events:read'],
};

export interface SessionInfo {
  tenantId: string;
  userId: string;
  email: string;
  role: Role;
  csrfToken: string;
  authenticatedAt: Date;
  expiresAt: Date;
}

export class Sessions {
  constructor(
    private db: Db,
    private clock: Clock,
    private cfg: SessionConfig,
  ) {}

  async createUser(tenantId: string, email: string, password: string, role: Role) {
    const problem = passwordProblem(password);
    if (problem) throw new AppError(400, 'weak_password', problem, { password: problem });
    if (!/^[^@\s]+@[^@\s]+$/.test(email) || email.length > 254) throw new AppError(400, 'invalid_request', 'email is not valid', { email: 'invalid' });
    const userId = newId('usr');
    try {
      await this.db.query(
        `INSERT INTO users (tenant_id, user_id, email, password_hash, role, created_at) VALUES ($1, $2, $3, $4, $5, $6)`,
        [tenantId, userId, email.toLowerCase(), await hashPassword(password), role, this.clock.now()],
      );
    } catch (e) {
      if (/users_email_uniq|duplicate key/.test((e as Error).message)) throw new AppError(409, 'duplicate_user', 'a user with this email exists');
      throw e;
    }
    return { id: userId, email: email.toLowerCase(), role };
  }

  async listUsers(tenantId: string) {
    const rows = await this.db.query<{ user_id: string; email: string; role: Role; created_at: Date; disabled_at: Date | null }>(
      'SELECT user_id, email, role, created_at, disabled_at FROM users WHERE tenant_id = $1 ORDER BY created_at',
      [tenantId],
    );
    return rows.map((r) => ({
      id: r.user_id,
      email: r.email,
      role: r.role,
      created_at: new Date(r.created_at).toISOString(),
      disabled: r.disabled_at !== null,
    }));
  }

  async disableUser(tenantId: string, userId: string) {
    const now = this.clock.now();
    const r = await this.db.query('UPDATE users SET disabled_at = $3 WHERE tenant_id = $1 AND user_id = $2 AND disabled_at IS NULL RETURNING user_id', [tenantId, userId, now]);
    if (r.length === 0) throw new AppError(404, 'not_found', 'user not found');
    await this.db.query('UPDATE sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL', [userId, now]);
  }

  private async recentFailures(email: string): Promise<number> {
    const since = new Date(this.clock.now().getTime() - this.cfg.loginWindowMs);
    const r = await this.db.query<{ n: number }>('SELECT count(*)::int AS n FROM login_failures WHERE lower(email) = lower($1) AND failed_at > $2', [email, since]);
    return r[0]?.n ?? 0;
  }

  /** Password login. Returns the raw cookie value once; the database keeps only its hash. */
  async login(email: string, password: string): Promise<{ cookie: string; session: SessionInfo }> {
    if ((await this.recentFailures(email)) >= this.cfg.maxLoginFailures) {
      throw new AppError(429, 'too_many_attempts', 'too many failed sign-ins; wait a few minutes and try again');
    }
    const rows = await this.db.query<{ tenant_id: string; user_id: string; email: string; role: Role; password_hash: string }>(
      'SELECT tenant_id, user_id, email, role, password_hash FROM users WHERE lower(email) = lower($1) AND disabled_at IS NULL',
      [email],
    );
    const u = rows[0];
    // Verify against a dummy hash when the user is unknown, so timing does not reveal which emails exist.
    const ok = await verifyPassword(password, u?.password_hash ?? DUMMY_HASH);
    if (!u || !ok) {
      await this.db.query('INSERT INTO login_failures (email, failed_at) VALUES ($1, $2)', [email.toLowerCase().slice(0, 254), this.clock.now()]);
      throw new AppError(401, 'invalid_credentials', 'email or password is incorrect');
    }
    await this.db.query('DELETE FROM login_failures WHERE lower(email) = lower($1)', [email]);
    const cookie = 'hrs_' + randomBytes(32).toString('base64url');
    const now = this.clock.now();
    const csrf = randomBytes(24).toString('base64url');
    const expiresAt = new Date(now.getTime() + this.cfg.ttlMs);
    await this.db.query(
      `INSERT INTO sessions (session_hash, tenant_id, user_id, csrf_token, created_at, authenticated_at, last_seen_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $5, $5, $6)`,
      [hashToken(cookie), u.tenant_id, u.user_id, csrf, now, expiresAt],
    );
    return { cookie, session: { tenantId: u.tenant_id, userId: u.user_id, email: u.email, role: u.role, csrfToken: csrf, authenticatedAt: now, expiresAt } };
  }

  /** Resolve a cookie to a live session, enforcing absolute and idle expiry; touches last_seen. */
  async resolve(cookie: string | undefined): Promise<SessionInfo | null> {
    if (!cookie || !cookie.startsWith('hrs_')) return null;
    const now = this.clock.now();
    const rows = await this.db.query<{
      tenant_id: string;
      user_id: string;
      email: string;
      role: Role;
      csrf_token: string;
      authenticated_at: Date;
      last_seen_at: Date;
      expires_at: Date;
    }>(
      `SELECT s.tenant_id, s.user_id, u.email, u.role, s.csrf_token, s.authenticated_at, s.last_seen_at, s.expires_at
       FROM sessions s JOIN users u ON u.tenant_id = s.tenant_id AND u.user_id = s.user_id
       WHERE s.session_hash = $1 AND s.revoked_at IS NULL AND u.disabled_at IS NULL`,
      [hashToken(cookie)],
    );
    const r = rows[0];
    if (!r) return null;
    if (new Date(r.expires_at) <= now || now.getTime() - new Date(r.last_seen_at).getTime() > this.cfg.idleMs) return null;
    await this.db.query('UPDATE sessions SET last_seen_at = $2 WHERE session_hash = $1', [hashToken(cookie), now]);
    return {
      tenantId: r.tenant_id,
      userId: r.user_id,
      email: r.email,
      role: r.role,
      csrfToken: r.csrf_token,
      authenticatedAt: new Date(r.authenticated_at),
      expiresAt: new Date(r.expires_at),
    };
  }

  /** Re-check the password for a sensitive action; refreshes authenticated_at. */
  async reauthenticate(cookie: string, password: string): Promise<void> {
    const s = await this.resolve(cookie);
    if (!s) throw new AppError(401, 'unauthorized', 'session expired');
    const rows = await this.db.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE user_id = $1', [s.userId]);
    if (!(await verifyPassword(password, rows[0]!.password_hash))) {
      await this.db.query('INSERT INTO login_failures (email, failed_at) VALUES ($1, $2)', [s.email, this.clock.now()]);
      throw new AppError(401, 'invalid_credentials', 'password is incorrect');
    }
    await this.db.query('UPDATE sessions SET authenticated_at = $2 WHERE session_hash = $1', [hashToken(cookie), this.clock.now()]);
  }

  isRecentlyAuthenticated(s: SessionInfo): boolean {
    return this.clock.now().getTime() - s.authenticatedAt.getTime() <= this.cfg.reauthMs;
  }

  async logout(cookie: string): Promise<void> {
    await this.db.query('UPDATE sessions SET revoked_at = $2 WHERE session_hash = $1 AND revoked_at IS NULL', [hashToken(cookie), this.clock.now()]);
  }

  /** Housekeeping: delete expired sessions and old login failures. */
  async sweep(): Promise<number> {
    const now = this.clock.now();
    const r = await this.db.query('DELETE FROM sessions WHERE expires_at < $1 OR revoked_at IS NOT NULL RETURNING session_hash', [now]);
    await this.db.query('DELETE FROM login_failures WHERE failed_at < $1', [new Date(now.getTime() - this.cfg.loginWindowMs)]);
    return r.length;
  }
}

// scrypt hash of a random throwaway value, used only to equalise timing for unknown emails.
const DUMMY_HASH = 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
