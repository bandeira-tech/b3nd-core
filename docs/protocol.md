# The b3nd protocol — draft 0

**Status:** draft 0, 2026-12-18. Descriptive, not yet frozen.

b3nd has been described as a framework. This document describes it as a
protocol: the small set of things two independent implementations have to agree
on to work together, with nothing else in it.

It was written from `src/types/types.ts` at `b3nd-core` 0.26.1 and from the
behaviour of a running node. It contains no rule the code does not already
follow. Where the code leaves something to convention, the document says whose
convention it is. Section 8 lists what is still undecided.

The words MUST, SHOULD and MAY are used as in RFC 2119.

Four package names appear below. None of them is needed to implement the
protocol; they are where the reference code lives. `b3nd-core` holds the types
and the `Rig`, which composes nodes into one. `b3nd-move` carries the four
operations over transports. `b3nd-save` is a family of stores that are nodes.
`b3nd-canon` is a set of conventions for signed and encrypted outputs. Someone
building an app needs section 2 and little else.

## 1. Two shapes

Everything in b3nd is built from two shapes.

**An output** is a pair:

```
[uri, payload]
```

`uri` is a non-empty string. `payload` is anything. The protocol never looks
inside it.

**A node** is anything that answers four operations:

```
receive(outputs)           → one result per output
read(locators)             → one output per locator
observe(locators, signal)  → a stream of batches of URIs
status()                   → what this node is and what it serves
```

A database adapter is a node. A client that forwards to a remote node is a node.
A router that fans out to several nodes is a node. An application talks to one
node and cannot tell which of these it is.

## 2. The operations

### 2.1 `receive`

`receive` is the only way state changes. The caller hands over a list of
outputs. The node answers with exactly one result per output, in the same order:

```
{ accepted: boolean, error?: string, errorDetail?: object }
```

Each output is judged on its own. A node MAY accept some outputs in a batch and
refuse others. What a node does with an accepted output is its role: a store
persists it, an audit node appends it, a forwarder passes it on, a sender hands
it to an outside service.

There is no delete. A sender cannot make a node forget an output, and cannot
check that it has. Removing is therefore an agreement between the parties, and
it travels through `receive` like everything else: an output that both sides
read as "stop serving this URI". It can be a payload that nullifies the URI (the
`b3nd-save` stores take `[uri, null]` that way in process), a URI whose scheme
or path means retraction, or whatever the protocol built on top defines. The
most a caller can then observe is that a `read` misses.

### 2.2 `read`

The caller hands over a list of locators (section 3). The node answers with
exactly one output per locator, in the same order. The first element of each
output echoes the locator the caller sent, so results can be paired with
requests by position or by lookup.

The payload is whatever the executing node defines for that locator: a stored
value, a listing, a computed answer. In particular, **what a miss looks like is
carried in the payload**. It is not an error.

### 2.3 `observe`

The caller hands over a list of locators and a cancellation signal. The node
yields batches. Each batch is a non-empty list of concrete URIs that changed and
matched one of the locators.

A batch says which URIs changed and nothing about their content. The observer
calls `read` for the ones it cares about. Locators are matched against URIs as
segment globs: `*` stands for exactly one whole path segment, and a final `**`
for one or more.

The stream ends when the caller cancels. Nothing is replayed: an observer sees
changes from the moment it subscribed.

### 2.4 `status`

```
{
  status: "healthy" | "degraded" | "unhealthy",
  message?: string,
  schema?: string[],
  fns?: string[],
  resources?: { read?: string[], observe?: string[], receive?: string[] },
  details?: object
}
```

`resources` lists the URI patterns the node serves under each operation, matched
as in 2.3 (`**` alone means any URI). It is the discovery surface: a caller
reads it to learn where it may write, read or subscribe. A node that serves a
pattern for reading only says so by listing it under `read` alone.

A binding may add fields of its own to this answer. The HTTP binding adds
`wire`, naming the binding and the body codec the endpoint speaks.

`status` is what makes something a node. A thing that only receives, only reads
or only observes is still a node as long as it also answers `status`.

## 3. URIs and locators

A **URI** names exactly one resource. `receive` takes URIs, and `observe` yields
them.

A **locator** is any string a caller passes to `read` or `observe`: a bare URI,
a pattern with wildcards, or a URI carrying request-time directives such as
`?fn=ls`. Every URI is a locator. Not every locator is a URI.

The protocol treats both as opaque. It routes them by string pattern and hands
them to the executing node unchanged. Scheme names, path layout and the grammar
of directives belong to the protocols built on top and to the node that executes
the call.

## 4. Errors

There are two channels, and they do not overlap.

- **In the payload:** everything a node decides. A refusal is `accepted: false`.
  A miss, an access denial or a domain error on `read` is a payload, in the
  executing node's convention.
- **Thrown:** everything that kept the call from being decided. The network is
  down, no route accepts the URI, the locator breaks the executing node's
  grammar.

A caller that gets an answer got a decision. A caller that gets an exception did
not.

## 5. Composition

Because a client of a node has the same four operations as the node, nodes nest.
The reference composer is the `Rig`, which holds a table of connections, each
binding a node to URI patterns per operation:

- `receive` is delivered to **every** connection whose pattern matches.
- `read` goes to the **first** connection whose pattern matches. There is no
  fall-through and no merging.
- `observe` subscribes on the connections whose patterns match.

A rig is itself a node, so a rig can be a connection in another rig, in the same
process or across a transport. This is what lets the same application run
against a store in the browser, then against a remote node, then against a
router in front of several nodes, with no change to the application.

The fan-out on `receive` is also how a second copy, an audit trail or a backup
is added: a new connection under the same pattern, with no change to the
application or to the other connections.

## 6. What the protocol does not define

Each of these is deliberately outside, and has an owner.

| Not defined here                               | Belongs to                                           |
| ---------------------------------------------- | ---------------------------------------------------- |
| URI schemes and path layout                    | the protocol built on top                            |
| Locator grammar (listing, filtering, paging)   | the executing node; the `b3nd-save` stores share one |
| Payload format and meaning                     | the application and the protocol built on top        |
| Removing an output                             | the parties: an agreement carried by `receive` (2.1) |
| Identity, signatures, encryption, access rules | `b3nd-canon` and the protocols that use it           |
| Where and how data is stored                   | the node operator                                    |
| Ordering and agreement between nodes           | the protocol built on top                            |
| Payment or any condition for acceptance        | the node; it refuses with `accepted: false`          |
| How the four operations travel                 | a binding (section 7)                                |

The core takes no position on any of them, and that is the design: a node that
cannot read a payload can still carry it, store it and announce that it changed.

## 7. Bindings

A binding maps the four operations onto a transport. `b3nd-move` implements
four: HTTP, WebSocket, gRPC-over-HTTP and MCP.

Only the HTTP binding is written down so far, in `b3nd-move`,
`docs/http-binding.md`. It comes with a dependency-free client and a black-box
conformance runner under `b3nd-move/conformance/`.

## 8. Open in draft 0

1. **Versioning.** A released node has no way to say which draft of this
   protocol, or which wire codec, it speaks. Over HTTP, `b3nd-move` now adds a
   `wire` object to `status()` (unreleased). The other transports do not, and
   nothing yet says what a caller should do when it does not recognise the
   answer.
2. **What `accepted: true` promises.** Stored, or accepted for storing? Applied
   as a whole batch, or output by output? Today the reference `Rig` answers once
   its programs have accepted an output and before its connections have stored
   it. A local caller can wait on the operation handle; over HTTP an operator
   can now choose an answer that waits (`b3nd-move`, `ack: "settled"`). The
   protocol should say which of the two `accepted` means.
3. _Settled._ Deleting is not an operation of the protocol and no binding
   carries one. It is an agreement between the parties, sent through `receive`
   (section 2.1). The number is kept so the others do not move.
4. **The shape of a miss.** `undefined` in process, `null` over HTTP. One should
   be chosen.
5. **Observing from a point in the past.** There is no cursor, so an observer
   that disconnects cannot learn what it missed.
6. **Grammar errors.** They are thrown, which over HTTP read as a server failure
   although the caller caused it. The stores now mark them with a code and the
   HTTP binding answers `400` (unreleased). The other transports still report a
   failure.
7. **A locator grammar from a standard.** The `b3nd-save` stores share a pattern
   syntax of their own (`?`, `*`, `**`). A spike there (branch
   `spike/uri-template-locators`) reads an RFC 6570 URI Template with a variable
   left out as a query: `…/users/alice/notes/{id}` names every note of one user,
   and the same template builds the URI on `receive`. It is not part of this
   draft. It would change little here: section 3 already treats a locator as
   opaque, and `{` and `}` cannot appear in a URI, so a template passes through
   every node that does not execute it and is never mistaken for a URI. What is
   open is whether `observe` and `status().resources` should match templates
   too, and whether the template then replaces the wildcards of 2.3.
