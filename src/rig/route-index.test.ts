/**
 * Tests for the route table — the rig's answer to "which connections
 * accept this URI".
 *
 * Contract: an indexed table answers exactly what a scan of the list
 * answers.
 *  - `first(uri)` is `list.find((c) => c.accepts(uri))`.
 *  - `all(uri)` is `list.filter((c) => c.accepts(uri))`, same order.
 *  - A connection the table cannot index (built by hand, or with its
 *    `accepts` replaced) is called when a scan would call it, in the
 *    same order, and not otherwise.
 *  - A rig routing through an index behaves, call for call and event
 *    for event, as a rig that scans.
 *
 * The property tests draw from a seeded generator, so a failure names
 * a case that fails again.
 */

import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import { Rig } from "./rig.ts";
import { type Connection, connection } from "./connection.ts";
import { RouteTable } from "./route-index.ts";
import { compilePattern } from "../match-pattern/match-pattern.ts";
import { RecordingClient } from "../testing/recording-client.ts";
import type { Output } from "../types/types.ts";

// ── generators ───────────────────────────────────────────────────────────────

/** mulberry32 — small, seeded, good enough to spread test cases. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)];
  return { next, int, pick };
}
type Rng = ReturnType<typeof random>;

/** Segments chosen to collide often and to poke at the matcher's edges. */
const PLAIN = ["mutable:", "hash:", "", "app", "org-1", "org-2", "users", "a"];
const ODD = [
  "a.b",
  "x+y",
  "(z)",
  "rec$",
  "[k]",
  "^",
  "é",
  "line\nbreak",
  // A line separator: `.` in a compiled pattern does not match it.
  "\u2028",
  // What the pattern compiler writes in place of `*` and `**`.
  "\x00ONE\x00",
  "\x00REST\x00",
  "x\x00y",
];

function segment(rng: Rng): string {
  return rng.next() < 0.85 ? rng.pick(PLAIN) : rng.pick(ODD);
}

function pattern(rng: Rng): string {
  for (;;) {
    const parts: string[] = [];
    const length = rng.int(6);
    for (let i = 0; i < length; i++) {
      parts.push(rng.next() < 0.25 ? "*" : segment(rng));
    }
    if (rng.next() < 0.5) parts.push("**");
    const candidate = parts.join("/");
    try {
      compilePattern(candidate);
      return candidate;
    } catch {
      // Not in the grammar (a `:param` segment); draw again.
    }
  }
}

/** A URI near `pattern`: often a match, often one edit away from one. */
function uriNear(rng: Rng, pattern: string): string {
  const parts = pattern.split("/").flatMap((part) => {
    if (part === "*") return [rng.next() < 0.9 ? segment(rng) || "s" : ""];
    if (part !== "**") return [part];
    return Array.from({ length: rng.int(4) }, () => segment(rng));
  });
  const edit = rng.int(8);
  if (edit === 0) parts.pop();
  if (edit === 1) parts.push("");
  if (edit === 2) parts.push(segment(rng));
  if (edit === 3 && parts.length > 0) parts[rng.int(parts.length)] = "other";
  if (edit === 4) parts.unshift(segment(rng));
  return parts.join("/");
}

function uris(rng: Rng, patterns: readonly string[], count: number): string[] {
  const out = ["", "/", "**", "*", "mutable://app/org-1"];
  while (out.length < count) {
    out.push(
      patterns.length > 0 && rng.next() < 0.8
        ? uriNear(rng, rng.pick(patterns))
        // Locators are opaque: a URI may spell out wildcards itself.
        : Array.from(
          { length: rng.int(6) },
          () => rng.next() < 0.1 ? rng.pick(["*", "**"]) : segment(rng),
        ).join("/"),
    );
  }
  return out;
}

const client = new RecordingClient();

type Drawn = {
  list: Connection[];
  patterns: string[];
  /** Places, in call order, of the opaque connections that were asked. */
  asked: number[];
};

/** A list mixing every kind of connection a rig can be handed. */
function drawList(rng: Rng, length: number): Drawn {
  const list: Connection[] = [];
  const patterns: string[] = [];
  const asked: number[] = [];
  const draw = () => {
    const own = Array.from({ length: rng.int(4) }, () => pattern(rng));
    patterns.push(...own);
    return own;
  };
  for (let place = 0; place < length; place++) {
    const kind = rng.next();
    const made = connection(client, draw());
    if (kind < 0.6) {
      list.push(made);
    } else if (kind < 0.7) {
      // A copy keeps the `accepts` that `connection()` made.
      list.push({ ...made, id: `copy-${place}` });
    } else if (kind < 0.8 && place > 0) {
      // The same connection, listed twice.
      list.push(list[rng.int(place)]);
    } else if (kind < 0.9) {
      // Built by hand: the table can only call it.
      const inner = made.accepts;
      list.push({
        id: `hand-${place}`,
        client,
        patterns: made.patterns,
        accepts: (uri) => (asked.push(place), inner(uri)),
      });
    } else {
      // Made by `connection()`, then given another `accepts`.
      const inner = connection(client, draw()).accepts;
      made.accepts = (uri) => (asked.push(place), inner(uri));
      list.push(made);
    }
  }
  return { list, patterns, asked };
}

/** What the rig did before it had a table: scan. */
const scan = {
  first: (list: Connection[], uri: string) => list.find((c) => c.accepts(uri)),
  all: (list: Connection[], uri: string) => list.filter((c) => c.accepts(uri)),
};

function assertSameConnections(
  actual: readonly unknown[],
  expected: readonly unknown[],
  context: string,
) {
  assertEquals(actual.length, expected.length, context);
  actual.forEach((conn, i) => assertStrictEquals(conn, expected[i], context));
}

/** What `run` returns, or the name of what it throws. */
function outcome(run: () => unknown): unknown {
  try {
    return run();
  } catch (err) {
    return (err as Error).constructor.name;
  }
}

/** Check one table against a scan of the same list, for every URI. */
function assertResolvesAsScan(
  table: RouteTable<unknown>,
  { list, asked }: Drawn,
  candidates: string[],
  context: string,
) {
  for (const uri of candidates) {
    const where = `${context} uri=${JSON.stringify(uri)}`;

    asked.length = 0;
    const expectedFirst = scan.first(list, uri);
    const askedByScan = [...asked];
    asked.length = 0;
    assertStrictEquals(table.first(uri), expectedFirst, `first ${where}`);
    assertEquals(asked, askedByScan, `first asks ${where}`);

    asked.length = 0;
    const expectedAll = scan.all(list, uri);
    const allAskedByScan = [...asked];
    asked.length = 0;
    assertSameConnections(table.all(uri), expectedAll, `all ${where}`);
    assertEquals(asked, allAskedByScan, `all asks ${where}`);
  }
}

// ── property: index ≡ scan ───────────────────────────────────────────────────

Deno.test("RouteTable - an indexed list resolves as a scan of it does", () => {
  let matched = 0;
  let resolved = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const rng = random(seed);
    const drawn = drawList(rng, rng.int(40));
    const table = new RouteTable(drawn.list).index();
    assert(table.indexed);
    const candidates = uris(rng, drawn.patterns, 60);
    assertResolvesAsScan(table, drawn, candidates, `seed=${seed}`);
    for (const uri of candidates) {
      resolved++;
      if (scan.first(drawn.list, uri)) matched++;
    }
  }
  // The generator has to produce both outcomes for the test to mean much.
  assert(matched > resolved * 0.2, `only ${matched}/${resolved} matched`);
  assert(matched < resolved * 0.95, `${matched}/${resolved} matched`);
});

Deno.test("RouteTable - resolves as a scan before, while and after indexing", () => {
  for (let seed = 1; seed <= 60; seed++) {
    const rng = random(1000 + seed);
    const drawn = drawList(rng, 10 + rng.int(40));
    const table = new RouteTable(drawn.list);
    const candidates = uris(rng, drawn.patterns, 40);
    // Not forced: the table moves from scanning to its index on its own.
    for (let round = 0; round < 4; round++) {
      assertResolvesAsScan(table, drawn, candidates, `seed=${seed} #${round}`);
    }
  }
});

Deno.test("RouteTable - many connections, overlapping patterns, order kept", () => {
  const list: Connection[] = [];
  for (let i = 0; i < 300; i++) {
    list.push(connection(client, [`mutable://app/org-${i}/**`]));
    if (i % 50 === 0) list.push(connection(client, ["mutable://app/**"]));
    if (i % 75 === 0) list.push(connection(client, ["**"]));
    if (i % 60 === 0) list.push(connection(client, ["mutable://*/org-7/**"]));
    if (i % 90 === 0) {
      list.push(connection(client, [
        "mutable://app/org-7/users/*",
        "mutable://app/org-7/**",
        `mutable://app/org-${i}`,
      ]));
    }
  }
  const table = new RouteTable(list).index();
  for (
    const uri of [
      "mutable://app/org-7/users/alice",
      "mutable://app/org-7/users/alice/posts/1",
      "mutable://app/org-7/",
      "mutable://app/org-7",
      "mutable://app/org-299/x",
      "mutable://app/org-90",
      "mutable://other/org-7/x",
      "hash://sha256/abc",
      "mutable://app/",
      "mutable://app",
      "",
    ]
  ) {
    assertStrictEquals(table.first(uri), scan.first(list, uri), uri);
    assertSameConnections(table.all(uri), scan.all(list, uri), uri);
  }
  // Declaration order, not specificity: the wider pattern listed
  // earlier wins over the tenant's own.
  assertStrictEquals(table.first("mutable://app/org-250/x"), list[1]);
  // org-7's own, 6 × `mutable://app/**`, 4 × `**`, 5 × `mutable://*/org-7/**`
  // and the 4 that claim org-7 twice over — each once, in list order.
  const places = table.all("mutable://app/org-7/users/alice")
    .map((conn) => list.indexOf(conn));
  assertEquals(places.length, 20);
  assertEquals(places, [...places].sort((a, b) => a - b));
});

// ── when a list is indexed ───────────────────────────────────────────────────

Deno.test("RouteTable - a short list is scanned, never indexed", () => {
  const list = [
    connection(client, ["mutable://**", "hash://**"]),
    connection(client, ["local://**"]),
  ];
  const table = new RouteTable(list);
  for (let i = 0; i < 1000; i++) table.first("local://x");
  assertEquals(table.indexed, false);
  assertStrictEquals(table.first("local://x"), list[1]);
});

Deno.test("RouteTable - a long list with too little to index stays scanned", () => {
  // Twenty connections, but only three patterns the table can see into.
  const list: Connection[] = Array.from({ length: 20 }, (_, i) => ({
    id: `hand-${i}`,
    client,
    patterns: [`mutable://app/org-${i}/**`],
    accepts: (uri) => uri.startsWith(`mutable://app/org-${i}/`),
  }));
  list.push(connection(client, ["mutable://**", "hash://**", "local://**"]));
  const table = new RouteTable(list);
  for (let i = 0; i < 1000; i++) table.all("local://x");
  assertEquals(table.indexed, false);
  assertSameConnections(table.all("mutable://app/org-7/x"), [
    list[7],
    list[20],
  ], "");
});

Deno.test("RouteTable - one connection with many patterns is indexed too", () => {
  const patterns = Array.from(
    { length: 40 },
    (_, i) => `mutable://app/org-${i}/**`,
  );
  const list = [connection(client, patterns)];
  const table = new RouteTable(list);
  for (let i = 0; i < 20; i++) table.first("mutable://app/org-39/x");
  assertEquals(table.indexed, true);
  assertStrictEquals(table.first("mutable://app/org-39/x"), list[0]);
  assertEquals(table.first("mutable://app/org-40/x"), undefined);
  // A later table over the same connection finds the index waiting.
  assertEquals(new RouteTable([...list]).indexed, true);
});

Deno.test("RouteTable - a long list is indexed once its scans have paid for it", () => {
  const list = Array.from(
    { length: 200 },
    (_, i) => connection(client, [`mutable://app/org-${i}/**`]),
  );
  const table = new RouteTable(list);
  table.all("mutable://app/org-3/x");
  assertEquals(table.indexed, false, "one scan does not buy an index");
  for (let i = 0; i < 20; i++) table.all("mutable://app/org-3/x");
  assertEquals(table.indexed, true);
});

Deno.test("RouteTable - an indexed lookup asks only the connections a URI reaches", () => {
  let reads = 0;
  const list = Array.from({ length: 1000 }, (_, i) => {
    const conn = connection(client, [`mutable://app/org-${i}/*/records/**`]);
    const accepts = conn.accepts;
    // Count every time anything looks at this connection's `accepts`.
    Object.defineProperty(conn, "accepts", {
      get: () => (reads++, accepts),
    });
    return conn;
  });
  const table = new RouteTable(list).index();
  reads = 0;
  assertStrictEquals(
    table.first("mutable://app/org-777/users/records/r-1"),
    list[777],
  );
  assertEquals(table.all("mutable://app/org-778/users/records/r-1"), [
    list[778],
  ]);
  assert(reads <= 4, `looked at ${reads} of 1000 connections`);

  // A connection that changes costs one scan, then the index is back —
  // for the URIs that reach the changed connection too.
  const changed = (place: number) => `mutable://app/org-${place}/x/records/r`;
  Object.defineProperty(list[5], "accepts", { value: () => false });
  assertEquals(table.all(changed(5)), []);
  reads = 0;
  assertEquals(table.all(changed(5)), []);
  assertEquals(table.all(changed(779)), [list[779]]);
  assert(reads <= 4, `looked at ${reads} of 1000 connections`);

  Object.defineProperty(list[6], "accepts", { value: () => false });
  assertEquals(table.first(changed(6)), undefined);
  reads = 0;
  assertEquals(table.first(changed(6)), undefined);
  assertStrictEquals(table.first(changed(780)), list[780]);
  assert(reads <= 4, `looked at ${reads} of 1000 connections`);
});

// ── connections that change, lists that are rebuilt ──────────────────────────

Deno.test("RouteTable - a hand-built connection is asked on every resolution", () => {
  let open = false;
  const gate: Connection = {
    id: "gate",
    client,
    patterns: [],
    accepts: () => open,
  };
  const list = [
    ...Array.from(
      { length: 50 },
      (_, i) => connection(client, [`mutable://app/org-${i}/**`]),
    ),
    gate,
  ];
  const table = new RouteTable(list).index();
  assertEquals(table.first("elsewhere://x"), undefined);
  open = true;
  assertStrictEquals(table.first("elsewhere://x"), gate);
  assertSameConnections(
    table.all("mutable://app/org-3/x"),
    [list[3], gate],
    "",
  );
  open = false;
  assertSameConnections(table.all("mutable://app/org-3/x"), [list[3]], "");
});

Deno.test("RouteTable - an `accepts` replaced before indexing is the one asked", () => {
  const list = Array.from(
    { length: 50 },
    (_, i) => connection(client, [`mutable://app/org-${i}/**`]),
  );
  list[10].accepts = (uri) => uri.startsWith("elsewhere://");
  const table = new RouteTable(list).index();
  assertStrictEquals(table.first("elsewhere://x"), list[10]);
  assertEquals(table.first("mutable://app/org-10/x"), undefined);
});

Deno.test("RouteTable - an `accepts` replaced after indexing is noticed where its patterns reach", () => {
  const list = Array.from(
    { length: 50 },
    (_, i) => connection(client, [`mutable://app/org-${i}/**`]),
  );
  const table = new RouteTable(list).index();
  assertStrictEquals(table.first("mutable://app/org-10/x"), list[10]);

  list[10].accepts = (uri) => uri.startsWith("elsewhere://");
  // The first URI to reach one of its patterns finds it changed …
  assertEquals(table.first("mutable://app/org-10/x"), undefined);
  // … and from then on it is asked like any hand-built connection.
  assertStrictEquals(table.first("elsewhere://x"), list[10]);
  assertSameConnections(table.all("elsewhere://x"), [list[10]], "");
  assertStrictEquals(table.first("mutable://app/org-11/x"), list[11]);
});

Deno.test("RouteTable - a new table over a changed connection starts from what it is now", () => {
  const list = Array.from(
    { length: 50 },
    (_, i) => connection(client, [`mutable://app/org-${i}/**`]),
  );
  new RouteTable(list).index();
  list[10].accepts = (uri) => uri.startsWith("elsewhere://");
  // Same connections, new table — as a rig built later would hold.
  const later = new RouteTable([...list]);
  assert(later.indexed, "the index is shared");
  assertStrictEquals(later.first("elsewhere://x"), list[10]);
  assertEquals(later.first("mutable://app/org-10/x"), undefined);
});

Deno.test("RouteTable - lists that start alike but differ do not share an answer", () => {
  const head = connection(client, ["mutable://shared/**"]);
  const orgs = Array.from(
    { length: 40 },
    (_, i) => connection(client, [`mutable://app/org-${i}/**`]),
  );
  const wide = connection(client, ["mutable://app/**"]);
  // Same first connection, same length, different members or order —
  // and more of them than are kept per first connection.
  const lists = Array.from({ length: 8 }, (_, k) => {
    const list = [head, ...orgs];
    if (k % 2 === 0) list[1 + k] = wide;
    else list.splice(1, 0, ...list.splice(1 + k, 1));
    return list;
  });
  const probes = [
    ...orgs.slice(0, 10).map((_, i) => `mutable://app/org-${i}/x`),
    "mutable://shared/x",
    "x",
  ];
  const tables = lists.map((list) => new RouteTable(list).index());
  for (let round = 0; round < 2; round++) {
    tables.forEach((table, k) => {
      for (const uri of probes) {
        assertStrictEquals(table.first(uri), scan.first(lists[k], uri));
        assertSameConnections(table.all(uri), scan.all(lists[k], uri), uri);
      }
    });
    // Tables made later, as rebuilt rigs would make them.
    lists.forEach((list, k) => {
      const later = new RouteTable([...list]);
      for (const uri of probes) {
        assertStrictEquals(later.first(uri), scan.first(lists[k], uri));
      }
    });
  }
  assertStrictEquals(tables[0].first("mutable://app/org-0/x"), wide);
  assertStrictEquals(tables[1].first("mutable://app/org-0/x"), orgs[0]);
});

Deno.test("RouteTable - takes the list as it was when the table was made", () => {
  const list = Array.from(
    { length: 30 },
    (_, i) => connection(client, [`mutable://app/org-${i}/**`]),
  );
  const table = new RouteTable(list).index();
  const dropped = list.pop()!;
  assertStrictEquals(table.first("mutable://app/org-29/x"), dropped);
});

Deno.test("RouteTable - a slot that holds no connection fails where a scan fails", () => {
  const conns = Array.from(
    { length: 30 },
    (_, i) => connection(client, [`mutable://app/org-${i}/**`]),
  );
  for (const slot of [0, 15, 29]) {
    const list: Connection[] = [...conns];
    list[slot] = undefined as unknown as Connection;
    for (const table of [new RouteTable(list), new RouteTable(list).index()]) {
      for (const uri of ["mutable://app/org-3/x", "mutable://app/org-20/x"]) {
        assertEquals(
          outcome(() => table.first(uri)),
          outcome(() => scan.first(list, uri)),
          `first slot=${slot} ${uri}`,
        );
        assertEquals(outcome(() => table.all(uri)), "TypeError");
      }
    }
  }
});

Deno.test("RouteTable - a value that is not a string resolves as a scan resolves it", () => {
  const list = [
    ...Array.from(
      { length: 30 },
      (_, i) => connection(client, [`mutable://app/org-${i}/*`]),
    ),
    connection(client, ["undefined", "mutable://app/org-5/x"]),
  ];
  const table = new RouteTable(list).index();
  const stringish = { toString: () => "mutable://app/org-5/x" };
  for (const value of [undefined, null, 7, stringish, ["mutable:"]]) {
    const uri = value as unknown as string;
    assertEquals(
      outcome(() => table.first(uri)),
      outcome(() => scan.first(list, uri)),
    );
    assertEquals(
      outcome(() => table.all(uri)),
      outcome(() => scan.all(list, uri)),
    );
  }
});

// ── a rig that routes through an index ───────────────────────────────────────
//
// Two checks per verb, over lists long enough to be indexed:
//  - against the rule: which node is called with what, in what order,
//    worked out here by scanning the list;
//  - against a scanning rig: results, events and errors are the same
//    as those of a rig whose connections the table cannot index.

const ROUTED = ["mutable:", "", "app", "org-1", "org-2", "org-3", "users", "x"];

/** Patterns and URIs over a small tenant-shaped vocabulary. */
function routedPattern(rng: Rng): string {
  const parts = ["mutable:", "", "app"];
  if (rng.next() < 0.1) parts[0] = "*";
  if (rng.next() < 0.8) parts.push(rng.pick(["org-1", "org-2", "org-3", "*"]));
  if (rng.next() < 0.3) parts.push(rng.pick(["users", "*"]));
  if (rng.next() < 0.8) parts.push("**");
  return parts.join("/");
}

function routedUri(rng: Rng): string {
  return [
    ...["mutable:", "", rng.next() < 0.9 ? "app" : "other"],
    ...Array.from({ length: rng.int(4) }, () => rng.pick(ROUTED)),
  ].join("/");
}

type Verb = "read" | "receive" | "observe";
/** A node call: the verb, the node's place in the list, what it got. */
type Call = [verb: Verb, place: number, sent: unknown[]];
const SIDES = ["indexed", "scanned"] as const;

/**
 * Two rigs over the same patterns. `indexed` holds what `connection()`
 * returns; `scanned` holds the same connections behind an `accepts` the
 * table cannot see into, so it is scanned as every rig was before.
 */
function rigPair(rng: Rng, verb: Verb) {
  const length = 20 + rng.int(40);
  const calls: Record<typeof SIDES[number], Call[]> = {
    indexed: [],
    scanned: [],
  };
  const lists: Record<typeof SIDES[number], Connection[]> = {
    indexed: [],
    scanned: [],
  };
  for (let place = 0; place < length; place++) {
    const patterns = Array.from(
      { length: 1 + rng.int(2) },
      () => routedPattern(rng),
    );
    const refuses = rng.next() < 0.1;
    const throws = rng.next() < 0.05;
    for (const side of SIDES) {
      const node = new RecordingClient({
        read: (urls) => {
          calls[side].push(["read", place, urls]);
          if (throws) throw new Error(`node ${place} is down`);
          return urls.map((url): Output => [url, place]);
        },
        receive: (msgs) => {
          calls[side].push(["receive", place, msgs]);
          if (throws) throw new Error(`node ${place} is down`);
          return msgs.map(() =>
            refuses ? { accepted: false, error: "refused" } : { accepted: true }
          );
        },
        observe: (urls) => {
          calls[side].push(["observe", place, urls]);
          return (async function* () {})();
        },
      });
      const made = connection(node, patterns, { id: `conn-at-${place}` });
      lists[side].push(
        side === "indexed"
          ? made
          : { ...made, accepts: (uri) => made.accepts(uri) },
      );
    }
  }
  // The rig's own table over these connections shares this index.
  assert(new RouteTable(lists.indexed).index().indexed);
  const rigs = {
    indexed: new Rig({ routes: { [verb]: lists.indexed } }),
    scanned: new Rig({ routes: { [verb]: lists.scanned } }),
  };
  const stillScanned = () => !new RouteTable(lists.scanned).indexed;
  return { rigs, calls, list: lists.indexed, stillScanned };
}

/**
 * The node calls the routing rule asks for: each item goes to the
 * connections `route` picks for its URI, and a connection is called
 * once, with its items in input order, connections in the order the
 * batch first reaches them.
 */
function callsByRule<Item>(
  verb: Verb,
  list: Connection[],
  items: Item[],
  uriOf: (item: Item) => string,
  route: (uri: string) => Connection[],
): Call[] {
  const batches = new Map<Connection, Item[]>();
  for (const item of items) {
    for (const conn of route(uriOf(item))) {
      batches.set(conn, [...(batches.get(conn) ?? []), item]);
    }
  }
  return [...batches].map(([conn, sent]) => [verb, list.indexOf(conn), sent]);
}

Deno.test("Rig read() - over an indexed list, each url goes to the first connection that accepts it", async () => {
  for (let seed = 1; seed <= 60; seed++) {
    const rng = random(2000 + seed);
    const { rigs, calls, list, stillScanned } = rigPair(rng, "read");
    const urls = Array.from({ length: 1 + rng.int(12) }, () => routedUri(rng));
    const seen: Record<string, unknown[]> = { indexed: [], scanned: [] };
    const got: Record<string, unknown> = {};
    for (const side of SIDES) {
      const rig = rigs[side];
      rig.on("read:success", (e) => void seen[side].push(["ok", e.uri]));
      rig.on("read:error", (e) => void seen[side].push([e.uri, e.error]));
      got[side] = await rig.read(urls).catch((err) => err.message);
      await Promise.all(rig.drain());
    }

    const unrouted = urls.find((url) => !scan.first(list, url));
    const first = (url: string) => [scan.first(list, url)!];
    assertEquals(
      calls.indexed,
      unrouted ? [] : callsByRule("read", list, urls, (url) => url, first),
      `seed=${seed}`,
    );
    if (unrouted) {
      assertEquals(got.indexed, `No read route accepts ${unrouted}`);
    }
    assertEquals(calls.indexed, calls.scanned, `seed=${seed}`);
    assertEquals(got.indexed, got.scanned, `seed=${seed}`);
    assertEquals(seen.indexed, seen.scanned, `seed=${seed}`);
    assert(stillScanned());
  }
});

Deno.test("Rig receive() - over an indexed list, each output goes to every connection that accepts it, in order", async () => {
  for (let seed = 1; seed <= 60; seed++) {
    const rng = random(3000 + seed);
    const { rigs, calls, list, stillScanned } = rigPair(rng, "receive");
    const outs = Array.from(
      { length: 1 + rng.int(12) },
      (_, i): Output => [routedUri(rng), { i }],
    );
    const seen: Record<string, unknown[]> = { indexed: [], scanned: [] };
    const got: Record<string, unknown> = {};
    for (const side of SIDES) {
      const rig = rigs[side];
      rig.on("receive:success", (e) => void seen[side].push(["ok", e.uri]));
      rig.on("receive:error", (e) => void seen[side].push([e.uri, e.error]));
      const op = rig.receive(outs);
      op.on(
        "route:success",
        (e) => seen[side].push(["route", e.emission[0], e.connectionId]),
      );
      op.on(
        "route:error",
        (e) =>
          seen[side].push(["fail", e.emission[0], e.connectionId, e.error]),
      );
      op.on("process:error", (e) => seen[side].push([e.input[0], e.error]));
      got[side] = await op;
      await op.settled;
      await Promise.all(rig.drain());
    }

    const every = (uri: string) => scan.all(list, uri);
    const byRule = callsByRule("receive", list, outs, (out) => out[0], every);
    assertEquals(calls.indexed, byRule, `seed=${seed}`);
    assertEquals(
      got.indexed,
      outs.map(([uri]) =>
        scan.first(list, uri) ? { accepted: true } : {
          accepted: false,
          error: `No connection accepts receive for ${uri}`,
        }
      ),
    );
    assertEquals(calls.indexed, calls.scanned, `seed=${seed}`);
    assertEquals(got.indexed, got.scanned, `seed=${seed}`);
    assertEquals(seen.indexed, seen.scanned, `seed=${seed}`);

    // The raw client takes the same routes, without the pipeline.
    for (const side of SIDES) {
      calls[side].length = 0;
      got[side] = await Promise.resolve(rigs[side].client.receive(outs))
        .catch((err: Error) => err.message);
    }
    assertEquals(calls.indexed, byRule, `client seed=${seed}`);
    assertEquals(calls.indexed, calls.scanned, `client seed=${seed}`);
    assertEquals(got.indexed, got.scanned, `client seed=${seed}`);
    assert(stillScanned());
  }
});

Deno.test("Rig observe() - over an indexed list, each url is subscribed at the first connection that accepts it", async () => {
  for (let seed = 1; seed <= 60; seed++) {
    const rng = random(4000 + seed);
    const { rigs, calls, list, stillScanned } = rigPair(rng, "observe");
    const urls = Array.from({ length: 1 + rng.int(12) }, () => routedUri(rng));
    for (const side of SIDES) {
      const stop = new AbortController();
      const stream = rigs[side].observe(urls, stop.signal);
      const first = stream[Symbol.asyncIterator]().next();
      stop.abort();
      assertEquals(await first, { value: undefined, done: true });
    }

    // A url no connection accepts is left out, not an error.
    const first = (url: string) => scan.all(list, url).slice(0, 1);
    assertEquals(
      calls.indexed,
      callsByRule("observe", list, urls, (url) => url, first),
      `seed=${seed}`,
    );
    assertEquals(calls.indexed, calls.scanned, `seed=${seed}`);
    assert(stillScanned());
  }
});

Deno.test("Rig - rigs rebuilt over the same connections keep routing each its own list", async () => {
  const nodes = Array.from({ length: 40 }, () => new RecordingClient());
  const conns = nodes.map((node, i) =>
    connection(node, [`mutable://app/org-${i}/**`], { id: `org-${i}` })
  );
  const reads = (i: number) => nodes[i].callsOf("read").length;

  const first = new Rig({ routes: { read: conns, receive: conns } });
  for (let i = 0; i < 40; i++) await first.read(["mutable://app/org-1/x"]);
  assertEquals(reads(1), 40);

  // Reread: a new rig over the same connections.
  const again = new Rig({ routes: { read: [...conns] } });
  await again.read(["mutable://app/org-2/x"]);
  assertEquals(reads(2), 1);

  // Replaced: one tenant gone, one moved to the front with a wider claim.
  const wide = connection(nodes[39], ["mutable://app/**"], { id: "wide" });
  const replaced = new Rig({
    routes: { read: [conns[0], wide, ...conns.slice(2, 39)] },
  });
  await replaced.read(["mutable://app/org-1/x", "mutable://app/org-5/x"]);
  assertEquals(nodes[39].callsOf("read")[0].urls, [
    "mutable://app/org-1/x",
    "mutable://app/org-5/x",
  ]);

  // The rigs built earlier still route by the lists they were given.
  await first.read(["mutable://app/org-5/x"]);
  await again.read(["mutable://app/org-39/x"]);
  assertEquals(reads(5), 1);
  assertEquals(nodes[39].callsOf("read").length, 2);

  // Changing the caller's array after construction changes nothing.
  conns.length = 0;
  await first.receiveOrThrow([["mutable://app/org-7/x", 1]]);
  assertEquals(nodes[7].callsOf("receive").length, 1);
});

Deno.test("Rig receive() - the pipeline routes by the receive list the rig holds at the call", async () => {
  const nodes = Array.from({ length: 40 }, () => new RecordingClient());
  const conns = nodes.map((node, i) =>
    connection(node, [`mutable://app/org-${i}/**`])
  );
  const rig = new Rig({ routes: { receive: conns } });
  for (let i = 0; i < 20; i++) {
    await rig.receiveOrThrow([["mutable://app/org-1/x", i]]);
  }
  assertEquals(nodes[1].callsOf("receive").length, 20);

  // `send()` and `receive()` have always read the rig's list when they
  // run. Nothing in the API replaces it, but a rig whose list was
  // swapped underneath it must not keep routing by the one it indexed.
  const elsewhere = new RecordingClient();
  (rig as unknown as { _receiveRoutes: readonly Connection[] })
    ._receiveRoutes = Object.freeze([
      connection(elsewhere, ["mutable://app/org-1/**"]),
      ...conns.slice(2),
    ]);
  await rig.receiveOrThrow([
    ["mutable://app/org-1/x", "moved"],
    ["mutable://app/org-2/x", "stays"],
  ]);
  assertEquals(nodes[1].callsOf("receive").length, 20);
  assertEquals(elsewhere.callsOf("receive")[0].msgs, [
    ["mutable://app/org-1/x", "moved"],
  ]);
  assertEquals(nodes[2].callsOf("receive").length, 1);
});
