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
    const key = String(itemId || '').toUpperCase();
    this._initHeaders(res);
    if (!this.itemClients.has(key)) {
      this.itemClients.set(key, new Set());
    }
    const set = this.itemClients.get(key);
    set.add(res);

    const cleanup = () => {
      set.delete(res);
      if (set.size === 0) this.itemClients.delete(key);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  subscribeGlobal(req, res) {
    this._initHeaders(res);
    this.globalClients.add(res);
    const cleanup = () => {
      this.globalClients.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  _writeEvent(res, event, data) {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      // Ignore closed sockets
    }
  }

  emitItem(itemId, event, data) {
    const key = String(itemId || '').toUpperCase();
    const set = this.itemClients.get(key);
    if (!set) return;
    for (const res of set) {
      this._writeEvent(res, event, data);
    }
  }

  emitGlobal(event, data) {
    for (const res of this.globalClients) {
      this._writeEvent(res, event, data);
    }
  }

  sendKeepalive() {
    for (const set of this.itemClients.values()) {
      for (const res of set) {
        try {
          res.write(': ping\n\n');
        } catch {
          // Ignore
        }
      }
    }
    for (const res of this.globalClients) {
      try {
        res.write(': ping\n\n');
      } catch {
        // Ignore
      }
    }
  }

  closeAll() {
    clearInterval(this.keepaliveTimer);
    for (const set of this.itemClients.values()) {
      for (const res of set) {
        try {
          res.end();
        } catch {
          // Ignore
        }
      }
    }
    this.itemClients.clear();
    for (const res of this.globalClients) {
      try {
        res.end();
      } catch {
        // Ignore
      }
    }
    this.globalClients.clear();
  }
}
