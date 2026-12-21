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

When a single client needs different patterns per op, make separate
`connection(...)` calls — each binds one pattern list.

Patterns use the same glob grammar as observe and reactions: `*` matches one
non-empty segment, `**` matches the rest. Bool-only — no captures. Patterns
compile once: literals to `===`, `**`-prefix patterns to `String.startsWith`,
anything with `*` to a cached `RegExp`.

### Resolution cost

Finding the connections for a URI follows the rules above whatever the size of
the route list: declaration order, the first match for `read` and `observe`,
every match for `receive`. What changes with size is how the rig gets there.

A route list that declares fewer than 16 patterns is scanned: each connection is
asked in turn. A longer list is scanned for its first resolutions — about eight
passes over the list — and then indexed. Its patterns go into a trie keyed by
segment, and a URI is resolved by walking its own segments down that trie. Only
the patterns the walk reaches are tested, each by the matcher a scan would have
used, so the answer is the scan's answer: the same connections, in the same
order.

With one connection per tenant and one pattern each, in-memory nodes behind them
(`deno task bench:routes`; Apple M2, Deno 2.9, medians of three runs):

| patterns in the list                | 10  | 100 | 1,000 | 5,000 | 20,000 |
| ----------------------------------- | --- | --- | ----- | ----- | ------ |
| find one URI's connection, scanning | 0.4 | 3.2 | 47    | 223   | 1,086  |
| find one URI's connection, indexed  | —   | 0.4 | 0.4   | 0.5   | 0.4    |
| `read` of one url                   | 1.0 | 1.1 | 1.1   | 1.1   | 2.5    |
| `receive` of one output             | 3.0 | 3.1 | 2.6   | 2.7   | 2.5    |
| build the index, once per list      | —   | 36  | 340   | 1,730 | 9,690  |
| memory the index holds, KB          | —   | 30  | 267   | 1,418 | 5,568  |

Times are in microseconds. Before the index, `read` and `receive` at 5,000
patterns took 273 µs and 919 µs; a `receive` scanned the list twice per output.

What makes a pattern cheap or expensive to route:

- **Literal segments narrow.** `mutable://app/org-0421/**` is looked at only for
  URIs that begin `mutable://app/org-0421/`. Twenty thousand siblings that
  differ in that segment cost one lookup between them. The more of a pattern
  that is literal, the fewer URIs reach it.
- **`*` narrows nothing where it stands**, but the segments around it still do:
  `mutable://*/org-0421/**` and `*//app/org-0421/**` are found as fast as the
  all-literal pattern — 0.3 µs among 5,000 of their kind.
- **A pattern that many URIs fit is tested for each of them.** `**` is reached
  by every URI, `mutable://**` by every `mutable://` one. A few such patterns
  cost a few matcher calls per resolution. Thousands that all fit the same URIs
  cost thousands — 5,000 connections that each declare `mutable://app/**` take
  340 µs to collect for one URI, indexed or not — and on `receive`, thousands of
  deliveries, which is the routing they ask for.
- **A connection the rig cannot see into is asked every time.** That is any
  connection not made by `connection()` — an object you assembled, a copy given
  its own `accepts` — whose `accepts` may answer differently from one call to
  the next. The rig calls it exactly when a scan would: for every URI on
  `receive`, and on `read` and `observe` unless a connection listed earlier
  already matched. Each one adds a call per resolution, and a list made only of
  them is scanned as before: 5,000 of them cost 190 µs to 440 µs per URI.

The index is built once per list and shared by lists that hold the same
connections in the same order: the three verbs of a rig wired symmetrically, and
any rig built later over those connections. Replacing routes means building a
new rig. A new list gets its own index, a rig built earlier keeps routing by the
list it was given, and a rig built per call picks up the shared index for the
price of one pass over its list.

A `connection()` is a value: its patterns do not change, and the index relies on
that. Assigning a different `accepts` to a connection that a rig already routes
through is not a way to re-route. The rig notices when a URI next reaches one of
that connection's patterns, or when another rig is built over it, and asks the
connection directly from then on — but not before. To change what a connection
accepts, make a new one.

`deno task bench:routes` times all of this on your machine.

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
