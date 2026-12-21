/**
 * @module
 * Route table — which connections of a route list accept a URI.
 *
 * Internal to the rig. A table answers what a scan of its list answers:
 * `first(uri)` is the first connection, in declaration order, whose
 * `accepts(uri)` is true; `all(uri)` is every such connection, in that
 * order. It answers without calling every `accepts`.
 *
 * ## What is indexed
 *
 * An `accepts` that `connection()` made answers "some pattern matches"
 * and nothing else, so its patterns can stand in for it. They go into a
 * trie keyed by segment: an edge per literal segment, one edge for `*`,
 * and at each node the patterns that end there or end there in `**`.
 * Walking a URI's segments down the trie reaches every pattern the URI
 * fits segment by segment, and each pattern's own matcher then decides.
 * The walk only prunes: a pattern it does not reach cannot match.
 *
 * Any other `accepts` — a connection built by hand, or one whose
 * `accepts` was replaced — is opaque. It is called whenever a scan
 * would have reached its place in the list, and in the same order.
 *
 * ## When
 *
 * A short list is scanned: a few matchers cost less than a walk. A
 * longer one is scanned until its scans have cost about what its index
 * costs to build, then indexed, so a rig that lives for one call pays
 * no more than a scan. Lists holding the same connections in the same
 * order share one index, across verbs and across rigs.
 */

import type { Connection } from "./connection.ts";
import type { Matcher } from "../match-pattern/match-pattern.ts";

/** A list with fewer indexable patterns than this is always scanned. */
const MIN_PATTERNS = 16;

/** Scans of the whole list that are paid for before the index is. */
const SCANS_BEFORE_INDEX = 8;

/** Lists kept per first connection, for lists that start alike. */
const LISTS_PER_HEAD = 4;

/** `RouteIndex` result: a connection it indexed no longer stands. */
const STALE = -1;

type Accepts = (uri: string) => boolean;
type List = readonly Connection<unknown>[];

// ── What `connection()` says about the `accepts` it makes ──

/**
 * The mark on an `accepts` function that `connection()` made: the
 * patterns it tests, which is all it does.
 *
 * The mark is a private field on the function itself, so it lives and
 * dies with the function, costs `connection()` nothing to leave, and
 * cannot be read, copied or forged from outside this module. (The base
 * class returns its argument, which makes `this` that argument, and
 * the field lands on it.)
 */
class Compiled extends (class {
  constructor(target: object) {
    return target;
  }
}) {
  #mark: Mark;

  constructor(accepts: object, mark: Mark) {
    super(accepts);
    this.#mark = mark;
  }

  static of(accepts: unknown): Mark | undefined {
    return typeof accepts === "function" && #mark in accepts
      ? (accepts as unknown as Compiled).#mark
      : undefined;
  }
}

interface Mark {
  readonly patterns: readonly string[];
  /** One matcher per pattern, in the same order. */
  readonly matchers: readonly Matcher[];
  /** The lists that start with this `accepts`, most recent first. */
  lists: Shared[] | null;
}

/**
 * Record that `accepts` answers "one of `patterns` matches" and nothing
 * else. Only `connection()` can say so: it compiled `matchers` from
 * `patterns` and closed `accepts` over them.
 */
export function markCompiled(
  accepts: Accepts,
  patterns: readonly string[],
  matchers: readonly Matcher[],
): void {
  new Compiled(accepts, { patterns, matchers, lists: null });
}

interface TrieNode {
  /** The literal segment of the only literal child, while it is the only one. */
  only: string | null;
  /** That child. */
  child: TrieNode | null;
  /** Children by literal segment, once there are several. */
  lit: Map<string, TrieNode> | null;
  /** Child for a `*` segment. */
  star: TrieNode | null;
  /** Entries whose pattern is the path to here, then `**`. */
  rest: number[] | null;
  /** Entries whose pattern is the path to here. */
  end: number[] | null;
}

const trieNode = (): TrieNode => ({
  only: null,
  child: null,
  lit: null,
  star: null,
  rest: null,
  end: null,
});

/** The child of `node` for a literal segment, made if it is not there. */
function literalChild(node: TrieNode, segment: string): TrieNode {
  if (node.lit !== null) {
    let child = node.lit.get(segment);
    if (child === undefined) node.lit.set(segment, child = trieNode());
    return child;
  }
  if (node.child === null) {
    node.only = segment;
    return node.child = trieNode();
  }
  if (node.only === segment) return node.child;
  // A second literal child: from here on they are looked up by segment.
  const child = trieNode();
  node.lit = new Map([[node.only!, node.child], [segment, child]]);
  node.only = node.child = null;
  return child;
}

/**
 * The index of one list. An entry is one pattern of one indexed
 * connection; entries are numbered in list order, so every entry list
 * ascends by connection.
 */
class RouteIndex {
  private readonly root = trieNode();
  /** Entries the trie cannot place. Always tested. */
  private readonly loose: number[] = [];
  /** Entry → place of its connection in the list. */
  private readonly ords: number[] = [];
  /** Entry → matcher of its pattern. */
  private readonly tests: Matcher[] = [];
  /** Place → the `accepts` its entries stand in for; none when opaque. */
  private readonly stock: (Accepts | undefined)[] = [];
  /** Places of the connections that are called, ascending. */
  private readonly opaque: number[] = [];

  constructor(private readonly conns: List) {
    for (let ord = 0; ord < conns.length; ord++) {
      const accepts = acceptsOf(conns[ord]);
      const known = Compiled.of(accepts);
      if (known === undefined) {
        this.stock.push(undefined);
        this.opaque.push(ord);
        continue;
      }
      this.stock.push(accepts as Accepts);
      for (let i = 0; i < known.patterns.length; i++) {
        this.place(known.patterns[i], this.ords.length);
        this.ords.push(ord);
        this.tests.push(known.matchers[i]);
      }
    }
  }

  /**
   * File an entry under its pattern's segments. This reads the grammar
   * of `match-pattern.ts`: `*` and `**` are whole segments, `**` comes
   * last, every other segment is literal. A change there belongs here.
   */
  private place(pattern: string, entry: number): void {
    // The pattern compiler marks wildcards with NUL-delimited tokens, so
    // a pattern that spells one out is not what its segments say.
    if (pattern.includes("\x00")) {
      this.loose.push(entry);
      return;
    }
    let node = this.root;
    for (const segment of pattern.split("/")) {
      if (segment === "**") {
        // Most lists hold one entry; `[entry]` is sized for one.
        if (node.rest === null) node.rest = [entry];
        else node.rest.push(entry);
        return;
      }
      if (segment === "*") {
        node = node.star ??= trieNode();
        continue;
      }
      node = literalChild(node, segment);
    }
    if (node.end === null) node.end = [entry];
    else node.end.push(entry);
  }

  /** Whether every indexed connection still has the `accepts` indexed. */
  stands(): boolean {
    const { conns, stock } = this;
    for (let ord = 0; ord < stock.length; ord++) {
      if (stock[ord] !== undefined && conns[ord].accepts !== stock[ord]) {
        return false;
      }
    }
    return true;
  }

  /** Place of the first accepting connection; `conns.length` for none. */
  first(uri: string): number {
    const best = this.walk(uri, this.conns.length, null);
    if (best === STALE) return STALE;
    const { conns, opaque } = this;
    for (let k = 0; k < opaque.length; k++) {
      const ord = opaque[k];
      if (ord >= best) break;
      if (conns[ord].accepts(uri)) return ord;
    }
    return best;
  }

  /** Every accepting connection, in list order; `null` if stale. */
  all(uri: string): Connection<unknown>[] | null {
    const hits: number[] = [];
    if (this.walk(uri, Infinity, hits) === STALE) return null;
    ascend(hits);
    const { conns, opaque } = this;
    let places = hits;
    if (opaque.length > 0) {
      places = [];
      let h = 0;
      for (let k = 0; k < opaque.length; k++) {
        const ord = opaque[k];
        while (h < hits.length && hits[h] < ord) places.push(hits[h++]);
        if (conns[ord].accepts(uri)) places.push(ord);
      }
      while (h < hits.length) places.push(hits[h++]);
    }
    // Each place gives way to the connection at it, in the same array.
    const found = places as unknown[];
    for (let i = 0; i < found.length; i++) found[i] = conns[places[i]];
    return found as Connection<unknown>[];
  }

  /**
   * Test the entries `uri` reaches. With `into`, every accepting place
   * is pushed (unordered, repeats possible). Without, the lowest
   * accepting place below `best` is returned, or `best`.
   *
   * After each list: a result of `STALE` ends the walk, and so does
   * place 0, which nothing can come before.
   */
  private walk(uri: string, best: number, into: number[] | null): number {
    if (this.loose.length > 0) {
      best = this.take(this.loose, uri, best, into);
      if (best <= 0) return best;
    }
    let node = this.root;
    // Where the segment that `node`'s children are keyed by begins.
    let start = 0;
    let forkNodes: TrieNode[] | null = null;
    let forkStarts: number[] | null = null;
    for (;;) {
      if (node.rest !== null) {
        best = this.take(node.rest, uri, best, into);
        if (best <= 0) return best;
      }
      const slash = uri.indexOf("/", start);
      const end = slash < 0 ? uri.length : slash;
      // A node with one literal child compares in place; only a node
      // with several has to cut the segment out to look it up.
      const lit = node.lit !== null
        ? node.lit.get(uri.slice(start, end))
        : node.child !== null && end - start === node.only!.length &&
            uri.startsWith(node.only!, start)
        ? node.child
        : undefined;
      // `*` is one non-empty segment.
      const star = end > start ? node.star : null;
      if (slash < 0) {
        // The URI's last segment: only a pattern that ends here fits.
        if (lit !== undefined && lit.end !== null) {
          best = this.take(lit.end, uri, best, into);
          if (best <= 0) return best;
        }
        if (star !== null && star.end !== null) {
          best = this.take(star.end, uri, best, into);
          if (best <= 0) return best;
        }
      } else if (lit !== undefined) {
        if (star !== null) {
          (forkNodes ??= []).push(star);
          (forkStarts ??= []).push(slash + 1);
        }
        node = lit;
        start = slash + 1;
        continue;
      } else if (star !== null) {
        node = star;
        start = slash + 1;
        continue;
      }
      if (forkNodes === null || forkNodes.length === 0) return best;
      node = forkNodes.pop()!;
      start = forkStarts!.pop()!;
    }
  }

  private take(
    entries: number[],
    uri: string,
    best: number,
    into: number[] | null,
  ): number {
    const { conns, ords, stock, tests } = this;
    if (into !== null) {
      for (let k = 0; k < entries.length; k++) {
        const entry = entries[k];
        const ord = ords[entry];
        if (conns[ord].accepts !== stock[ord]) return STALE;
        if (tests[entry](uri)) into.push(ord);
      }
      return best;
    }
    for (let k = 0; k < entries.length; k++) {
      const entry = entries[k];
      const ord = ords[entry];
      // Entries ascend by place: none past here can come before `best`.
      if (ord >= best) break;
      if (conns[ord].accepts !== stock[ord]) return STALE;
      if (tests[entry](uri)) return ord;
    }
    return best;
  }
}

/** Sort ascending and drop repeats, in place. Most lists already are. */
function ascend(places: number[]): void {
  let sorted = true;
  for (let i = 1; i < places.length && sorted; i++) {
    sorted = places[i - 1] < places[i];
  }
  if (sorted) return;
  places.sort((a, b) => a - b);
  let kept = 1;
  for (let i = 1; i < places.length; i++) {
    if (places[i] !== places[kept - 1]) places[kept++] = places[i];
  }
  places.length = kept;
}

/** `conn.accepts`, without throwing on a list slot that holds no object. */
function acceptsOf(conn: unknown): unknown {
  return conn == null ? undefined : (conn as { accepts?: unknown }).accepts;
}

/** Whether `conns` declare enough indexable patterns to be worth an index. */
function worthIndexing(conns: List): boolean {
  let patterns = 0;
  for (let i = 0; i < conns.length && patterns < MIN_PATTERNS; i++) {
    patterns += Compiled.of(acceptsOf(conns[i]))?.patterns.length ?? 0;
  }
  return patterns >= MIN_PATTERNS;
}

/** What the tables over one sequence of connections share. */
class Shared {
  index: RouteIndex | null = null;
  /** Connections that scans may still ask before the list is weighed. */
  private owed: number;

  constructor(readonly conns: List) {
    this.owed = SCANS_BEFORE_INDEX * conns.length;
  }

  /** Whether `conns` is this sequence. */
  serves(conns: List): boolean {
    const mine = this.conns;
    if (mine === conns) return true;
    if (mine.length !== conns.length) return false;
    for (let i = 0; i < mine.length; i++) {
      if (mine[i] !== conns[i]) return false;
    }
    return true;
  }

  /** Account for a scan that asked `asked` connections. */
  scanned(asked: number): void {
    if (this.index !== null || (this.owed -= asked) > 0) return;
    // The scans have paid for an index. Weigh the list, once: index it
    // if there is enough to index, keep scanning it if not.
    this.owed = Infinity;
    if (worthIndexing(this.conns)) this.reindex();
  }

  reindex(): void {
    this.index = new RouteIndex(this.conns);
  }
}

/**
 * The shared state for `conns`. It hangs off the mark of the list's
 * first connection, so a list is found again by any table made over the
 * same connections, and is let go when that connection is.
 */
function sharedFor(conns: List): Shared {
  const head = Compiled.of(acceptsOf(conns[0]));
  if (head === undefined) return new Shared(conns);
  const lists = head.lists;
  if (lists === null) {
    const shared = new Shared(conns);
    head.lists = [shared];
    return shared;
  }
  for (let i = 0; i < lists.length; i++) {
    const shared = lists[i];
    if (!shared.serves(conns)) continue;
    if (shared.index !== null && !shared.index.stands()) shared.reindex();
    return shared;
  }
  const shared = new Shared(conns);
  if (lists.unshift(shared) > LISTS_PER_HEAD) lists.pop();
  return shared;
}

/**
 * Resolves URIs against one route list.
 *
 * The list is taken as it is when the table is made: a frozen list is
 * used directly, any other is copied.
 */
export class RouteTable<T> {
  readonly connections: readonly Connection<T>[];
  private shared: Shared | null = null;

  constructor(connections: readonly Connection<T>[]) {
    this.connections = Object.isFrozen(connections)
      ? connections
      : Object.freeze([...connections]);
  }

  /** The first connection, in list order, that accepts `uri`. */
  first(uri: string): Connection<T> | undefined {
    const conns = this.connections;
    const shared = this.shared ??= sharedFor(conns);
    if (shared.index !== null && typeof uri === "string") {
      const ord = shared.index.first(uri);
      if (ord !== STALE) return conns[ord];
      shared.reindex();
    }
    let hit: Connection<T> | undefined;
    let asked = 0;
    while (asked < conns.length) {
      const conn = conns[asked++];
      if (conn.accepts(uri)) {
        hit = conn;
        break;
      }
    }
    shared.scanned(asked);
    return hit;
  }

  /** Every connection that accepts `uri`, in list order. */
  all(uri: string): Connection<T>[] {
    const conns = this.connections;
    const shared = this.shared ??= sharedFor(conns);
    if (shared.index !== null && typeof uri === "string") {
      const found = shared.index.all(uri);
      if (found !== null) return found as Connection<T>[];
      shared.reindex();
    }
    const hits: Connection<T>[] = [];
    for (let i = 0; i < conns.length; i++) {
      if (conns[i].accepts(uri)) hits.push(conns[i]);
    }
    shared.scanned(conns.length);
    return hits;
  }

  /** Whether resolution goes through an index rather than a scan. */
  get indexed(): boolean {
    return (this.shared ??= sharedFor(this.connections)).index !== null;
  }

  /** Build the index now, whatever the list's size or history. */
  index(): this {
    const shared = this.shared ??= sharedFor(this.connections);
    if (shared.index === null) shared.reindex();
    return this;
  }
}
