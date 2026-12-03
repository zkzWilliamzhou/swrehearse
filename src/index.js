// swrehearse — pure-logic Service Worker lifecycle simulator.
// Zero dependencies, ESM, deterministic.

function requestKey(reqLike) {
  if (typeof reqLike === "string") return reqLike;
  if (reqLike && typeof reqLike.url === "string") return reqLike.url;
  return String(reqLike);
}

// Synchronous CacheStorage stub backed by Map, keyed by stringified request.
class Cache {
  constructor() {
    this.map = new Map();
  }
  put(reqLike, responseLike) {
    this.map.set(requestKey(reqLike), responseLike);
    return responseLike;
  }
  match(reqLike) {
    return this.map.get(requestKey(reqLike));
  }
  delete(reqLike) {
    return this.map.delete(requestKey(reqLike));
  }
  keys() {
    return [...this.map.keys()];
  }
}

class CacheStorageStub {
  constructor() {
    this.map = new Map();
  }
  open(name) {
    let c = this.map.get(name);
    if (!c) {
      c = new Cache();
      this.map.set(name, c);
    }
    return c;
  }
  has(name) {
    return this.map.has(name);
  }
  delete(name) {
    return this.map.delete(name);
  }
}

class Handle {
  constructor(id, scope, script) {
    this.id = id;
    this.scope = scope;
    this.script = script;
    this.state = "installing"; // installing | installed | activating | activated | redundant
    this.waiting = false;
    this.claimsClients = false;
    this.controlledClients = [];
    this.unregistered = false;
    this.pendingWaitUntil = 0;
  }
}

/**
 * Create a pure-logic Service Worker lifecycle simulator.
 *
 * The returned `sim` exposes: `register(script, {scope})`, `update(script)`,
 * `skipWaiting(handle)`, `clientsClaim(handle)`, `unregister(handle)`,
 * `dispatchFetch(url, {clientId})`, a global `timeline` array of
 * `{seq, event, handleId, detail}` records (seq strictly increasing),
 * `diffTimelines(a, b)`, and a `caches` stub (`open(name)` -> cache with
 * `put`/`match`). State machine per handle:
 * "installing" -> "installed(waiting)" -> "activating" -> "activated",
 * or "redundant" (failed install/activate or superseded registration).
 *
 * @returns {object} simulator instance (deterministic, no timers, no I/O)
 */
export function createSimulator() {
  let seq = 0;
  const handles = new Map(); // id -> Handle
  const caches = new CacheStorageStub();
  const timeline = [];
  const clientControl = new Map(); // clientId -> handleId

  function record(event, handleId, detail) {
    seq += 1;
    timeline.push({ seq, event, handleId, detail: detail ?? null });
  }

  function uniqueId(base) {
    let id = base;
    let n = 2;
    while (handles.has(id)) {
      id = `${base}#${n}`;
      n += 1;
    }
    return id;
  }

  function activeInScope(scope) {
    for (const h of handles.values()) {
      if (h.scope === scope && h.state === "activated") return h;
    }
    return null;
  }

  function anyActive() {
    for (const h of handles.values()) {
      if (h.state === "activated") return h;
    }
    return null;
  }

  function makeCtx(h) {
    const ctx = {
      request: null,
      caches,
      waitUntil(p) {
        h.pendingWaitUntil += 1;
        const settle = () => {
          h.pendingWaitUntil -= 1;
          if (h.state === "installing" && h.pendingWaitUntil === 0) {
            finishInstall(h);
          } else {
            maybeActivateWaiting(h, false);
          }
        };
        Promise.resolve(p).then(settle, settle);
      },
      respondWith(p) {
        ctx._responded = p;
      },
      claim() {
        h.claimsClients = true;
        record("claim", h.id, {});
      },
    };
    return ctx;
  }

  function finishInstall(h) {
    h.state = "installed";
    h.waiting = true;
    record("waiting", h.id, { reason: "install-complete" });
    maybeActivateWaiting(h, false);
  }

  // A waiting worker activates when: skipWaiting flag set, or no activated
  // worker exists in the same scope, or the active worker controls no clients.
  function maybeActivateWaiting(h, fromCall) {
    if (h.state !== "installed" || !h.waiting) return;
    if (h.pendingWaitUntil > 0) return;
    const current = activeInScope(h.scope);
    const shouldActivate =
      h.script.skipWaiting === true ||
      !current ||
      current === h ||
      current.controlledClients.length === 0;
    if (shouldActivate) {
      if (h.script.skipWaiting === true && !fromCall) {
        record("skip-waiting", h.id, { source: "script" });
      }
      activate(h);
    }
  }

  function activate(h) {
    h.state = "activating";
    record("activating", h.id, {});
    if (typeof h.script.activate === "function") {
      try {
        h.script.activate(makeCtx(h));
      } catch (err) {
        record("activate-error", h.id, { message: String(err && err.message) });
        h.state = "redundant";
        h.waiting = false;
        record("redundant", h.id, { reason: "activate-failed" });
        return;
      }
    }
    h.state = "activated";
    h.waiting = false;
    record("activated", h.id, {});
    for (const other of handles.values()) {
      if (other !== h && other.scope === h.scope && other.state === "activated") {
        other.state = "redundant";
        record("redundant", other.id, { reason: "replaced-by", by: h.id });
      }
    }
  }

  const sim = {
    caches,
    timeline,
    clients: [],

    getHandle(id) {
      return handles.get(id);
    },

    register(script, { scope } = {}) {
      const sc = scope ?? "/";
      const s = script ?? {};
      const id = uniqueId(s.id ?? "sw");
      const h = new Handle(id, sc, s);
      handles.set(id, h);
      record("register", id, { scope: sc });
      // run install
      record("install", id, { scope: sc });
      const ctx = makeCtx(h);
      if (typeof s.install === "function") {
        try {
          s.install(ctx);
        } catch (err) {
          record("install-error", h.id, { message: String(err && err.message) });
          h.state = "redundant";
          record("redundant", h.id, { reason: "install-failed" });
          return h;
        }
      }
      if (h.pendingWaitUntil === 0) {
        // sync resolve: advance immediately
        finishInstall(h);
      }
      // else: stay installing until all waitUntil promises settle
      return h;
    },

    update(script) {
      const current = anyActive();
      const scope = current ? current.scope : "/";
      return sim.register(script, { scope });
    },

    skipWaiting(h) {
      if (!h || h.state === "redundant" || h.unregistered) return;
      h.script = { ...h.script, skipWaiting: true };
      if (h.state === "installed") {
        record("skip-waiting", h.id, { source: "call" });
        maybeActivateWaiting(h, true);
      }
    },

    clientsClaim(h) {
      if (!h || h.state !== "activated") return;
      h.claimsClients = true;
      record("claim-clients", h.id, {});
      for (const [cid, hid] of clientControl.entries()) {
        const owner = handles.get(hid);
        if (!owner || owner === h || owner.state !== "activated") continue;
        clientControl.set(cid, h.id);
        if (!h.controlledClients.includes(cid)) h.controlledClients.push(cid);
        owner.controlledClients = owner.controlledClients.filter((c) => c !== cid);
      }
    },

    unregister(h) {
      if (!h || h.unregistered) return;
      h.unregistered = true;
      handles.delete(h.id);
      record("unregister", h.id, {});
      if (h.state === "activated" || h.state === "activating") {
        h.state = "redundant";
        record("redundant", h.id, { reason: "unregistered" });
      }
      // a waiting worker may now take over
      for (const w of handles.values()) {
        if (w.scope === h.scope) maybeActivateWaiting(w, false);
      }
    },

    async dispatchFetch(url, { clientId } = {}) {
      const before = timeline.length;
      const h = anyActive();
      record("fetch", h ? h.id : null, { url, clientId: clientId ?? null });
      let response = null;
      if (h && h.state === "activated") {
        if (clientId) {
          if (!h.controlledClients.includes(clientId)) h.controlledClients.push(clientId);
          clientControl.set(clientId, h.id);
          if (!sim.clients.includes(clientId)) sim.clients.push(clientId);
        }
        const s = h.script;
        if (typeof s.fetch === "function") {
          const ctx = makeCtx(h);
          ctx.request = { url };
          try {
            s.fetch(ctx);
          } catch (err) {
            record("fetch-error", h.id, { message: String(err && err.message) });
          }
          if (ctx._responded !== undefined) {
            // Real respondWith semantics: the value (or promise) is awaited
            // before it becomes the response.
            response = await ctx._responded;
            record("respond", h.id, { url, via: "handler" });
          } else {
            response = { network: true };
            record("respond", h.id, { url, via: "network" });
          }
        } else {
          response = { network: true };
          record("respond", h.id, { url, via: "network" });
        }
      } else {
        record("respond", null, { url, via: "none" });
      }
      const delta = timeline.slice(before);
      return {
        response,
        controlledBy: h && h.state === "activated" ? h.id : null,
        timeline: delta,
      };
    },

    diffTimelines(a, b) {
      // seq is simulator-local, so compare by content (event|handleId|detail)
      // as multisets; report symmetric difference with side labels.
      const key = (e) => {
        let detailStr;
        try {
          detailStr = JSON.stringify(e.detail);
        } catch {
          detailStr = String(e.detail);
        }
        return `${e.event}|${e.handleId}|${detailStr}`;
      };
      const count = (arr) => {
        const m = new Map();
        for (const e of arr) m.set(key(e), (m.get(key(e)) ?? 0) + 1);
        return m;
      };
      const ca = count(a);
      const cb = count(b);
      const out = [];
      for (const e of a) {
        const k = key(e);
        if ((ca.get(k) ?? 0) > (cb.get(k) ?? 0)) {
          out.push({ side: "a", event: e });
          ca.set(k, ca.get(k) - 1);
        }
      }
      for (const e of b) {
        const k = key(e);
        if ((cb.get(k) ?? 0) > (ca.get(k) ?? 0)) {
          out.push({ side: "b", event: e });
          cb.set(k, cb.get(k) - 1);
        }
      }
      return out;
    },
  };

  return sim;
}
