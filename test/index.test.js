import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { createSimulator } from "../src/index.js";

function script(id, opts = {}) {
  return {
    id,
    ...opts,
  };
}

// ---------------------------------------------------------------------------
// registration & install
// ---------------------------------------------------------------------------

test("register returns handle in installing state then activated (sync callbacks)", async () => {
  const sim = createSimulator();
  const h = sim.register(script("sw-1"));
  assert.equal(h.id, "sw-1");
  assert.equal(h.state, "activated");
  assert.equal(h.scope, "/");
});

test("register respects custom scope", async () => {
  const sim = createSimulator();
  const h = sim.register(script("sw-a"), { scope: "/app/" });
  assert.equal(h.scope, "/app/");
});

test("installing stays installing while install waitUntil pending, then installed(waiting)", async () => {
  const sim = createSimulator();
  const old = sim.register(script("sw-old"));
  await sim.dispatchFetch("https://x.test/a", { clientId: "c1" }); // old now controls a client
  let resolveInstall;
  const h = sim.register(
    script("sw-w", {
      install(ctx) {
        ctx.waitUntil(new Promise((res) => (resolveInstall = res)));
      },
    })
  );
  // pending waitUntil blocks state advancement
  assert.equal(h.state, "installing");
  assert.equal(h.waiting, false);
  resolveInstall();
  await new Promise((r) => setImmediate(r));
  // old worker still controls clients -> new worker must stay waiting
  assert.equal(h.state, "installed");
  assert.equal(h.waiting, true);
  assert.equal(old.state, "activated");
});

test("full state transition installing -> installed -> activating -> activated via skipWaiting", async () => {
  const sim = createSimulator();
  const old = sim.register(script("sw-old"));
  await sim.dispatchFetch("https://x.test/a", { clientId: "c1" }); // old controls a client
  let resolveInstall;
  const h = sim.register(
    script("sw-fs", {
      install(ctx) {
        ctx.waitUntil(new Promise((res) => (resolveInstall = res)));
      },
    })
  );
  assert.equal(h.state, "installing");
  resolveInstall();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.state, "installed");
  sim.skipWaiting(h);
  assert.equal(h.state, "activated");
  assert.equal(old.state, "redundant");
  // full transition sequence for the new handle (after old's lifecycle events)
  const events = sim.timeline.filter((e) => e.handleId === "sw-fs").map((e) => e.event);
  assert.deepEqual(events, [
    "register",
    "install",
    "waiting",
    "skip-waiting",
    "activating",
    "activated",
  ]);
  // old worker went activated -> redundant
  const oldEvents = sim.timeline.filter((e) => e.handleId === "sw-old").map((e) => e.event);
  assert.ok(oldEvents.includes("activated"));
  assert.equal(oldEvents[oldEvents.length - 1], "redundant");
});

test("install callback receives ctx with waitUntil/respondWith/claim/caches", async () => {
  const sim = createSimulator();
  let seen;
  sim.register(
    script("sw-ctx", {
      install(ctx) {
        seen = ctx;
      },
    })
  );
  assert.ok(seen);
  assert.equal(typeof seen.waitUntil, "function");
  assert.equal(typeof seen.respondWith, "function");
  assert.equal(typeof seen.claim, "function");
  assert.ok(seen.caches);
  assert.equal(typeof seen.caches.open, "function");
});

// ---------------------------------------------------------------------------
// update() & waiting semantics
// ---------------------------------------------------------------------------

test("update returns new handle in installed(waiting); old stays activated", async () => {
  const sim = createSimulator();
  const old = sim.register(script("sw-old"));
  await sim.dispatchFetch("https://x.test/a", { clientId: "c1" }); // old controls a client
  const nw = sim.update(script("sw-new"));
  assert.notEqual(nw, old);
  assert.equal(nw.state, "installed");
  assert.equal(nw.waiting, true);
  assert.equal(old.state, "activated");
});

test("waiting worker blocks activation until old worker replaced (skipWaiting)", async () => {
  const sim = createSimulator();
  const old = sim.register(script("sw-old"));
  await sim.dispatchFetch("https://x.test/a", { clientId: "c1" });
  const nw = sim.update(script("sw-new"));
  // new worker must not activate on its own while old controls clients
  assert.equal(nw.state, "installed");
  sim.skipWaiting(nw);
  assert.equal(nw.state, "activated");
  assert.equal(old.state, "redundant");
});

test("update with skipWaiting script activates immediately", async () => {
  const sim = createSimulator();
  sim.register(script("sw-old"));
  const nw = sim.update(script("sw-new", { skipWaiting: true }));
  assert.equal(nw.state, "activated");
});

test("update when old handle has no controlled clients -> new activates", async () => {
  const sim = createSimulator();
  const old = sim.register(script("sw-old"));
  // no fetch has ever been dispatched => no controlled clients
  const nw = sim.update(script("sw-new"));
  assert.equal(nw.state, "activated");
  assert.equal(old.state, "redundant");
});

test("update when old handle controls clients -> new waits", async () => {
  const sim = createSimulator();
  const old = sim.register(script("sw-old"));
  await sim.dispatchFetch("https://x.test/a", { clientId: "c1" });
  const nw = sim.update(script("sw-new"));
  assert.equal(nw.state, "installed");
  assert.equal(nw.waiting, true);
  assert.equal(old.state, "activated");
});

// ---------------------------------------------------------------------------
// clientsClaim
// ---------------------------------------------------------------------------

test("clientsClaim on activated worker sets claim flag", async () => {
  const sim = createSimulator();
  const h = sim.register(script("sw-c", { skipWaiting: true }));
  assert.equal(h.state, "activated");
  sim.clientsClaim(h);
  assert.equal(h.claimsClients, true);
});

test("unactivated worker cannot claim", async () => {
  const sim = createSimulator();
  const old = sim.register(script("sw-old"));
  await sim.dispatchFetch("https://x.test/a", { clientId: "c1" });
  const nw = sim.update(script("sw-new"));
  sim.clientsClaim(nw);
  assert.equal(nw.claimsClients, false);
});

// ---------------------------------------------------------------------------
// dispatchFetch
// ---------------------------------------------------------------------------

test("dispatchFetch with no worker at all -> controlledBy null, null response", async () => {
  const sim = createSimulator();
  const r = await sim.dispatchFetch("https://x.test/a", { clientId: "c1" });
  assert.equal(r.controlledBy, null);
  assert.equal(r.response, null);
  assert.equal(r.timeline[0].event, "fetch");
  assert.equal(r.timeline[r.timeline.length - 1].event, "respond");
});

test("dispatchFetch while worker only waiting (never activated) -> not controlled", async () => {
  const sim = createSimulator();
  const old = sim.register(script("sw-old"));
  await sim.dispatchFetch("https://x.test/a", { clientId: "c1" });
  let resolveInstall;
  const w = sim.update(
    script("sw-nf", {
      install(ctx) {
        ctx.waitUntil(new Promise((res) => (resolveInstall = res)));
      },
      fetch(ctx) {
        ctx.respondWith({ body: "from-sw" });
      },
    })
  );
  resolveInstall();
  await new Promise((r2) => setImmediate(r2));
  assert.equal(w.state, "installed");
  // dispatchFetch targets active worker (sw-old), not the waiting one
  const r = await sim.dispatchFetch("https://x.test/b", { clientId: "c2" });
  assert.equal(r.controlledBy, "sw-old");
  assert.notEqual(r.controlledBy, w.id);
});

test("dispatchFetch handled by activated worker fetch callback", async () => {
  const sim = createSimulator();
  sim.register(
    script("sw-fetch", {
      fetch(ctx) {
        ctx.respondWith({ body: "hello", status: 200 });
      },
    })
  );
  const r = await sim.dispatchFetch("https://x.test/b", { clientId: "c1" });
  assert.equal(r.controlledBy, "sw-fetch");
  assert.deepEqual(r.response, { body: "hello", status: 200 });
  assert.ok(r.timeline.length >= 2);
  assert.equal(r.timeline[0].event, "fetch");
  assert.equal(r.timeline[r.timeline.length - 1].event, "respond");
});

test("dispatchFetch without fetch callback -> network passthrough response", async () => {
  const sim = createSimulator();
  sim.register(script("sw-plain"));
  const r = await sim.dispatchFetch("https://x.test/c", { clientId: "c1" });
  assert.equal(r.controlledBy, "sw-plain");
  assert.equal(r.response.network, true);
});

test("dispatchFetch timeline is incremental (delta events only)", async () => {
  const sim = createSimulator();
  sim.register(
    script("sw-delta", {
      fetch(ctx) {
        ctx.respondWith({ body: "x" });
      },
    })
  );
  const before = sim.timeline.length;
  const r1 = await sim.dispatchFetch("https://x.test/1", { clientId: "c1" });
  assert.equal(r1.timeline.length, sim.timeline.length - before);
  const before2 = sim.timeline.length;
  const r2 = await sim.dispatchFetch("https://x.test/2", { clientId: "c1" });
  assert.equal(r2.timeline.length, sim.timeline.length - before2);
});

test("dispatchFetch registers client under worker control", async () => {
  const sim = createSimulator();
  const h = sim.register(script("sw-ctl"));
  await sim.dispatchFetch("https://x.test/d", { clientId: "c9" });
  assert.deepEqual(sim.clients, ["c9"]);
  assert.equal(h.controlledClients.length, 1);
});

// ---------------------------------------------------------------------------
// CacheStorage stub
// ---------------------------------------------------------------------------

test("caches.open/put/match hit and miss", async () => {
  const sim = createSimulator();
  let cache;
  sim.register(
    script("sw-cache", {
      install(ctx) {
        cache = ctx.caches.open("v1");
        cache.put({ url: "https://x.test/a" }, { body: "cached" });
      },
    })
  );
  assert.deepEqual(cache.match({ url: "https://x.test/a" }), { body: "cached" });
  assert.equal(cache.match({ url: "https://x.test/missing" }), undefined);
});

test("worker fetch uses cache: hit returns cached, miss falls back", async () => {
  const sim = createSimulator();
  sim.register(
    script("sw-cache2", {
      install(ctx) {
        const cache = ctx.caches.open("v1");
        cache.put("https://x.test/hit", { body: "cached-hit" });
      },
      fetch(ctx) {
        const cached = ctx.caches.open("v1").match(ctx.request.url);
        ctx.respondWith(cached ?? { body: "network", network: true });
      },
    })
  );
  const r1 = await sim.dispatchFetch("https://x.test/hit", { clientId: "c1" });
  assert.deepEqual(r1.response, { body: "cached-hit" });
  const r2 = await sim.dispatchFetch("https://x.test/nope", { clientId: "c1" });
  assert.deepEqual(r2.response, { body: "network", network: true });
});

test("caches are shared per simulator (same name -> same cache)", async () => {
  const sim = createSimulator();
  sim.register(
    script("sw-c1", {
      install(ctx) {
        const c = ctx.caches.open("shared");
        c.put({ url: "https://x.test/k" }, { body: "v" });
      },
    })
  );
  const c2 = sim.caches.open("shared");
  assert.deepEqual(c2.match({ url: "https://x.test/k" }), { body: "v" });
});

// ---------------------------------------------------------------------------
// redundant
// ---------------------------------------------------------------------------

test("re-register same scope after uninstall marks old activated handle redundant", async () => {
  const sim = createSimulator();
  const old = sim.register(script("sw-r1"));
  assert.equal(old.state, "activated");
  sim.unregister(old);
  const nw = sim.register(script("sw-r2"));
  assert.equal(nw.state, "activated");
  assert.equal(old.state, "redundant");
});

test("redundant when both new and old reach activated via re-register", async () => {
  const sim = createSimulator();
  const old = sim.register(script("sw-x"));
  const nw = sim.register(script("sw-y"));
  assert.equal(old.state, "redundant");
  assert.equal(nw.state, "activated");
});

test("unregister removes handle from registry", async () => {
  const sim = createSimulator();
  const h = sim.register(script("sw-u"));
  sim.unregister(h);
  assert.equal(sim.getHandle("sw-u"), undefined);
});

// ---------------------------------------------------------------------------
// timeline determinism
// ---------------------------------------------------------------------------

test("timeline events have monotonic seq starting at 1", async () => {
  const sim = createSimulator();
  sim.register(script("sw-t1"));
  sim.register(script("sw-t2"));
  await sim.dispatchFetch("https://x.test/e", { clientId: "c1" });
  const seqs = sim.timeline.map((e) => e.seq);
  assert.deepEqual(seqs, seqs.slice().sort((a, b) => a - b));
  assert.equal(seqs[0], 1);
  assert.ok(new Set(seqs).size === seqs.length);
});

test("timeline entries carry event, handleId, detail", async () => {
  const sim = createSimulator();
  sim.register(script("sw-ev"));
  const e = sim.timeline[0];
  assert.equal(e.event, "register");
  assert.equal(e.handleId, "sw-ev");
  assert.ok("detail" in e);
});

test("two identical simulators produce identical timelines", async () => {
  const build = async () => {
    const sim = createSimulator();
    sim.register(script("sw-a", { skipWaiting: true }));
    await sim.dispatchFetch("https://x.test/z", { clientId: "c1" });
    return sim.timeline;
  };
  const a = await build();
  const b = await build();
  assert.deepEqual(a, b);
});

test("diffTimelines reports symmetric differences", async () => {
  const simA = createSimulator();
  simA.register(script("sw-a"));
  const simB = createSimulator();
  simB.register(script("sw-b"));
  // each timeline has 5 events (register/install/waiting/activating/activated);
  // handleId differs on every event -> full symmetric difference
  assert.equal(simA.timeline.length, 5);
  const diff = simA.diffTimelines(simA.timeline, simB.timeline);
  assert.equal(diff.length, 10);
  assert.equal(diff.filter((d) => d.side === "a").length, 5);
  assert.equal(diff.filter((d) => d.side === "b").length, 5);
});

test("diffTimelines of identical timelines is empty", async () => {
  const sim = createSimulator();
  sim.register(script("sw-same"));
  await sim.dispatchFetch("https://x.test/q", { clientId: "c1" });
  const clone = sim.timeline.map((e) => ({ ...e }));
  assert.deepEqual(sim.diffTimelines(sim.timeline, clone), []);
});

test("fetch lifecycle appends activate/claim events when worker claims clients", async () => {
  const sim = createSimulator();
  sim.register(
    script("sw-claim", {
      fetch(ctx) {
        ctx.claim();
        ctx.respondWith({ body: "ok" });
      },
    })
  );
  const r = await sim.dispatchFetch("https://x.test/cl", { clientId: "c1" });
  const events = r.timeline.map((e) => e.event);
  assert.ok(events.includes("claim"));
});

// ---------------------------------------------------------------------------
// install/activate error handling & diffTimelines circular detail
// ---------------------------------------------------------------------------

test("install throwing: handle becomes redundant, install-error recorded, sim survives", async () => {
  const sim = createSimulator();
  const h = sim.register(
    script("sw-bad", {
      install() {
        throw new Error("install boom");
      },
    })
  );
  assert.equal(h.state, "redundant");
  const errEvent = sim.timeline.find((e) => e.event === "install-error");
  assert.ok(errEvent, "install-error event should be recorded");
  assert.equal(errEvent.detail.message, "install boom");
  // simulator still usable: register a new script afterwards
  const h2 = sim.register(script("sw-good"));
  assert.equal(h2.state, "activated");
});

test("activate throwing: handle becomes redundant, activate-error recorded, sim survives", async () => {
  const sim = createSimulator();
  const h = sim.register(
    script("sw-bad-act", {
      skipWaiting: true,
      activate() {
        throw new Error("activate boom");
      },
    })
  );
  assert.equal(h.state, "redundant");
  const errEvent = sim.timeline.find((e) => e.event === "activate-error");
  assert.ok(errEvent, "activate-error event should be recorded");
  assert.equal(errEvent.detail.message, "activate boom");
  const h2 = sim.register(script("sw-good-2"));
  assert.equal(h2.state, "activated");
});

test("diffTimelines: circular-referencing detail does not throw", async () => {
  const sim = createSimulator();
  sim.register(script("sw-circ"));
  const a = sim.timeline;
  const b = sim.timeline.map((e) => ({ ...e }));
  // inject a circular detail
  const circ = { self: null };
  circ.self = circ;
  a[0].detail = circ;
  b[0].detail = circ;
  const diff = sim.diffTimelines(a, b);
  assert.deepEqual(diff, []);
});

test("respondWith with a promise: dispatchFetch awaits and returns resolved value", async () => {
  const sim = createSimulator();
  sim.register(
    script("sw-async", {
      fetch(ctx) {
        ctx.respondWith(Promise.resolve({ body: "async" }));
      },
    })
  );
  const r = await sim.dispatchFetch("https://x.test/async", { clientId: "c1" });
  assert.deepEqual(r.response, { body: "async" });
});
