/**
 * @b3nd/sdk Types
 * Core types for the universal B3nd protocol interface
 */

/**
 * Result of a write operation
 */
export interface WriteResult<T = unknown> {
  success: boolean;
  record?: { data: T };
  error?: string;
}

/**
 * Result of a delete operation
 */
export interface DeleteResult {
  success: boolean;
  error?: string;
  errorDetail?: B3ndError;
}

/**
 * Health status response
 */
export interface HealthStatus {
  status: "healthy" | "degraded" | "unhealthy";
  message?: string;
  details?: Record<string, unknown>;
}

/**
 * URI prefixes a node serves, per verb. A `Rig` derives this from its
 * own route table — each `connection(node, patterns)` contributes its
 * patterns under the verb(s) it's wired into; downstream nodes are not
 * consulted. Custom (non-Rig) clients may populate this however they
 * choose. Asymmetric wiring (e.g. a read-only mount) is reported
 * faithfully — a prefix appears under exactly the verbs it serves.
 *
 * Discovery clients (UIs, agents) use this to find places where they
 * can mount or observe. For example, a chat looks for prefixes that
 * appear in both `receive` and `observe`.
 */
export interface ResourceCapabilities {
  /** URI prefixes this node can serve `read` on. */
  read?: string[];
  /** URI prefixes this node can serve `observe` on. */
  observe?: string[];
  /** URI prefixes this node accepts on `receive`. */
  receive?: string[];
}

/**
 * Status response — replaces health() + getSchema().
 * Each client reports its health + capabilities.
 * The rig aggregates and adds schema info.
 *
 * `fns` advertises the set of named read functions this node supports,
 * if its locator grammar defines such a concept. Provider-specific —
 * the framework neither populates nor interprets it. Clients may use
 * it to surface capability info to humans/diagnostic UIs.
 */
export interface StatusResult {
  status: "healthy" | "degraded" | "unhealthy";
  message?: string;
  schema?: string[];
  fns?: string[];
  /**
   * URI prefixes this node serves, per verb. See `ResourceCapabilities`.
   */
  resources?: ResourceCapabilities;
  details?: Record<string, unknown>;
}

/**
 * Output — the universal addressed-content primitive: [uri, payload]
 *
 * The framework treats `payload` as opaque on both sides. The first
 * element's meaning differs by direction:
 *
 * - **write** (`receive`, `send`, programs): `uri` is the canonical
 *   identifier the payload is written under.
 * - **read** (`read` results): the first element echoes the caller's
 *   input locator so results pair positionally or by lookup. Payload
 *   shape is entirely the executing client's choice — what a miss
 *   looks like, what a listing yields, what an extension function
 *   returns, all defined by the client's locator-grammar contract.
 */
export type Output<T = unknown> = [
  uri: string,
  payload: T,
];

/**
 * Read function for storage lookups.
 *
 * Single-locator convenience used by program authors — wraps
 * `read([locator])[0]`. Because `read` is 1:1 with its input, the
 * tuple is always present. What "miss" looks like in the payload is up
 * to the executing client; the type parameter `T` should reflect that
 * (e.g. `T | undefined` if your client uses `undefined` for miss).
 */
export type ReadFn = <T = unknown>(
  locator: string,
) => Promise<Output<T>>;

/**
 * Receive function — batch of outputs through the rig pipeline.
 */
export type ReceiveFn = (msgs: Output[]) => Promise<ReceiveResult[]>;

// ── Program model ───────────────────────────────────────────────────

/**
 * Program result — classification of a message by a program.
 * Programs return protocol-defined codes, not binary valid/invalid.
 */
export interface ProgramResult {
  code: string;
  error?: string;
}

/**
 * Program — classifies a message and returns a protocol-defined code.
 *
 * Programs are pure classifiers with no side effects. A protocol ships its
 * own programs as a closed package — sub-output classification is handled
 * internally by the protocol, not by calling back into the rig.
 *
 * - `output`   — the [uri, payload] being classified
 * - `upstream` — the parent output (undefined at top level)
 * - `read`     — storage lookup (only confirmed state)
 */
export type Program<T = unknown> = (
  output: Output<T>,
  upstream: Output | undefined,
  read: ReadFn,
) => Promise<ProgramResult>;

/**
 * Code handler — what to do when a program returns a specific code.
 *
 * Handlers are pure transforms: they take the classified output and
 * return the `Output[]` they want the Rig to dispatch. The Rig owns
 * the wire — handlers never call broadcast directly.
 *
 * Common shapes:
 * - persist:     `return [out]`            (the simple "write this" case)
 * - decompose:   `return [envelope, ...payload.outputs, ...deletions]`
 * - conditional: `return existing.success ? [] : [out]`
 * - refuse:      `return []`
 *
 * - `out`    — the classified output `[uri, payload]`
 * - `result` — the `ProgramResult` that produced this code
 * - `read`   — storage lookup (confirmed state)
 */
export type CodeHandler = (
  out: Output,
  result: ProgramResult,
  read: ReadFn,
) => Promise<Output[]>;

/**
 * Result of a receive operation.
 * `error` remains a string for backward compatibility.
 * `errorDetail` provides structured error info for programmatic handling.
 */
export interface ReceiveResult {
  accepted: boolean;
  error?: string;
  errorDetail?: B3ndError;
}

/**
 * ProtocolReceive — the receive capability.
 *
 * `receive` is the unified entry point for all state changes. Each
 * output is `[uri, payload]` where `uri` is the canonical resource
 * identifier the payload is written under. Clients interpret the
 * payload per their role (storage clients persist, audit clients
 * append, forwarders forward). Returns one `ReceiveResult` per output.
 *
 * The return type is `PromiseLike` (not `Promise`) so implementations
 * can return richer await-targets — e.g. the Rig returns an
 * `OperationHandle` that is awaitable AND exposes per-route events.
 * Plain `Promise<ReceiveResult[]>` still satisfies the contract.
 */
export interface ProtocolReceive {
  receive(msgs: Output[]): PromiseLike<ReceiveResult[]>;
}

/**
 * ProtocolRead — the read capability.
 *
 * Locators are opaque to the framework: their grammar is a contract
 * between the caller and the executing client. Returns one `Output<T>`
 * per input locator, in input order — each `[inputLocator, payload]`,
 * so results are addressable positionally or by lookup.
 *
 * Payload semantics are entirely the client's concern. What "not
 * found" looks like, what listing shapes look like, what extension
 * functions return — all defined by the executing client and agreed
 * with its callers out-of-band.
 *
 * **Errors:** transport / programmer errors throw (network down, no
 * route accepts, grammar violations the client rejects). Anything else
 * — "not found", auth refusals — is encoded in the payload per the
 * client's convention.
 *
 * A rig that reads through several routes can opt to encode a route's
 * failure the same way: with `readFailure` (see `RigConfig`), a route
 * that throws or misses `readDeadlineMs` fills its own locators' slots
 * with payloads `readFailure` returns, in the caller's convention, and
 * the other routes' slots still hold their answers. Without it, a
 * route's failure throws for the whole batch.
 */
export interface ProtocolRead {
  read<T = unknown>(locators: string[]): Promise<Output<T>[]>;
}

/**
 * ProtocolObserve — the observe capability.
 *
 * Yields INV-style batches of uris that changed under any subscribed
 * pattern. The observer reads each uri to learn its current state.
 * Locators are matched against emitted uris as segment-globs — pure
 * string pattern matching, no grammar awareness. Each yield is a
 * non-empty `readonly string[]` of concrete uris that fired in this
 * batch. The `signal` controls lifecycle — abort to stop observing.
 *
 * @example
 * ```ts
 * const abort = new AbortController();
 * for await (const uris of client.observe(["mutable://market/**"], abort.signal)) {
 *   const outputs = await client.read(uris);
 *   for (const [uri, payload] of outputs) console.log(uri, payload);
 * }
 * ```
 */
export interface ProtocolObserve {
  observe(
    locators: string[],
    signal: AbortSignal,
  ): AsyncIterable<readonly string[]>;
}

/**
 * NodeStatus — the discoverability contract.
 *
 * `status()` is not a fourth capability; it is what makes something a
 * *node* rather than a bare receiving/reading/observing client. Its
 * `resources` payload is the standard discovery surface — identical
 * in-process and over the wire. Every wireable node implements it.
 *
 * Clients report health + capabilities; the rig aggregates and adds
 * schema.
 */
export interface NodeStatus {
  status(): Promise<StatusResult>;
}

/**
 * A discoverable node that receives. The capability every wireable
 * `receive:`-route member must satisfy: `receive` + `status`.
 *
 * **URIs vs locators.** A *uri* is the canonical identifier of a
 * resource — used for writes and emitted on observe so listeners learn
 * which resource changed. A *locator* is any addressing string a
 * caller passes to `read`/`observe`: a bare uri, a pattern with
 * wildcards, or a uri decorated with request-time directives. The
 * framework treats locators as opaque — it routes them by string
 * pattern matching and hands them to the executing client verbatim.
 */
export interface ProtocolReceiveNode extends ProtocolReceive, NodeStatus {}

/** A discoverable node that reads: `read` + `status`. */
export interface ProtocolReadNode extends ProtocolRead, NodeStatus {}

/** A discoverable node that observes: `observe` + `status`. */
export interface ProtocolObserveNode extends ProtocolObserve, NodeStatus {}

/**
 * ProtocolInterfaceNode (PIN) — the full node: all three capabilities
 * plus discoverability. The canonical interface implemented by clients
 * that serve every verb (Memory, HTTP, WebSocket, Postgres, IndexedDB,
 * the Rig itself, …), enabling recursive composition and uniform usage.
 *
 * Structurally identical to the pre-split interface — `{ receive, read,
 * observe, status }` — so it remains a drop-in for every existing
 * implementer and consumer.
 */
export interface ProtocolInterfaceNode
  extends ProtocolReceive, ProtocolRead, ProtocolObserve, NodeStatus {}

/**
 * Structured error codes for programmatic error handling.
 * Callers can switch on `error.code` without string parsing.
 */
export enum ErrorCode {
  // Auth errors
  UNAUTHORIZED = "UNAUTHORIZED",
  FORBIDDEN = "FORBIDDEN",
  // Validation errors
  INVALID_URI = "INVALID_URI",
  INVALID_SCHEMA = "INVALID_SCHEMA",
  INVALID_SEQUENCE = "INVALID_SEQUENCE",
  // State errors
  NOT_FOUND = "NOT_FOUND",
  CONFLICT = "CONFLICT",
  // Internal errors
  STORAGE_ERROR = "STORAGE_ERROR",
  INTERNAL_ERROR = "INTERNAL_ERROR",
}

/**
 * Structured error returned by protocol operations.
 */
export interface B3ndError {
  code: ErrorCode;
  message: string;
  uri?: string;
  details?: unknown;
}

/**
 * Convenience constructors for B3ndError
 */
export const Errors = {
  unauthorized: (uri: string, msg?: string): B3ndError => ({
    code: ErrorCode.UNAUTHORIZED,
    message: msg ?? "Unauthorized",
    uri,
  }),
  forbidden: (uri: string, msg?: string): B3ndError => ({
    code: ErrorCode.FORBIDDEN,
    message: msg ?? "Forbidden",
    uri,
  }),
  invalidUri: (uri: string, msg?: string): B3ndError => ({
    code: ErrorCode.INVALID_URI,
    message: msg ?? "Invalid URI",
    uri,
  }),
  invalidSchema: (uri: string, details?: unknown): B3ndError => ({
    code: ErrorCode.INVALID_SCHEMA,
    message: "Schema validation failed",
    uri,
    details,
  }),
  invalidSequence: (uri: string, msg?: string): B3ndError => ({
    code: ErrorCode.INVALID_SEQUENCE,
    message: msg ?? "Invalid sequence number",
    uri,
  }),
  notFound: (uri: string): B3ndError => ({
    code: ErrorCode.NOT_FOUND,
    message: `Not found: ${uri}`,
    uri,
  }),
  conflict: (uri: string, msg?: string): B3ndError => ({
    code: ErrorCode.CONFLICT,
    message: msg ?? "Conflict",
    uri,
  }),
  storageError: (msg: string, uri?: string): B3ndError => ({
    code: ErrorCode.STORAGE_ERROR,
    message: msg,
    uri,
  }),
  internal: (msg: string, uri?: string): B3ndError => ({
    code: ErrorCode.INTERNAL_ERROR,
    message: msg,
    uri,
  }),
};

/**
 * Error class for client operations
 * Preserves error context without hiding details
 */
export class ClientError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "ClientError";
  }
}

/**
 * Link value - just a string URI pointing to another resource
 */
export type LinkValue = string;

/**
 * Content-addressed data metadata (optional wrapper for hash:// data)
 */
export interface ContentData<T = unknown> {
  type?: string;
  encoding?: string;
  data: T;
}
