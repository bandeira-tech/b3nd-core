/**
 * @module
 * Types for the b3nd Rig — the universal harness.
 */

import type {
  CodeHandler,
  Program,
  ProtocolInterfaceNode,
  ProtocolObserveNode,
  ProtocolReadNode,
  ProtocolReceiveNode,
} from "../types/types.ts";
import type { HooksConfig } from "./hooks.ts";
import type { EventHandler, RigEventName } from "./events.ts";
import type { ReactionHandler } from "./reactions.ts";
import type { Connection } from "./connection.ts";

// Re-export so app-specific libs can pull `ProtocolInterfaceNode`
// from the rig module — keeps the import surface uniform.
export type { ProtocolInterfaceNode };

/**
 * Per-operation route bindings.
 *
 * Each route is an ordered list of connections. The rig treats the
 * three routes independently:
 *
 * - `receive` — broadcast: a tuple lands at every connection whose
 *   pattern accepts its URI. Per-route outcomes surface as
 *   `route:success` / `route:error` on the operation handle.
 * - `read` — sequential: per url, the first connection whose pattern
 *   accepts the routing key gets the request. No fall-through, no
 *   aggregation. Aggregation across sources is the job of an
 *   aggregating client (e.g. memcache + shards), not the rig. One
 *   failed connection rejects the read unless `readFailure` is set.
 * - `observe` — urls are grouped by the first matching connection;
 *   the rig multiplexes the per-connection streams into one.
 *
 * The same connection value can appear in multiple routes when one
 * client serves all three with the same filter. A different filter
 * for a different op means a separate `connection(...)` call.
 */
export interface RigRoutes {
  receive?: Connection<ProtocolReceiveNode>[];
  read?: Connection<ProtocolReadNode>[];
  observe?: Connection<ProtocolObserveNode>[];
}

/**
 * Configuration for `new Rig()`.
 *
 * The rig is pure orchestration — build clients outside, hand them
 * in via `routes`. Routes are the only way the rig learns about
 * clients.
 */
export interface RigConfig {
  /**
   * Routes — per-op connection lists.
   *
   * @example
   * ```typescript
   * const node = connection(httpClient, ["mutable://**", "hash://**"]);
   *
   * const rig = new Rig({
   *   routes: {
   *     receive: [node],
   *     read:    [node],
   *     observe: [node],
   *   },
   * });
   * ```
   */
  routes: RigRoutes;

  /**
   * Programs — pure classifiers that return protocol-defined codes.
   *
   * Maps URI prefixes (e.g. `"store://balance"`) to Program functions.
   * When a message arrives, the rig looks up the program for its URI,
   * runs classification, and routes to the handler for the returned code.
   *
   * ```typescript
   * const rig = new Rig({
   *   routes: { ... },
   *   programs: {
   *     "store://balance": balanceProgram,
   *     "msg://app": appMsgProgram,
   *   },
   *   handlers: {
   *     "app:valid":     async (out) => [out],
   *     "app:confirmed": async (out, _result, read) => {
   *       // ...inspect state via read; return what to dispatch
   *       return [out];
   *     },
   *   },
   * });
   * ```
   */
  programs?: Record<string, Program>;

  /**
   * Code handlers — what to do when a program returns a specific code.
   *
   * Each handler returns `Output[]` — the tuples it wants the rig
   * to dispatch through `routes.receive`. Handler emissions skip
   * `process` (handlers are canonical interpreters); reactions run
   * after broadcast lands.
   */
  handlers?: Record<string, CodeHandler>;

  /**
   * Hooks — frozen after construction, one function per slot.
   *
   * Before-hooks **throw** to reject (no silent aborts).
   * After-hooks **observe** (cannot modify the result; throw if violated).
   *
   * @example
   * ```typescript
   * const rig = new Rig({
   *   routes: { ... },
   *   hooks: {
   *     beforeReceive: (ctx) => { validate(ctx.uri); },
   *     afterRead: (ctx, result) => { audit(ctx.uri, result); },
   *   },
   * });
   * ```
   */
  hooks?: HooksConfig;

  /**
   * Async event handlers — fire-and-forget after operations complete.
   *
   * Events never block the caller. Handler errors are caught and logged.
   * Wildcard events (`*:success`, `*:error`) fire for all operations.
   *
   * @example
   * ```typescript
   * const rig = new Rig({
   *   routes: { ... },
   *   on: {
   *     "send:success": [audit, notifyPeers],
   *     "*:error": [alertOps],
   *   },
   * });
   * ```
   */
  on?: Partial<Record<RigEventName, EventHandler[]>>;

  /**
   * URI-pattern reactions — fire on successful writes.
   *
   * Patterns use the shared glob grammar: `*` matches one segment,
   * `**` matches the rest. Handlers are fire-and-forget; if you need
   * a segment value, extract it from `out[0]` inside the handler.
   *
   * @example
   * ```typescript
   * const rig = new Rig({
   *   routes: { ... },
   *   reactions: {
   *     "mutable://app/users/*": async (out, _read) => {
   *       const id = out[0].split("/").pop();
   *       return [[`notify://email/${id}`, { kind: "user-updated" }]];
   *     },
   *   },
   * });
   * ```
   */
  reactions?: Record<string, ReactionHandler>;

  /**
   * What a read slot holds when its read route failed. Opt-in; no
   * default.
   *
   * The rig groups a read's locators by connection and calls each
   * connection once. Without `readFailure`, a connection that throws
   * (or misses `readDeadlineMs`) rejects the whole read, as before.
   * With it, every locator that connection was asked for gets
   * `readFailure(locator, error, route)` as its payload, and the other
   * connections' answers come back beside it.
   *
   * The payload's shape is the caller's convention, not the rig's:
   * pick one your readers can tell from an answer (see
   * `ProtocolRead`). Throw — for example rethrow `error` — to reject
   * the whole read instead, as a read without `readFailure` would; do
   * that for any locator whose reader could mistake the payload for
   * data. It applies to every read the rig dispatches: `rig.read`,
   * `rig.client.read`, and the `read` handed to programs, handlers
   * and reactions.
   *
   * "No read route accepts" a locator still throws: that is a wiring
   * error, not a route failure.
   *
   * @example
   * ```typescript
   * const rig = new Rig({
   *   routes: { read: [shard1, shard2] },
   *   readFailure: (locator, error, route) => {
   *     if (!isSearch(locator)) throw error;
   *     return { refused: { code: "store", message: String(error), waitingOn: route.connectionId } };
   *   },
   * });
   * ```
   */
  readFailure?: ReadFailure;

  /**
   * How long, in ms, the rig waits for each read route's answer.
   * Opt-in; no default.
   *
   * A connection that has not answered in time counts as failed with a
   * `DOMException` named `"TimeoutError"`: its slots go to
   * `readFailure`, or the whole read rejects if there is none. The
   * late answer is dropped. `ProtocolRead.read` takes no signal, so
   * the client's call is abandoned, not aborted; it ends on its own
   * terms (its own timeout, say).
   *
   * Use it when a node can stall without failing (a stopped process, a
   * wedged socket): the node's own deadlines cannot fire then.
   */
  readDeadlineMs?: number;
}

/**
 * Fills the slot of a locator whose read route failed — see
 * `RigConfig.readFailure`. Returns the slot's payload, or throws to
 * reject the whole read.
 */
export type ReadFailure = (
  locator: string,
  error: unknown,
  route: { readonly connectionId: string },
) => unknown;

/**
 * Snapshot of a Rig's current state — returned by `rig.info()`.
 *
 * Pure local inspection, no network calls. Useful for debugging,
 * logging, and UI display of identity/capability status.
 */
export interface RigInfo {
  /** Behavior layer counts — hooks, events, and observers registered. */
  behavior: {
    hooks: string[];
    events: Record<string, number>;
    reactors: number;
  };
}
