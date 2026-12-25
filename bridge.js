// Host-side transport between the model-facing tools and the DSH GUI client half.
// Pure Node (no DSH imports) so it can be unit-tested.

export class Bridge {
  constructor({ staleMs = 6000, defaultTimeoutMs = 20000 } = {}) {
    this.staleMs = staleMs;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.clients = new Map();
    this.queue = [];
    this.pending = new Map();
    this.seq = 0;
  }

  _fresh(client, now = Date.now()) {
    return now - client.lastSeen <= this.staleMs;
  }

  _alive(now = Date.now()) {
    return [...this.clients.values()].filter((c) => this._fresh(c, now));
  }

  _sanitizeTabs(tabs) {
    if (!Array.isArray(tabs)) return [];
    return tabs
      .filter((tab) => tab && typeof tab === "object" && typeof tab.tabId === "string")
      .slice(0, 32)
      .map((tab) => ({
        tabId: tab.tabId,
        url: typeof tab.url === "string" ? tab.url.slice(0, 2000) : null,
        title: typeof tab.title === "string" ? tab.title.slice(0, 500) : null,
        visible: tab.visible === true,
        active: tab.active === true,
      }));
  }

  // Called by POST /sidebar-browser/poll. Updates client state and claims queued commands.
  poll(body = {}) {
    const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
    if (!clientId) throw Object.assign(new Error("clientId is required"), { statusCode: 400 });
    const now = Date.now();
    const prev = this.clients.get(clientId);
    const client = {
      clientId,
      version: typeof body.version === "string" ? body.version.slice(0, 40) : "",
      platform: body.platform === "desktop" ? "desktop" : "web",
      sessionId: typeof body.sessionId === "string" ? body.sessionId : "",
      expanded: body.expanded === true,
      fullscreen: body.fullscreen === true,
      tabs: this._sanitizeTabs(body.tabs),
      lastSeen: now,
      inflight: prev?.inflight ?? 0,
    };
    this.clients.set(clientId, client);
    const deliverable = [];
    const rest = [];
    for (const command of this.queue) {
      if (command.clientId === clientId) deliverable.push(command);
      else rest.push(command);
    }
    this.queue = rest;
    for (const command of deliverable) client.inflight += 1;
    return {
      ok: true,
      commands: deliverable.map(({ id, token, action, args, sessionId, tabId }) => ({
        id,
        token,
        action,
        args,
        sessionId,
        tabId,
      })),
    };
  }

  // Called by POST /sidebar-browser/result.
  result(body = {}) {
    const token = typeof body.token === "string" ? body.token : "";
    const entry = this.pending.get(token);
    if (!entry) return { ok: true, matched: false };
    this.pending.delete(token);
    clearTimeout(entry.timer);
    const client = this.clients.get(entry.clientId);
    if (client) {
      client.lastSeen = Date.now();
      client.inflight = Math.max(0, client.inflight - 1);
    }
    entry.resolve({
      ok: body.ok === true,
      value: body.value,
      error: typeof body.error === "string" ? body.error : undefined,
    });
    return { ok: true, matched: true };
  }

  _pickClient(sessionId, now = Date.now()) {
    const alive = this._alive(now);
    if (alive.length === 0) return null;
    if (sessionId) {
      const matching = alive.filter((c) => c.sessionId === sessionId);
      if (matching.length === 0) return { error: "session" };
      return matching.reduce((a, b) => (b.lastSeen > a.lastSeen ? b : a));
    }
    return alive.reduce((a, b) => (b.lastSeen > a.lastSeen ? b : a));
  }

  // Issue one command to a connected GUI client and wait for its result.
  call(action, args = {}, { sessionId = "", timeoutMs = this.defaultTimeoutMs, tabId = null } = {}) {
    const picked = this._pickClient(sessionId);
    if (picked === null) {
      return Promise.reject(
        new Error(
          "没有连接到 DSH 界面（内置浏览器桥未连接）。请确认 DSH 桌面窗口已打开；若刚安装/升级插件，请重启 DSH 后再试。",
        ),
      );
    }
    if (picked.error === "session") {
      const shown = this._alive().map((c) => c.sessionId || "(未显示会话)");
      return Promise.reject(
        new Error(
          "当前 DSH 界面显示的是会话 " + shown.join("、") + "，不是调用会话 " + sessionId +
            "；请先切换到该会话的界面再操作内置浏览器。",
        ),
      );
    }
    const client = picked;
    const token = Math.random().toString(16).slice(2) + Date.now().toString(16);
    const command = {
      id: String(++this.seq),
      token,
      action,
      args,
      sessionId,
      tabId: tabId ?? null,
      clientId: client.clientId,
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(token);
        this.queue = this.queue.filter((c) => c.token !== token);
        reject(new Error(action + " 超时（" + Math.round(timeoutMs / 1000) + " 秒）"));
      }, timeoutMs);
      this.pending.set(token, { resolve, reject, timer, clientId: client.clientId, action });
      this.queue.push(command);
    }).then((result) => {
      if (result.ok) return result.value;
      throw new Error(result.error || action + " 失败");
    });
  }

  status(sessionId = "") {
    const now = Date.now();
    const alive = this._alive(now);
    let client = null;
    if (sessionId) client = alive.find((c) => c.sessionId === sessionId) || null;
    if (!client && alive.length) client = alive.reduce((a, b) => (b.lastSeen > a.lastSeen ? a : b));
    if (!client) {
      return {
        connected: false,
        sessionId: sessionId || "",
        clientsAlive: alive.length,
        message:
          "没有连接到 DSH 界面（内置浏览器桥未连接）。请保持 DSH 桌面窗口打开；若刚安装/启用插件，请重启 DSH。",
      };
    }
    return {
      connected: true,
      sessionId: sessionId || "",
      mountedSession: client.sessionId,
      mounted: client.sessionId === sessionId,
      platform: client.platform,
      clientVersion: client.version,
      lastSeenAgeMs: now - client.lastSeen,
      expanded: client.expanded,
      fullscreen: client.fullscreen,
      tabs: client.tabs,
    };
  }

  dispose() {
    this.queue = [];
    for (const [token, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("插件已停止，命令已取消"));
      this.pending.delete(token);
    }
  }
}
