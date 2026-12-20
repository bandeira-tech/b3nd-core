# b3nd-rig

The universal harness for b3nd. One import, convention over configuration.

## Quick Start

```typescript
import {
  connection,
  FunctionalClient,
  Identity,
  Rig,
} from "@bandeira-tech/b3nd-core";

const id = await Identity.fromSeed("my-secret");

const store = new Map<string, unknown>();
const localClient = new FunctionalClient({
  receive: (msgs) => {
    for (const [uri, payload] of msgs) store.set(uri, payload);
    return Promise.resolve(msgs.map(() => ({ accepted: true })));
  },
  read: (urls) =>
    Promise.resolve(
      urls.flatMap((u) => (store.has(u) ? [[u, store.get(u)]] : [])),
    ),
});

const local = connection(localClient, ["**"]);
const rig = new Rig({
  routes: {
    receive: [local],
    read: [local],
    observe: [local],
  },
});

await rig.receive([["mutable://myapp/config", { theme: "dark" }]]);
const [config] = await rig.read(["mutable://myapp/config"]);
config?.[1]; // { theme: "dark" }
```

## Two Core Actions

The rig has two core actions. Everything else is observation.

- **`send()`** — outward: dispatches a batch of outputs to the network
- **`receive()`** — inward: accepts a batch of `[uri, values, data]` messages
  from an external source

```typescript
// `message()` is not in b3nd-core — import it from b3nd-canon:
// import { message } from "@bandeira-tech/b3nd-canon";
//
// Send a signed envelope. With messageDataHandler registered, the
// rig decomposes the envelope into its outputs + null-payload
// deletions for inputs. Without it, send the constituent tuples
// flattened (`rig.send([envelope, ...outputs])`) instead — sending
// both with the canon installed double-dispatches the inner outputs.
const auth = [await id.sign({ inputs: [], outputs })];
const envelope = await message({ auth, inputs: [], outputs });
await rig.send([envelope]);

// Receive a raw message from an external source
await rig.receive([["mutable://open/external", { source: "webhook" }]]);
```

## Observation

```typescript
// `read(locators)` returns `Output[]` 1:1 with input — one
// `[inputLocator, payload]` slot per requested locator, in input order.
// Payload shape is the executing client's concern; the framework does
// not interpret it.
const [profile] = await rig.read(["mutable://app/users/alice"]);
profile?.[1]; // whatever the client returns for that locator
```

Locators are opaque to the rig — it matches them against route patterns by
segment-glob and hands them to the executing client unchanged. Each client
defines its own locator grammar.

## Reactive

`observe` is INV-style: each event carries just the uri of an entry that
changed. Read the uri to learn its current state.

```typescript
const abort = new AbortController();
for await (const ev of rig.observe(["mutable://app/**"], abort.signal)) {
  const [r] = await rig.read([ev.uri]);
  if (r.success) console.log(ev.uri, r.record?.data);
  else console.log(ev.uri, "deleted");
}
```

Polling-based watch/watchAll helpers are not provided — compose them on top of
`observe` + `read` at the call site.

## Routes

A connection is a client + URI pattern list. Connections are bound into per-op
route arrays — `receive`, `read`, `observe`. Each route makes its own decision;
the same connection can be referenced from multiple routes when it serves them
with the same filter.

```typescript
import { connection, Rig } from "@bandeira-tech/b3nd-core/rig";

// Read-only cache (no receive binding)
const cache = connection(redisClient, [
  "mutable://accounts/*/**",
  "hash://sha256/**",
]);

// Primary storage (serves reads, writes, and observes)
const primary = connection(postgresClient, [
  "mutable://**",
  "immutable://**",
  "hash://**",
  "link://**",
]);

// Local-only (never leaves the device)
const local = connection(memoryClient, ["local://**", "rig://**"]);

const rig = new Rig({
  routes: {
    receive: [primary, local], // broadcast to all matching
    read: [cache, primary, local], // first connection that accepts wins
    observe: [primary, local],
  },
});
```

`receive` broadcasts to every matching connection. `read` is sequential per url:
the first connection whose pattern accepts the routing key gets the request —
**no fall-through, no aggregation**. Layered storage (memcache → primary →
local) is the job of an aggregating client like `flood()` (or one you write);
route to that. `observe` groups urls by the first matching connection and merges
the streams.

A read's locators are grouped by connection, so each connection gets one call.
By default the read is all-or-nothing: one connection that throws rejects it.
Two opt-in rig options let a read survive one route failing or stalling:

```typescript
const rig = new Rig({
  routes: { read: [shard1, shard2] },
  // A connection that has not answered in 2 s counts as failed
  // (a `DOMException` named "TimeoutError"); its late answer is dropped.
  readDeadlineMs: 2000,
  // A failed connection's slots hold what this returns; the others answer.
  // The payload is your convention, not the rig's. Throw to reject the read.
  readFailure: (locator, error, route) => {
    if (!isSearch(locator)) throw error;
    return { refused: { code: "store", message: String(error) } };
  },
});
```

A filled slot fires `read:error` and skips `afterRead`; the other slots fire
`read:success` and run `afterRead`. With only `readDeadlineMs`, a stalled
connection rejects the read at the deadline instead of waiting on its client.
"No read route accepts" stays a throw.

When a single client needs different patterns per op, make separate
`connection(...)` calls — each binds one pattern list.

Patterns use the same glob grammar as observe and reactions: `*` matches one
non-empty segment, `**` matches the rest. Bool-only — no captures. Patterns
compile once: literals to `===`, `**`-prefix patterns to `String.startsWith`,
anything with `*` to a cached `RegExp`.

## Hooks

Hooks are synchronous pipelines that run inside operations. Frozen after init.

- **Pre-hooks** run before the operation. **Throw** to reject — no silent drops.
- **Post-hooks** run after. They observe the result but **cannot modify it**.
- **`onError`** runs in the catch path for every error the rig observes
  (`process`, `handle`, `route`, `reaction` phases). **Throw** to abort the
  whole operation; **return** to let normal error handling continue.

```typescript
const c = connection(client, ["*"]);
const rig = new Rig({
  routes: { receive: [c], read: [c], observe: [c] },
  hooks: {
    beforeReceive: (ctx) => {
      validateSchema(ctx);
    },
    beforeSend: (ctx) => {
      requireIdentity(ctx);
    },
    afterRead: (ctx, result) => {
      auditRead(ctx, result);
    },
    onError: (ctx) => {
      // ctx.phase is "process" | "handle" | "route" | "reaction"
      logger.warn(`[${ctx.phase}]`, ctx.input[0], ctx.error);
      if (ctx.phase === "handle") throw ctx.cause; // fail-fast on handler crashes
    },
  },
});
```

Hooks are immutable after init. Want different hooks? Create a new rig.

## OperationHandle Events

`rig.send()` and `rig.receive()` return an `OperationHandle` that emits
per-stage events scoped to that single operation:

- `process:done` / `process:error` — classification result or error
- `handle:emit` / `handle:error` — handler emissions or thrown handler
- `route:success` / `route:error` — per `(emission, connection)` outcome
- `reaction:error` — a registered reaction threw
- `settled` — every route on this operation has reported

```typescript
const op = rig.send([msg]);
op.on("process:error", (e) => log("classification failed:", e.error));
op.on("route:error", (e) => retry(e.emission, e.connectionId));
const results = await op; // pipeline ack
await op.settled; // wait for all routes to settle
```

## Events

Events are async fire-and-forget handlers that run after operations complete.
They never block the caller. Handler errors are caught and logged.

```typescript
const c = connection(client, ["*"]);
const rig = new Rig({
  routes: { receive: [c], read: [c], observe: [c] },
  on: {
    "send:success": [audit, notifyPeers],
    "receive:error": [alertOps],
    "*:success": [metrics], // wildcard — all operations
  },
});

// Runtime event registration
const unsub = rig.on("receive:success", (e) => console.log(e.uri));
unsub(); // remove

rig.off("receive:success", handler); // remove by reference
```

Event names: `send:success`, `send:error`, `receive:success`, `receive:error`,
`read:success`, `read:error`, `*:success`, `*:error`.

## Reactions

URI-pattern reactions that fire on successful writes (send or receive).

```typescript
const local = connection(localClient, ["**"]);
const rig = new Rig({
  routes: { receive: [local], read: [local], observe: [local] },
  reactions: {
    "mutable://app/users/*": async (out, _read) => {
      // Reactions return Output[] — those tuples flow through rig.send.
      const id = out[0].split("/").pop();
      return [[`notify://email/${id}`, { kind: "user-updated" }]];
    },
    "hash://sha256/**": async (out) => {
      console.log("new content stored at", out[0]);
      return [];
    },
  },
});

// Runtime registration
const unsub = rig.reaction(
  "mutable://app/posts/*",
  async (out, _read) => {
    const slug = out[0].split("/").pop();
    return [[`index://posts/${slug}/rebuild`, { ts: Date.now() }]];
  },
);
unsub(); // remove
```

## Identity

Ed25519 signing + X25519 encryption in one object.

```typescript
const id = await Identity.generate();                        // random
const id = await Identity.fromSeed("passphrase");            // deterministic
const id = await Identity.fromPem(pem, pubkey, encPriv?, encPub?); // from keys
const peer = Identity.publicOnly({ signing: "ab12...", encryption: "cd34..." });

id.pubkey;            // Ed25519 public key hex
id.encryptionPubkey;  // X25519 public key hex
id.canSign;           // true if private keys available
id.canEncrypt;        // true if encryption keys available

await id.sign(payload);                   // { pubkey, signature }
await id.verify(payload, signature);      // boolean
await id.encrypt(data, recipientPubkey);  // EncryptedPayload
await id.decrypt(encryptedPayload);       // Uint8Array
await id.signMessage(payload);            // AuthenticatedMessage
```

## Inspection

```typescript
rig.info();
// {
//   behavior: {
//     hooks: ["beforeReceive", "afterRead"],
//     events: { "receive:success": 1, "*:error": 1 },
//     reactors: 3,
//   },
// }

await rig.status(); // StatusResult { status, schema }
```

## Initialization

```typescript
// Minimal
const local = connection(localClient, ["**"]);
const rig = new Rig({
  routes: { receive: [local], read: [local], observe: [local] },
});

// Full config
const pg     = connection(postgresClient, ["mutable://**"]);
const memory = connection(memoryClient,   ["local://**"]);
const rig = new Rig({
  routes: {
    receive: [pg, memory],
    read:    [pg, memory],
    observe: [pg],
  },
  programs,                                 // pure classifiers
  handlers,                                 // code → Output[] handlers
  hooks: { ... },                           // frozen after init
  on: { ... },                              // event handlers
  reactions: { ... },                       // URI pattern reactions
});
```

## ProtocolInterfaceNode

The Rig structurally satisfies `ProtocolInterfaceNode` (4 methods: `receive`,
`read`, `observe`, `status`). Pass it directly to any function that expects a
client — hooks, events, and reactions fire for every operation.

```typescript
// These all work — the rig IS a client
respondTo(handler, { identity, client: rig });
connect(rig, { prefix, processor });
createHandler(rig, config);
loadConfig(rig, operatorKey, nodeId);
```
