/**
 * Lightweight Server-Sent Events (SSE) broadcast hub for real-time item chats,
 * live streaming agent text/tool/sub-agent events, and global board updates.
 */
export class SseHub {
  constructor({ keepaliveMs = 25_000 } = {}) {
    this.itemClients = new Map(); // itemId (upper) -> Set<res>
    this.globalClients = new Set(); // Set<res>
    this.keepaliveTimer = setInterval(() => this.sendKeepalive(), keepaliveMs);
    if (this.keepaliveTimer.unref) this.keepaliveTimer.unref();
  }

  _initHeaders(res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
  }

  subscribeItem(itemId, req, res) {
    return this.subscribeItems([itemId], req, res);
  }

  subscribeItems(itemIds, req, res) {
    const keys = [];
    const seen = new Set();
    for (const rawId of Array.isArray(itemIds) ? itemIds : []) {
      const key = String(rawId || '').trim().toUpperCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }

    this._initHeaders(res);
    const subscribedSets = [];
    for (const key of keys) {
      if (!this.itemClients.has(key)) {
        this.itemClients.set(key, new Set());
      }
      const set = this.itemClients.get(key);
      set.add(res);
      subscribedSets.push([key, set]);
    }

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      for (const [key, set] of subscribedSets) {
        set.delete(res);
        if (set.size === 0 && this.itemClients.get(key) === set) {
          this.itemClients.delete(key);
        }
      }
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('close', cleanup);
    res.on('finish', cleanup);
    res.on('error', cleanup);
  }

  subscribeGlobal(req, res) {
    this._initHeaders(res);
    this.globalClients.add(res);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      this.globalClients.delete(res);
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('close', cleanup);
    res.on('finish', cleanup);
    res.on('error', cleanup);
  }

  _isDead(res) {
    return Boolean(!res || res.writableEnded || res.destroyed);
  }

  _writeEvent(res, event, data, onDead = null) {
    if (this._isDead(res)) {
      onDead?.();
      return false;
    }
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      onDead?.();
      return false;
    }
  }

  emitItem(itemId, event, data) {
    const key = String(itemId || '').trim().toUpperCase();
    const set = this.itemClients.get(key);
    if (!set) return;
    const payload =
      data && typeof data === 'object' && !Array.isArray(data)
        ? { itemId: key, ...data }
        : data;
    for (const res of Array.from(set)) {
      this._writeEvent(res, event, payload, () => {
        set.delete(res);
        if (set.size === 0 && this.itemClients.get(key) === set) {
          this.itemClients.delete(key);
        }
      });
    }
  }

  emitGlobal(event, data) {
    for (const res of Array.from(this.globalClients)) {
      this._writeEvent(res, event, data, () => {
        this.globalClients.delete(res);
      });
    }
  }

  sendKeepalive() {
    const pinged = new Set();
    const dead = new Set();

    for (const [key, set] of Array.from(this.itemClients.entries())) {
      for (const res of Array.from(set)) {
        if (dead.has(res) || this._isDead(res)) {
          dead.add(res);
          set.delete(res);
          continue;
        }
        if (pinged.has(res)) {
          continue;
        }
        try {
          res.write(': ping\n\n');
          pinged.add(res);
        } catch {
          dead.add(res);
          set.delete(res);
        }
      }
      if (set.size === 0 && this.itemClients.get(key) === set) {
        this.itemClients.delete(key);
      }
    }

    if (dead.size > 0) {
      for (const [key, set] of Array.from(this.itemClients.entries())) {
        for (const res of dead) {
          set.delete(res);
        }
        if (set.size === 0 && this.itemClients.get(key) === set) {
          this.itemClients.delete(key);
        }
      }
    }

    for (const res of Array.from(this.globalClients)) {
      if (dead.has(res) || this._isDead(res)) {
        dead.add(res);
        this.globalClients.delete(res);
        continue;
      }
      if (pinged.has(res)) {
        continue;
      }
      try {
        res.write(': ping\n\n');
        pinged.add(res);
      } catch {
        dead.add(res);
        this.globalClients.delete(res);
      }
    }
  }

  closeAll() {
    clearInterval(this.keepaliveTimer);
    const ended = new Set();
    const safeEnd = (res) => {
      if (!res || ended.has(res)) return;
      ended.add(res);
      try {
        res.end();
      } catch {
        // Ignore
      }
    };
    for (const set of this.itemClients.values()) {
      for (const res of set) {
        safeEnd(res);
      }
    }
    this.itemClients.clear();
    for (const res of this.globalClients) {
      safeEnd(res);
    }
    this.globalClients.clear();
  }
}
