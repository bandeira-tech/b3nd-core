/**
 * @module
 * Rig — the universal harness for b3nd.
 *
 * Single object that wires up backends, identity, and serving.
 * Two core actions: send (outward to the network) and receive
 * (inward from external sources). Everything else is observation.
 *
 * Supports per-operation client routing, synchronous hooks
 * (pre/post), async events, and URI-pattern reactions.
 */

import type {
  CodeHandler,
  NodeStatus,
  Output,
  Program,
  ProgramResult,
  ProtocolInterfaceNode,
  ProtocolObserveNode,
  ProtocolReadNode,
  ProtocolReceiveNode,
  ReceiveResult,
  ResourceCapabilities,
  StatusResult,
} from "../types/types.ts";
import type { ReadFailure, RigConfig, RigInfo } from "./types.ts";
import type { ReceiveCtx, RigHooks, SendCtx } from "./hooks.ts";
import { resolveHooks, runAfter, runBefore, runOnError } from "./hooks.ts";
import type { EventHandler, RigEventName } from "./events.ts";
import { RigEventEmitter } from "./events.ts";
import type { ReactionHandler } from "./reactions.ts";
import { ReactionRegistry } from "./reactions.ts";
import type { Connection } from "./connection.ts";
import type { OperationHandle } from "./operation-handle.ts";
import { OperationHandleImpl } from "./operation-handle.ts";

/**
 * Rig — pure orchestration for b3nd.
 *
 * The rig is identity-free — it routes, validates, and dispatches.
 * For authenticated operations, use `Identity.sign()` + `message()` +
 * `rig.send()` directly.
 *
 * @example Unsigned operations
 * ```typescript
 * const local = connection(client, ["**"]);
 * const rig = new Rig({
 *   routes: { receive: [local], read: [local], observe: [local] },
 * });
 * const results = await rig.receive([["mutable://open/app/x", data]]);
 * ```
 *
 * @example Authenticated send
 * ```typescript
 * // `message()` is not in b3nd-core — import it from b3nd-canon:
 * // import { message } from "@bandeira-tech/b3nd-canon";
 * //
 * // With messageDataHandler registered, the rig decomposes the
 * // envelope into outputs + null-payload deletions for inputs.
 * const id = await Identity.fromSeed("my-secret");
 * const auth = [await id.sign({ inputs: [], outputs })];
 * const envelope = await message({ auth, inputs: [], outputs });
 * await rig.send([envelope]);
 * ```
 *
 * @example With programs, hooks, events, and reactions
 * ```typescript
 * const local = connection(client, ["**"]);
 * const rig = new Rig({
 *   routes: { receive: [local], read: [local], observe: [local] },
 *   programs,
 *   handlers,
 *   hooks: {
 *     beforeReceive: (ctx) => { rateLimit(ctx.uri); },
 *     afterRead: (ctx, result) => { audit(ctx.uri, result); },
 *   },
 *   on: {
 *     "send:success": [audit],
 *   },
 *   reactions: {
 *     "mutable://app/users/*": async (out, _read) => {
 *       const id = out[0].split("/").pop();
 *       return [[`notify://email/${id}`, { kind: "user-updated" }]];
 *     },
 *   },
 * });
 * ```
 */
export class Rig {
  // ── Internal state ──
  private readonly _receiveRoutes: readonly Connection<ProtocolReceiveNode>[];
  private readonly _readRoutes: readonly Connection<ProtocolReadNode>[];
  private readonly _observeRoutes: readonly Connection<ProtocolObserveNode>[];
  private readonly _readPolicy: ReadPolicy;
  private readonly _dispatch: ProtocolInterfaceNode;
  private readonly _programs: Record<string, Program> | null;
  private readonly _handlers: Record<string, CodeHandler> | null;
  private readonly _hooks: RigHooks;
  private readonly _events: RigEventEmitter;
  private readonly _reactors: ReactionRegistry;

  constructor(config: RigConfig) {
    const routes = config.routes;
    const receive = routes?.receive ?? [];
    const read = routes?.read ?? [];
    const observe = routes?.observe ?? [];

    if (
      receive.length === 0 && read.length === 0 && observe.length === 0
    ) {
      throw new Error(
        "Rig: `routes` must declare at least one of `receive`, `read`, or `observe`.",
      );
    }

    this._receiveRoutes = Object.freeze([...receive]);
    this._readRoutes = Object.freeze([...read]);
    this._observeRoutes = Object.freeze([...observe]);

    const deadlineMs = config.readDeadlineMs;
    if (
      deadlineMs !== undefined &&
      !(Number.isFinite(deadlineMs) && deadlineMs > 0)
    ) {
      throw new Error(
        `Rig: \`readDeadlineMs\` must be a positive number of ms, not ${deadlineMs}.`,
      );
    }
    this._readPolicy = Object.freeze({
      failure: config.readFailure,
      deadlineMs,
    });

    this._dispatch = createRouteDispatch({
      receive: this._receiveRoutes,
      read: this._readRoutes,
      observe: this._observeRoutes,
    }, this._readPolicy);
    this._programs = config.programs ?? null;
    this._handlers = config.handlers ?? null;
    this._hooks = resolveHooks(config.hooks);

    // Build event emitter
    this._events = new RigEventEmitter();
    if (config.on) {
      for (const [name, handlers] of Object.entries(config.on)) {
        if (handlers) {
          for (const handler of handlers) {
            this._events.on(name as RigEventName, handler);
          }
        }
      }
    }

    // Build react registry
    this._reactors = new ReactionRegistry();
    if (config.reactions) {
      for (const [pattern, handler] of Object.entries(config.reactions)) {
        this._reactors.add(pattern, handler);
      }
    }
  }

  /**
   * Raw composite client — bypasses hooks, events, and react.
   *
   * Prefer passing the Rig itself (it satisfies `ProtocolInterfaceNode`).
   * This getter exists for third-party code that requires a plain object.
   */
  get client(): ProtocolInterfaceNode {
    const d = this._dispatch;
    return {
      receive: (msgs) => d.receive(msgs),
      read: (urls) => d.read(urls),
      observe: (urls, signal) => d.observe(urls, signal),
      status: () => d.status(),
    };
  }

  // ── Core actions ──

  /**
   * Send tuples — the host application acting as the origin.
   *
   * Returns an `OperationHandle` that:
   *   - Awaits to `ReceiveResult[]` once the pipeline (process →
   *     handle) finishes. Pipeline-stage ack only — broadcast may
   *     still be in flight.
   *   - Fires per-stage events (`process:done`, `handle:emit`,
   *     `route:success`/`route:error`, `settled`) scoped to this call.
   *
   * Dispatch to connections runs in the background; per-route outcomes
   * arrive as events. Wait for `op.settled` for read-after-write
   * guarantees across replicas.
   *
   * Use this when the host is the origin of the content (a button
   * click, a worker emitting state, a signed envelope from
   * `Identity.sign()` + `message()`). Use `receive()` when content arrives from
   * elsewhere (a peer, a webhook, an upstream sync).
   *
   * @example
   * ```typescript
   * const op = rig.send([["mutable://app/state", { value: 42 }]]);
   * op.on("route:error", (e) => retry(e.emission));
   * const [result] = await op;             // pipeline ack
   * await op.settled;                       // routes fully settled
   * ```
   */
  send(outs: Output[]): OperationHandle {
    return this._pipeline(outs, "send");
  }

  /**
   * Receive tuples — the host application accepting state from elsewhere.
   *
   * Same shape as `send()` but fires `beforeReceive`/`afterReceive`
   * hooks and `receive:*` global events. Returns an `OperationHandle`
   * with the same scoped per-stage events.
   *
   * @example
   * ```typescript
   * const [result] = await rig.receive([
   *   ["mutable://open/external", { source: "webhook" }],
   * ]);
   * ```
   */
  receive(outs: Output[]): OperationHandle {
    return this._pipeline(outs, "receive");
  }

  /**
   * Same as `receive()` but throws if any input tuple is rejected at
   * the pipeline stage. Convenience for callers that don't want to
   * inspect `accepted`.
   */
  async receiveOrThrow(outs: Output[]): Promise<ReceiveResult[]> {
    const results = await this.receive(outs);
    const failed = results.find((r) => !r.accepted);
    if (failed) throw new Error(failed.error ?? "rig.receive: rejected");
    return results;
  }

  /** Same as `send()` but throws on any pipeline-stage rejection. */
  async sendOrThrow(outs: Output[]): Promise<ReceiveResult[]> {
    const results = await this.send(outs);
    const failed = results.find((r) => !r.accepted);
    if (failed) throw new Error(failed.error ?? "rig.send: rejected");
    return results;
  }

  /**
   * Classify a batch of tuples — runs registered programs.
   *
   * For each output, finds the program with the longest matching URI
   * prefix and invokes it. Tuples whose URI matches no registered
   * program get a default `{ code: "ok" }` classification (so the
   * default-dispatch path persists them as-is).
   *
   * Pure: returns one `ProgramResult` per input tuple. No side effects.
   */
  async process(outs: Output[]): Promise<ProgramResult[]> {
    const readFn = this._readFn();
    const results: ProgramResult[] = [];
    for (const out of outs) {
      const program = this._findProgram(out[0]);
      results.push(
        program ? await program(out, undefined, readFn) : { code: "ok" },
      );
    }
    return results;
  }

  /**
   * Run the handler for a classified tuple — returns the emissions.
   *
   * If no handler is registered for the result's code, the input tuple
   * is returned as-is (default-persist). Handlers themselves return the
   * `Output[]` they want the Rig to dispatch; this method surfaces that
   * return for callers that want to compose the pipeline manually.
   *
   * Pure: no dispatch happens here. Use `send()` / `receive()` for the
   * full pipeline including dispatch and reactions.
   */
  async handle(out: Output, result: ProgramResult): Promise<Output[]> {
    const handler = this._handlers?.[result.code];
    if (!handler) return [out];
    return await handler(out, result, this._readFn());
  }

  /**
   * The pipeline body shared by `send()` and `receive()`.
   *
   * Returns an `OperationHandle` synchronously. The pipeline runs
   * asynchronously inside; awaiting the handle resolves to the
   * pipeline-stage `ReceiveResult[]` (process + handle outcome only).
   * Per-route dispatch runs in the background; route outcomes arrive
   * as events on the handle. `op.settled` resolves once every route
   * has answered.
   *
   * Reactions fire after each emission's routes settle — once per
   * emission, only if at least one route accepted. Their emissions
   * spawn a fresh `rig.send(...)` operation, independent of this one.
   */
  private _pipeline(
    outs: Output[],
    direction: "send" | "receive",
  ): OperationHandle {
    const handle = new OperationHandleImpl();

    // Run the pipeline asynchronously. The handle is returned now;
    // pipeline-ack and route events fire as work completes.
    void this._runPipeline(outs, direction, handle);

    return handle;
  }

  /** Internal: pipeline body driven against an OperationHandleImpl. */
  private async _runPipeline(
    outs: Output[],
    direction: "send" | "receive",
    handle: OperationHandleImpl,
  ): Promise<void> {
    try {
      // Before-hook per tuple — throw to reject.
      const finalOuts: Output[] = [];
      for (const out of outs) {
        const [uri, payload] = out;
        if (direction === "receive") {
          const ctx: ReceiveCtx = { uri, data: payload };
          const recvCtx = await runBefore(this._hooks.beforeReceive, ctx);
          finalOuts.push([recvCtx.uri, recvCtx.data] as Output);
        } else {
          const ctx: SendCtx = { message: out };
          const sendCtx = await runBefore(this._hooks.beforeSend, ctx);
          finalOuts.push(sendCtx.message as Output);
        }
      }

      const results: ReceiveResult[] = [];
      const broadcastPromises: Promise<void>[] = [];
      const dispatchEntries: { emission: Output; input: Output }[] = [];

      for (let i = 0; i < finalOuts.length; i++) {
        const out = finalOuts[i];
        const [uri, payload] = out;

        // ── process — classify the tuple, isolated so a thrown
        // program doesn't fail the whole batch. ──
        let programResult: ProgramResult;
        try {
          programResult = await this._processOne(out);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          handle._emit("process:error", {
            input: out,
            error: message,
            cause: err,
          });
          await runOnError(this._hooks.onError, {
            phase: "process",
            input: out,
            error: message,
            cause: err,
          });
          const result: ReceiveResult = { accepted: false, error: message };
          results.push(result);
          this._events.emit(`${direction}:error`, {
            op: direction,
            uri,
            error: message,
            ts: Date.now(),
          });
          await this._runAfterFor(direction, out, payload, result);
          continue;
        }

        handle._emit("process:done", { input: out, result: programResult });

        // Structural pre-check: if no connection accepts this URI for
        // receive, the rig has no topology to dispatch through.
        const hasRoute = this._receiveRoutes.some((c) => c.accepts(uri));
        if (!hasRoute) {
          const error = `No connection accepts receive for ${uri}`;
          handle._emit("process:error", { input: out, error });
          await runOnError(this._hooks.onError, {
            phase: "process",
            input: out,
            error,
          });
          const result: ReceiveResult = { accepted: false, error };
          results.push(result);
          this._events.emit(`${direction}:error`, {
            op: direction,
            uri,
            error,
            ts: Date.now(),
          });
          await this._runAfterFor(direction, out, payload, result);
          continue;
        }

        if (programResult.error) {
          const error = programResult.error;
          handle._emit("process:error", { input: out, error });
          await runOnError(this._hooks.onError, {
            phase: "process",
            input: out,
            error,
          });
          const result: ReceiveResult = { accepted: false, error };
          results.push(result);
          this._events.emit(`${direction}:error`, {
            op: direction,
            uri,
            error,
            ts: Date.now(),
          });
          await this._runAfterFor(direction, out, payload, result);
          continue;
        }

        // ── handle — run the registered handler. ──
        let emissions: Output[];
        try {
          emissions = await this.handle(out, programResult);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          handle._emit("handle:error", {
            input: out,
            classification: programResult,
            error: message,
            cause: err,
          });
          await runOnError(this._hooks.onError, {
            phase: "handle",
            input: out,
            classification: programResult,
            error: message,
            cause: err,
          });
          const result: ReceiveResult = { accepted: false, error: message };
          results.push(result);
          this._events.emit(`${direction}:error`, {
            op: direction,
            uri,
            error: message,
            ts: Date.now(),
          });
          await this._runAfterFor(direction, out, payload, result);
          continue;
        }
        handle._emit("handle:emit", {
          input: out,
          classification: programResult,
          emissions,
        });

        // Pipeline accepted — record success now, dispatch in background.
        const result: ReceiveResult = { accepted: true };
        results.push(result);
        this._events.emit(`${direction}:success`, {
          op: direction,
          uri,
          data: payload,
          result,
          ts: Date.now(),
        });

        // Queue this tuple's emissions for one batched dispatch call
        // covering the whole receive()/send() rather than one route
        // call per tuple.
        for (const emission of emissions) {
          dispatchEntries.push({ emission, input: out });
        }

        await this._runAfterFor(direction, out, payload, result);
      }

      // Dispatch every queued emission — grouped per connection so
      // each connection sees one batched call instead of one per
      // tuple. Fire-and-forget for the pipeline-ack below.
      broadcastPromises.push(this._dispatchRouteAware(dispatchEntries, handle));

      // Resolve pipeline-ack. Caller's `await op` returns now.
      handle._pipelineDone(results);

      // Wait for all routes to settle (and their reactions to fire),
      // then emit the `settled` event.
      await Promise.all(broadcastPromises);
      handle._emit("settled", { results });
    } catch (err) {
      handle._pipelineError(err);
    }
  }

  /**
   * Run process for a single output. Isolated so a thrown program
   * doesn't fail the whole batch.
   */
  private async _processOne(out: Output): Promise<ProgramResult> {
    const program = this._findProgram(out[0]);
    if (!program) return { code: "ok" };
    return await program(out, undefined, this._readFn());
  }

  /** Run the direction-appropriate after-hook with the standard payload. */
  private async _runAfterFor(
    direction: "send" | "receive",
    out: Output,
    payload: unknown,
    result: ReceiveResult,
  ): Promise<void> {
    if (direction === "receive") {
      await runAfter(
        this._hooks.afterReceive,
        { uri: out[0], data: payload },
        result,
      );
    } else {
      await runAfter(this._hooks.afterSend, { message: out }, result);
    }
  }

  /**
   * Route-aware dispatch for every emission queued by this send()/
   * receive() call, batched per connection.
   *
   * For each entry: find every connection in `routes.receive` that
   * accepts the URI. Entries are then grouped by connection so each
   * connection gets ONE batched `receive()` call covering every
   * emission it matched — not one call per emission — so a bulk
   * receive of many outputs doesn't fan out into as many downstream
   * calls. `route:success` / `route:error` still fire per (emission,
   * connection). Once all routes for an emission settle, fire
   * reactions if any route accepted. Reactions' returned tuples spawn
   * a fresh `rig.send` operation (independent of this one).
   *
   * Each entry carries the original input tuple that produced its
   * emission, so the `onError` hook can correlate route failures back
   * to the input that triggered them.
   */
  private async _dispatchRouteAware(
    entries: { emission: Output; input: Output }[],
    handle: OperationHandleImpl,
  ): Promise<void> {
    if (entries.length === 0) return;

    const matchesByEntry = entries.map((e) =>
      this._receiveRoutes.filter((c) => c.accepts(e.emission[0]))
    );

    const groups = new Map<
      Connection<ProtocolReceiveNode>,
      { emission: Output; input: Output; i: number }[]
    >();
    matchesByEntry.forEach((conns, i) => {
      for (const conn of conns) {
        const arr = groups.get(conn) ?? [];
        arr.push({ ...entries[i], i });
        groups.set(conn, arr);
      }
    });

    const accepted: boolean[][] = entries.map(() => []);

    await Promise.all([...groups.entries()].map(async ([conn, bucket]) => {
      let results: ReceiveResult[];
      try {
        results = await conn.client.receive(bucket.map((b) => b.emission));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await Promise.all(bucket.map(async ({ emission, input, i }) => {
          handle._emit("route:error", {
            emission,
            connectionId: conn.id,
            error: message,
          });
          await runOnError(this._hooks.onError, {
            phase: "route",
            input,
            emission,
            connectionId: conn.id,
            error: message,
            cause: err,
          });
          accepted[i].push(false);
        }));
        return;
      }

      await Promise.all(bucket.map(async ({ emission, input, i }, k) => {
        const r = results[k];
        if (r.accepted) {
          handle._emit("route:success", { emission, connectionId: conn.id });
          accepted[i].push(true);
          return;
        }
        handle._emit("route:error", {
          emission,
          connectionId: conn.id,
          error: r.error,
          errorDetail: r.errorDetail,
        });
        await runOnError(this._hooks.onError, {
          phase: "route",
          input,
          emission,
          connectionId: conn.id,
          error: r.error ?? "route rejected",
          errorDetail: r.errorDetail,
        });
        accepted[i].push(false);
      }));
    }));

    await Promise.all(entries.map(async ({ emission, input }, i) => {
      if (matchesByEntry[i].length > 0) return;
      const error = `No connection accepts receive for ${emission[0]}`;
      handle._emit("route:error", { emission, connectionId: "", error });
      await runOnError(this._hooks.onError, {
        phase: "route",
        input,
        emission,
        connectionId: "",
        error,
      });
    }));

    // Once all routes for an emission settle, fire reactions (only if
    // at least one route accepted).
    await Promise.all(
      entries.map(({ emission, input }, i) =>
        this._fireReactionsForEmission(
          emission,
          accepted[i].some((a) => a),
          handle,
          input,
        )
      ),
    );
  }

  /**
   * Fire reactions for a successfully-dispatched emission. Reaction
   * returns are dispatched through a fresh `rig.send(...)` — that
   * spawned operation has its own OperationHandle and is unrelated
   * to the one that triggered it. Loops are usage error.
   */
  private async _fireReactionsForEmission(
    emission: Output,
    anyAccepted: boolean,
    handle: OperationHandleImpl,
    input: Output,
  ): Promise<void> {
    if (!anyAccepted || this._reactors.size === 0) return;
    const readFn = this._readFn();
    const matches = this._reactors.matches(emission[0]);
    if (matches.length === 0) return;

    const collected: Output[] = [];
    for (const { handler, pattern } of matches) {
      try {
        const emitted = await handler(emission, readFn);
        collected.push(...emitted);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        handle._emit("reaction:error", {
          emission,
          pattern,
          error: message,
          cause: err,
        });
        await runOnError(this._hooks.onError, {
          phase: "reaction",
          input,
          emission,
          pattern,
          error: message,
          cause: err,
        });
      }
    }

    if (collected.length > 0) {
      // Spawn a fresh send operation — fire-and-forget at this level.
      // The spawned op has its own handle for any caller that wants it.
      const spawn = this.send(collected);
      // Swallow rejections: reactions are observers, not blockers.
      Promise.resolve(spawn).catch((err) => {
        console.warn("[rig] reaction-emitted send error:", err);
      });
    }
  }

  /** Internal read helper bound to the dispatch read interface. */
  private _readFn(): <T = unknown>(u: string) => Promise<Output<T>> {
    return async <T = unknown>(u: string) => {
      const results = await this._dispatch.read<T>([u]);
      // Read is 1:1; the slot is always present. Whatever the payload
      // is — including a protocol-defined miss representation — is
      // surfaced as-is.
      return results[0];
    };
  }

  /**
   * Find the program with the longest matching URI prefix.
   */
  private _findProgram(uri: string): Program | null {
    if (!this._programs) return null;
    let bestMatch: string | null = null;
    for (const prefix of Object.keys(this._programs)) {
      if (uri === prefix || uri.startsWith(prefix + "/")) {
        if (!bestMatch || prefix.length > bestMatch.length) {
          bestMatch = prefix;
        }
      }
    }
    return bestMatch ? this._programs[bestMatch] : null;
  }

  // ── Observation ──

  /**
   * Read a batch of locators. Each locator goes to the first connection
   * whose route pattern accepts it; each connection gets its locators
   * in one call. Locators are opaque strings; the executing client owns
   * any grammar interpretation.
   *
   * A connection that throws (or misses `readDeadlineMs`) rejects the
   * whole read, unless the rig has a `readFailure`: then that
   * connection's slots hold `readFailure`'s payloads and the rest hold
   * their answers. A filled slot fires `read:error` and skips
   * `afterRead`; every other slot runs `afterRead` and fires
   * `read:success`.
   */
  async read<T = unknown>(urls: string[]): Promise<Output<T>[]> {
    // Before-hook per url. The hook sees just `{ url }`; locators are
    // opaque to the framework, so if a hook wants to inspect the
    // grammar it brings its own parser. Returning `{ ctx: { url:
    // newUrl } }` rewrites; otherwise the url passes through unchanged.
    const finalUrls: string[] = [];
    for (const url of urls) {
      const ctx = await runBefore(this._hooks.beforeRead, { url });
      finalUrls.push(ctx.url);
    }

    // Execute
    let read: DispatchedRead<T>;
    try {
      read = await dispatchRead<T>(
        this._readRoutes,
        this._readPolicy,
        finalUrls,
      );
    } catch (err) {
      for (const url of finalUrls) {
        this._events.emit("read:error", {
          op: "read",
          uri: url,
          error: errorMessage(err),
          ts: Date.now(),
        });
      }
      throw err;
    }

    // Per slot: a slot `readFailure` filled is an error; every other
    // slot is its route's answer, whatever its payload says.
    const { outputs, failures } = read;
    for (let i = 0; i < outputs.length; i++) {
      const output = outputs[i];
      const [uri] = output;
      if (failures.has(i)) {
        this._events.emit("read:error", {
          op: "read",
          uri,
          error: errorMessage(failures.get(i)),
          ts: Date.now(),
        });
        continue;
      }
      await runAfter(this._hooks.afterRead, { url: uri }, output);
      this._events.emit("read:success", {
        op: "read",
        uri,
        result: output,
        ts: Date.now(),
      });
    }

    return outputs;
  }

  // ── Observe (client-backed streaming) ──

  /**
   * Observe changes matching a URI pattern.
   *
   * Routes to the first connection that accepts `observe` for the pattern,
   * then delegates to the client's native transport (SSE, internal events, etc).
   *
   * @example
   * ```typescript
   * const abort = new AbortController();
   * for await (const uris of rig.observe(["mutable://data/market/**"], abort.signal)) {
   *   for (const uri of uris) console.log(uri);
   * }
   * ```
   */
  async *observe(
    urls: string[],
    signal: AbortSignal,
  ): AsyncIterable<readonly string[]> {
    yield* this._dispatch.observe(urls, signal);
  }

  // ── Inspection ──

  /**
   * Get a snapshot of this rig's current state.
   *
   * Pure local inspection, no network calls.
   *
   * @example
   * ```typescript
   * const info = rig.info();
   * console.log(info.behavior.hooks);
   * console.log(info.behavior.reactors);
   * ```
   */
  info(): RigInfo {
    const hooks: string[] = [];
    const h = this._hooks;
    if (h.beforeSend) hooks.push("beforeSend");
    if (h.afterSend) hooks.push("afterSend");
    if (h.beforeReceive) hooks.push("beforeReceive");
    if (h.afterReceive) hooks.push("afterReceive");
    if (h.beforeRead) hooks.push("beforeRead");
    if (h.afterRead) hooks.push("afterRead");

    return {
      behavior: {
        hooks,
        events: this._events.counts(),
        reactors: this._reactors.size,
      },
    };
  }

  // ── Infrastructure ──

  /**
   * Status — health + schema.
   * Aggregates client status across all connections.
   */
  async status(): Promise<StatusResult> {
    return await this._dispatch.status();
  }

  /**
   * Return any in-flight event handler promises and clear the queue.
   */
  drain(): Promise<void>[] {
    return this._events.pending();
  }

  // ── Runtime API: events, react ──
  // Hooks are immutable after init — see createHookChains().

  /**
   * Register an event handler at runtime. Returns an unsubscribe function.
   *
   * @example
   * ```typescript
   * const unsub = rig.on("send:success", (event) => {
   *   console.log(`Sent to ${event.uri}`);
   * });
   *
   * // Later:
   * unsub();
   * ```
   */
  on(event: RigEventName, handler: EventHandler): () => void {
    return this._events.on(event, handler);
  }

  /** Remove a specific event handler. */
  off(event: RigEventName, handler: EventHandler): void {
    this._events.off(event, handler);
  }

  /**
   * Register a react pattern at runtime. Returns an unsubscribe function.
   *
   * Fires on successful `send()` or `receive()` when the written URI
   * matches the pattern. Fire-and-forget — errors are caught and logged.
   *
   * Reactions return `Output[]` — those tuples flow back through
   * `rig.send` (full pipeline). See chapter 7 of RFC 001 for the
   * productive-observation model.
   *
   * @example
   * ```typescript
   * const unsub = rig.reaction(
   *   "mutable://app/users/*",
   *   async (out, _read) => {
   *     const id = out[0].split("/").pop();
   *     return [[`notify://email/${id}`, { kind: "user-updated" }]];
   *   },
   * );
   *
   * // Later:
   * unsub();
   * ```
   */
  reaction(pattern: string, handler: ReactionHandler): () => void {
    return this._reactors.add(pattern, handler);
  }
}

// ── Init helpers ──

/**
 * Merge a set of `AsyncIterable`s into one stream. Aborts when `signal`
 * fires; per-stream errors are swallowed (one broken peer should not
 * tear down the merged stream).
 */
async function* mergeStreams<T>(
  streams: AsyncIterable<T>[],
  signal: AbortSignal,
): AsyncIterable<T> {
  if (streams.length === 0) return;
  const queue: T[] = [];
  let wake: (() => void) | null = null;

  const forwarders = streams.map(async (s) => {
    try {
      for await (const r of s) {
        queue.push(r);
        const w = wake;
        if (w) {
          wake = null;
          w();
        }
      }
    } catch {
      // intentional
    }
  });

  const onAbort = () => {
    const w = wake;
    if (w) {
      wake = null;
      w();
    }
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      while (queue.length > 0) yield queue.shift()!;
      if (signal.aborted) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    await Promise.allSettled(forwarders);
  }
}

/**
 * Derive `ResourceCapabilities` from a rig's per-verb route table.
 *
 * For each verb (`read`, `observe`, `receive`): collect the `patterns`
 * lists of every connection wired into that verb's route, dedupe, and
 * report under the matching key. Patterns are emitted verbatim —
 * wildcards (`*`, `**`) are not expanded.
 *
 * A verb with no connections (or whose connections declared zero
 * patterns) is omitted from the result entirely. If all three verbs are
 * empty, returns `undefined` so the surrounding `StatusResult` omits
 * the `resources` field rather than serializing `{}`.
 *
 * This is the single source of truth for `rig.status().resources` —
 * downstream nodes are not consulted. The rig advertises exactly what
 * its `connection(node, patterns)` registrations say it serves.
 */
function deriveResourcesFromRoutes(routes: {
  receive: readonly Connection<ProtocolReceiveNode>[];
  read: readonly Connection<ProtocolReadNode>[];
  observe: readonly Connection<ProtocolObserveNode>[];
}): ResourceCapabilities | undefined {
  const result: ResourceCapabilities = {};
  for (const verb of ["read", "observe", "receive"] as const) {
    const seen = new Set<string>();
    for (const conn of routes[verb]) {
      for (const pattern of conn.patterns) seen.add(pattern);
    }
    if (seen.size > 0) result[verb] = [...seen];
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/** A rig's read options, as `dispatchRead` applies them. */
interface ReadPolicy {
  readonly failure: ReadFailure | undefined;
  readonly deadlineMs: number | undefined;
}

/**
 * One dispatched read: an `Output` per locator in input order, and the
 * route error behind each slot `readFailure` filled, by slot index.
 */
interface DispatchedRead<T> {
  outputs: Output<T>[];
  failures: Map<number, unknown>;
}

/** The message of a thrown value, for events. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Read a batch through the read routes: each locator goes to the first
 * connection that accepts it, and each connection gets its locators in
 * one call.
 *
 * Each connection settles on its own. One that throws, or misses
 * `policy.deadlineMs`, has its slots filled by `policy.failure`; with
 * no `failure` (or one that throws) the whole read rejects, as soon as
 * that connection fails. With neither option this is the plain
 * all-or-nothing read.
 */
async function dispatchRead<T>(
  routes: readonly Connection<ProtocolReadNode>[],
  policy: ReadPolicy,
  urls: string[],
): Promise<DispatchedRead<T>> {
  const groups = new Map<
    Connection<ProtocolReadNode>,
    { url: string; i: number }[]
  >();
  urls.forEach((url, i) => {
    const conn = routes.find((s) => s.accepts(url));
    if (!conn) {
      throw new Error(`No read route accepts ${url}`);
    }
    const arr = groups.get(conn) ?? [];
    arr.push({ url, i });
    groups.set(conn, arr);
  });

  const outputs: Output<T>[] = new Array(urls.length);
  const failures = new Map<number, unknown>();
  await Promise.all([...groups.entries()].map(async ([conn, entries]) => {
    let results: Output<T>[];
    try {
      results = await readWithin<T>(
        conn,
        entries.map((e) => e.url),
        policy.deadlineMs,
      );
    } catch (error) {
      const fill = policy.failure;
      if (!fill) throw error;
      const route = { connectionId: conn.id };
      for (const { url, i } of entries) {
        outputs[i] = [url, fill(url, error, route) as T];
        failures.set(i, error);
      }
      return;
    }
    entries.forEach((e, k) => {
      outputs[e.i] = results[k];
    });
  }));
  return { outputs, failures };
}

/**
 * One connection's read, rejected with a `TimeoutError` if it has not
 * answered within `deadlineMs`. The client's call cannot be aborted
 * (`read` takes no signal): past the deadline its answer, or its
 * error, is dropped.
 */
function readWithin<T>(
  conn: Connection<ProtocolReadNode>,
  locators: string[],
  deadlineMs: number | undefined,
): Promise<Output<T>[]> {
  const call = conn.client.read<T>(locators);
  if (deadlineMs === undefined) return call;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new DOMException(
          `read route ${conn.id} did not answer within ${deadlineMs} ms`,
          "TimeoutError",
        ),
      );
    }, deadlineMs);
    call.then(
      (results) => {
        clearTimeout(timer);
        resolve(results);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Build dispatch from per-op route arrays.
 *
 * Each operation flows through its dedicated route list:
 * - `receive`: broadcast to ALL matching connections in the receive route.
 * - `read`: each url goes to the first connection that accepts it;
 *   urls are grouped by connection and dispatched one batch per
 *   connection, under the rig's `readPolicy` (see `dispatchRead`).
 *   Aggregation across sources is the job of an aggregating client
 *   (e.g. memcache+shards), not the rig.
 * - `observe`: per url, first connection that accepts wins.
 * - `status`: aggregate health/schema/fns across unique clients seen on
 *   any route. `resources` is derived from the rig's own route table
 *   (per-verb connection patterns), not from downstream `status()`.
 */
function createRouteDispatch(
  routes: {
    receive: readonly Connection<ProtocolReceiveNode>[];
    read: readonly Connection<ProtocolReadNode>[];
    observe: readonly Connection<ProtocolObserveNode>[];
  },
  readPolicy: ReadPolicy,
): ProtocolInterfaceNode {
  const { receive, read, observe } = routes;

  return {
    async receive(msgs: Output[]): Promise<ReceiveResult[]> {
      // Broadcast to every matching receive-route connection, but group
      // by connection so each connection sees one batched call instead
      // of one call per message — mirrors the `read` grouping below.
      const matchesByMsg = msgs.map(([uri]) =>
        receive.filter((s) => s.accepts(uri))
      );

      const groups = new Map<
        Connection<ProtocolReceiveNode>,
        { msg: Output; i: number }[]
      >();
      matchesByMsg.forEach((conns, i) => {
        for (const conn of conns) {
          const arr = groups.get(conn) ?? [];
          arr.push({ msg: msgs[i], i });
          groups.set(conn, arr);
        }
      });

      const perMsgResults: ReceiveResult[][] = msgs.map(() => []);
      await Promise.all([...groups.entries()].map(async ([conn, entries]) => {
        const results = await conn.client.receive(entries.map((e) => e.msg));
        entries.forEach((e, k) => {
          perMsgResults[e.i].push(results[k]);
        });
      }));

      return msgs.map(([uri], i) => {
        if (matchesByMsg[i].length === 0) {
          return {
            accepted: false,
            error: `No receive route accepts ${uri}`,
          };
        }
        const writeResults = perMsgResults[i];
        const failed = writeResults.find((r) => !r.accepted);
        return failed ?? writeResults[0];
      });
    },

    async read<T = unknown>(urls: string[]): Promise<Output<T>[]> {
      return (await dispatchRead<T>(read, readPolicy, urls)).outputs;
    },

    async *observe(
      urls: string[],
      signal: AbortSignal,
    ): AsyncIterable<readonly string[]> {
      // Group urls by the first connection that accepts them so each
      // connection sees the subset it owns. No aggregation across
      // connections — that is the aggregating client's job.
      const groups = new Map<Connection<ProtocolObserveNode>, string[]>();
      for (const url of urls) {
        const conn = observe.find((c) => c.accepts(url));
        if (!conn) continue;
        const arr = groups.get(conn) ?? [];
        arr.push(url);
        groups.set(conn, arr);
      }
      const streams = [...groups.entries()].map(([c, us]) =>
        c.client.observe(us, signal)
      );
      yield* mergeStreams(streams, signal);
    },

    async status(): Promise<StatusResult> {
      const seen = new Set<NodeStatus>();
      const unique: NodeStatus[] = [];
      for (const list of [receive, read, observe]) {
        for (const s of list) {
          if (!seen.has(s.client)) {
            seen.add(s.client);
            unique.push(s.client);
          }
        }
      }
      const results = await Promise.all(unique.map((c) => c.status()));
      const allSchema = new Set<string>();
      const allFns = new Set<string>();
      for (const r of results) {
        if (r.schema) { for (const k of r.schema) allSchema.add(k); }
        if (r.fns) { for (const f of r.fns) allFns.add(f); }
      }
      const fns = allFns.size > 0 ? [...allFns] : undefined;

      // Derive `resources` from the rig's own route table. The rig already
      // knows what each connection serves — its `patterns` list — and this
      // is the authoritative source. Downstream nodes are not consulted
      // for resources; what the rig advertises is exactly what it has
      // wired up under each verb. Patterns (including wildcards like `*`
      // and `**`) are reported verbatim — we do not try to expand them.
      const resources = deriveResourcesFromRoutes({ receive, read, observe });

      const unhealthy = results.find((r) => r.status === "unhealthy");
      if (unhealthy) {
        return { ...unhealthy, schema: [...allSchema], fns, resources };
      }
      const degraded = results.find((r) => r.status === "degraded");
      if (degraded) {
        return { ...degraded, schema: [...allSchema], fns, resources };
      }
      return { status: "healthy", schema: [...allSchema], fns, resources };
    },
  };
}

// Compile-time: Rig structurally satisfies ProtocolInterfaceNode.
(null! as Rig) satisfies ProtocolInterfaceNode;
