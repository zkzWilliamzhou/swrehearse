# swrehearse

A pure-logic Service Worker lifecycle simulator: rehearse install/waiting/activate/fetch/update/redundant state machines in plain Node with a scripted timeline. Zero dependencies.

## Why

Service Worker lifecycle bugs (stuck waiting workers, update races, forgotten `skipWaiting`, cache-mismatched fetch handlers) are notoriously hard to debug because they only appear inside a browser with real clients and real timing. `swrehearse` extracts the state machine into a deterministic, pure-logic simulator so you can:

- write unit tests for your SW update strategies without a browser,
- replay lifecycle scenarios and inspect an exact event timeline,
- verify that a new worker stays `installed(waiting)` until the old one is replaced,
- test cache-first vs network-first fetch logic against an in-memory CacheStorage stub.

No browser, no network, no timers — fully synchronous and deterministic.

## Install

```bash
npm install swrehearse
```

Requires Node >= 18. ESM only.

## Quick Start

```js
import { createSimulator } from "swrehearse";

const sim = createSimulator();

const handle = sim.register({
  id: "sw-v1",
  async install(ctx) {
    const cache = ctx.caches.open("v1");
    cache.put({ url: "/shell" }, { body: "app shell v1" });
    // ctx.waitUntil(promise) also available; state blocks while pending
  },
  activate(ctx) {
    ctx.claim();
  },
  fetch(ctx) {
    const cached = ctx.caches.open("v1").match(ctx.request.url);
    if (cached) ctx.respondWith(cached);
    // otherwise falls through to a network passthrough response
  },
}, { scope: "/" });

handle.state; // "activated"

const res = sim.dispatchFetch("/shell", { clientId: "tab-1" });
res.response;      // { body: "app shell v1" }
res.controlledBy;  // "sw-v1"
res.timeline;      // incremental timeline events for this fetch only

// ship an update: new worker installs and waits
const next = sim.update({ id: "sw-v2" });
next.state;        // "installed" with next.waiting === true
handle.state;      // "activated" (still controls clients)
sim.skipWaiting(next);
next.state;        // "activated"; handle.state === "redundant"

sim.timeline;      // [{ seq, event, handleId, detail }, ...]
```

## API

| Signature | Description |
| --- | --- |
| `createSimulator() -> sim` | Create a fresh simulator with its own timeline, caches and handle registry. |
| `sim.register(script, {scope}) -> handle` | Register a worker script `{id, install?(ctx), activate?(ctx), fetch?(ctx)}`. Default scope `"/"`. Runs install; advances synchronously unless `ctx.waitUntil(p)` has pending promises. |
| `handle.state` | One of `"installing"`, `"installed"` (with `handle.waiting === true`), `"activating"`, `"activated"`, `"redundant"`. |
| `sim.update(script2) -> handle` | Register an updated script in the same scope as the currently active worker. New handle enters `installed(waiting)` while the old worker stays `activated` — unless the new script sets `skipWaiting: true` or the old worker controls no clients. |
| `sim.skipWaiting(handle)` | Force the waiting worker to activate; the replaced activated worker becomes `"redundant"`. |
| `sim.clientsClaim(handle)` | Activated worker takes over control of all clients. |
| `sim.unregister(handle)` | Remove the handle; an activated worker becomes `"redundant"` and waiting workers may activate. |
| `sim.dispatchFetch(url, {clientId}) -> Promise<{response, controlledBy, timeline}>` | Route a fetch through the active worker's `fetch` handler. `controlledBy` is `null` when no worker is activated. `timeline` contains only the events appended by this fetch. A `respondWith(promise)` value is awaited before it is returned as `response`. |
| `sim.caches` | In-memory CacheStorage stub: `open(name) -> {put(reqLike, responseLike), match(reqLike), delete, keys}`. Requests are keyed by their stringified url. Shared across all workers of the simulator. |
| `sim.timeline` | Global event log `[{seq, event, handleId, detail}]` with strictly increasing `seq`. |
| `sim.diffTimelines(a, b)` | Symmetric difference of two timelines (compared by event/handleId/detail; `seq` is simulator-local). Returns `{side: "a"|"b", event}[]`. |

## Design notes

- **State machine.** Each handle walks `installing -> installed(waiting) -> activating -> activated`, with `redundant` as the terminal replaced/unregistered state. Every transition appends a timeline event with a monotonically increasing `seq`.
- **waitUntil gating.** A worker in `installing` cannot advance while any `ctx.waitUntil(promise)` is pending. Callbacks resolve synchronously by default, so simple scripts activate deterministically in the same tick; only genuinely pending promises delay advancement.
- **Waiting semantics.** After `update()`, the new worker stops at `installed(waiting)` while the old activated worker still controls clients. It activates when `skipWaiting` is set (via script flag or `sim.skipWaiting`), or when the old worker controls no clients, or when the old worker is unregistered.
- **Redundancy.** An activated worker becomes `redundant` when another worker in the same scope activates, or when it is unregistered. Re-registering in the same scope after uninstall follows the same rule.
- **Fetch routing.** `dispatchFetch` consults only `activated` workers. A waiting or installing worker never handles fetches. Workers without a `fetch` callback produce a `{network: true}` passthrough response. This is a simplified model: `dispatchFetch` does not match by scope — any activated worker responds to any URL, regardless of its registered scope.
- **CacheStorage stub.** Backed by a `Map` keyed by the stringified request (its `url`), synchronous by design so cache logic can be tested without promise bookkeeping.
- **Determinism.** `seq` counters are per-simulator, so two simulators run over the same script produce identical timelines — `diffTimelines` compares content, not sequence numbers.

## License

MIT — see [LICENSE](./LICENSE).
