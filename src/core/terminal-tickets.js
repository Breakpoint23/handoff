import crypto from 'node:crypto';

/**
 * Short-lived, single-use, runner-scoped WebSocket ticket store for step-up
 * authenticated Web Terminal sessions.
 */

export const DEFAULT_TERMINAL_TICKET_TTL_MS = 30_000;
const DEFAULT_MAX_TICKETS = 1000;

function digestTicket(rawTicket) {
  return crypto.createHash('sha256').update(String(rawTicket), 'utf8').digest('hex');
}

export function createTerminalTicketStore({
  ttlMs = DEFAULT_TERMINAL_TICKET_TTL_MS,
  maxTickets = DEFAULT_MAX_TICKETS,
  nowFn = () => Date.now(),
} = {}) {
  const safeTtlMs = Math.max(1000, Math.min(300_000, Math.floor(Number(ttlMs) || DEFAULT_TERMINAL_TICKET_TTL_MS)));
  const safeMaxTickets = Math.max(1, Math.floor(Number(maxTickets) || DEFAULT_MAX_TICKETS));
  const entries = new Map(); // sha256(ticket) -> entry

  function prune(now = nowFn()) {
    for (const [key, entry] of entries.entries()) {
      if (now > entry.expiresAt) {
        entries.delete(key);
      }
    }
  }

  return {
    ttlMs: safeTtlMs,

    issue({ username = 'admin', runnerId, project = '', ip = '', origin = '' } = {}) {
      const cleanRunnerId = String(runnerId || '').trim();
      if (!cleanRunnerId) {
        throw new Error('runnerId is required to issue a terminal ticket.');
      }

      const now = nowFn();
      prune(now);

      while (entries.size >= safeMaxTickets) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }

      const rawTicket = crypto.randomBytes(32).toString('base64url');
      const hashKey = digestTicket(rawTicket);
      const expiresAt = now + safeTtlMs;

      entries.set(hashKey, {
        username: String(username || 'admin'),
        runnerId: cleanRunnerId,
        project: String(project || '').trim(),
        ip: String(ip || '').trim(),
        origin: String(origin || '').trim(),
        issuedAt: now,
        expiresAt,
      });

      return {
        ticket: rawTicket,
        runnerId: cleanRunnerId,
        project: String(project || '').trim(),
        issuedAt: new Date(now).toISOString(),
        expiresAt: new Date(expiresAt).toISOString(),
        expiresInSeconds: Math.max(1, Math.ceil(safeTtlMs / 1000)),
      };
    },

    consume(rawTicket, { runnerId = '', origin = '' } = {}) {
      const now = nowFn();
      prune(now);

      if (!rawTicket || typeof rawTicket !== 'string') {
        return { ok: false, reason: 'invalid' };
      }

      const hashKey = digestTicket(rawTicket);
      const entry = entries.get(hashKey);
      if (!entry) {
        return { ok: false, reason: 'invalid' };
      }

      // Single-use: always delete immediately upon lookup attempt
      entries.delete(hashKey);

      if (now > entry.expiresAt) {
        return { ok: false, reason: 'expired' };
      }

      const cleanRunnerId = String(runnerId || '').trim();
      if (!cleanRunnerId || cleanRunnerId !== entry.runnerId) {
        return { ok: false, reason: 'runner_mismatch' };
      }

      const cleanOrigin = String(origin || '').trim();
      if (entry.origin && entry.origin !== cleanOrigin) {
        return { ok: false, reason: 'origin_mismatch' };
      }

      return {
        ok: true,
        ticket: {
          username: entry.username,
          runnerId: entry.runnerId,
          project: entry.project,
          origin: entry.origin,
          issuedAt: new Date(entry.issuedAt).toISOString(),
          expiresAt: new Date(entry.expiresAt).toISOString(),
        },
      };
    },

    prune() {
      prune(nowFn());
    },

    size() {
      prune(nowFn());
      return entries.size;
    },

    clear() {
      entries.clear();
    },
  };
}
