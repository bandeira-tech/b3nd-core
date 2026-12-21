/**
 * Route-resolution bench — what a rig spends finding the connections
 * for a URI as its route lists grow.
 *
 * One connection per tenant, one pattern each (a literal lead followed
 * by wildcards), plus a few connections whose pattern starts with a
 * wildcard. Every node is in memory and answers at once, so the time
 * measured is the rig's own.
 *
 *   deno task bench:routes                      # table on stdout
 *   deno task bench:routes --json after.json    # keep the numbers
 *   deno task bench:routes --core ../other/mod.ts --json before.json
 *   deno task bench:routes --compare before.json after.json
 *
 * `--core` points at another checkout's `mod.ts`, so one script times
 * two versions of the rig through the same public calls. `--sizes` and
 * `--fanout` change the pattern counts and the batch width. `--shapes`
 * adds what a pattern's shape costs, at 5,000 connections of each.
 */

import type {
  Connection,
  Output,
  ProtocolInterfaceNode,
  Rig,
} from "../../mod.ts";

type Core = typeof import("../../mod.ts");
type Stat = { median: number; runs: number[] };
type Row = Record<string, Stat>;
type Report = {
  core: string;
  deno: string;
  fanout: number;
  /** 1-minute load average when the run started and when it ended. */
  load: number[];
  sizes: Record<string, Row>;
  shapes?: Record<string, Row>;
};

const args = new Map<string, string[]>();
for (let i = 0, key = ""; i < Deno.args.length; i++) {
  const arg = Deno.args[i];
  if (arg.startsWith("--")) args.set(key = arg.slice(2), []);
  else args.get(key)?.push(arg);
}

const METRICS: [key: string, label: string, unit: string][] = [
  ["readOne", "read, 1 url per call", "µs/call"],
  ["readFan", "read, 1 call over the batch", "ms/call"],
  ["receiveOne", "receive, 1 output per call", "µs/call"],
  ["receiveFan", "receive, 1 call over the batch", "ms/call"],
  ["observeFan", "observe, 1 call over the batch", "ms/call"],
  ["freshRig", "new Rig + 1 read", "µs/call"],
  ["scanFirst", "scan the list, first match", "µs/uri"],
  ["scanAll", "scan the list, every match", "µs/uri"],
  ["tableFirst", "route table, first match", "µs/uri"],
  ["tableAll", "route table, every match", "µs/uri"],
  ["indexBuild", "index build", "ms"],
  ["indexHeap", "index heap", "KB"],
  ["connectionHeap", "connections heap", "KB"],
];

const sizes = (args.get("sizes")?.[0] ?? "10,100,1000,5000,20000")
  .split(",").map(Number);
const fanout = Number(args.get("fanout")?.[0] ?? 5000);
const coreUrl = new URL(
  args.get("core")?.[0] ?? "../../mod.ts",
  args.has("core") ? `file://${Deno.cwd()}/` : import.meta.url,
);
const core: Core = await import(coreUrl.href);
// The route table is internal; a version without it is timed through
// the public calls only.
const internal: {
  RouteTable?: new (list: readonly Connection[]) => {
    first(uri: string): unknown;
    all(uri: string): unknown[];
    index(): unknown;
  };
} = await import(new URL("./src/rig/route-index.ts", coreUrl).href)
  .catch(() => ({}));
const gc = (globalThis as { gc?: () => void }).gc;

// ── The workload ──

function memoryNode(): ProtocolInterfaceNode {
  return {
    receive: (msgs) => Promise.resolve(msgs.map(() => ({ accepted: true }))),
    read: <T>(urls: string[]) =>
      Promise.resolve(urls.map((url) => [url, null] as Output<T>)),
    observe: () => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ value: undefined, done: true }),
      }),
    }),
    status: () => Promise.resolve({ status: "healthy" }),
  };
}

const tenant = (i: number) => `org-${String(i).padStart(5, "0")}`;

/** Half the tenants route by prefix, half through a `*` segment. */
const patternOf = (i: number) =>
  i % 2 === 0
    ? `mutable://app/${tenant(i)}/**`
    : `mutable://app/${tenant(i)}/*/records/**`;

const uriOf = (i: number, k: number) =>
  i % 2 === 0
    ? `mutable://app/${tenant(i)}/users/u-${k}/profile`
    : `mutable://app/${tenant(i)}/users/records/r-${k}`;

const WILDCARD_LED = [
  "*//shared/**",
  "*//public/*/index",
  "*//app/*/audit/**",
];

function connections(size: number): Connection[] {
  const list: Connection[] = [];
  for (let i = 0; i < size; i++) {
    list.push(
      core.connection(memoryNode(), [patternOf(i)], { id: tenant(i) }),
    );
  }
  for (const pattern of WILDCARD_LED) {
    list.push(core.connection(memoryNode(), [pattern]));
  }
  return list;
}

/** `count` tenants spread evenly over the list, one URI each. */
function sample(size: number, count: number, salt: number): string[] {
  const n = Math.min(size, count);
  return Array.from(
    { length: n },
    (_, k) => uriOf(Math.floor((k + 0.5) * size / n), k + salt),
  );
}

/** Connections of one shape each: what makes a pattern cheap or dear. */
const SHAPES: [label: string, make: (i: number) => Connection][] = [
  [
    "literal lead: `mutable://app/org-N/**`",
    (i) => core.connection(memoryNode(), [`mutable://app/${tenant(i)}/**`]),
  ],
  [
    "wildcard first: `*//app/org-N/**`",
    (i) => core.connection(memoryNode(), [`*//app/${tenant(i)}/**`]),
  ],
  [
    "wildcard mid-way: `mutable://*/org-N/**`",
    (i) => core.connection(memoryNode(), [`mutable://*/${tenant(i)}/**`]),
  ],
  [
    "one pattern on every connection: `mutable://app/**`",
    () => core.connection(memoryNode(), ["mutable://app/**"]),
  ],
  [
    "hand-built connections, own `accepts`",
    (i) => {
      const lead = `mutable://app/${tenant(i)}/`;
      return {
        id: tenant(i),
        client: memoryNode(),
        patterns: [`${lead}**`],
        accepts: (uri: string) => uri.startsWith(lead),
      };
    },
  ],
];

/** Time the matching alone over `list`, by scan and by table. */
async function resolution(list: Connection[], uris: string[]): Promise<Row> {
  const row: Row = {};
  let sink = 0;
  row.scanFirst = await timed(1e3 / uris.length, () => {
    for (const uri of uris) sink += list.find((c) => c.accepts(uri)) ? 1 : 0;
  });
  row.scanAll = await timed(1e3 / uris.length, () => {
    for (const uri of uris) sink += list.filter((c) => c.accepts(uri)).length;
  });
  if (internal.RouteTable) {
    const table = new internal.RouteTable(Object.freeze([...list]));
    table.index();
    row.tableFirst = await timed(1e3 / uris.length, () => {
      for (const uri of uris) sink += table.first(uri) ? 1 : 0;
    });
    row.tableAll = await timed(1e3 / uris.length, () => {
      for (const uri of uris) sink += table.all(uri).length;
    });
  }
  if (sink < 0) throw new Error("unreachable");
  return row;
}

async function measure(size: number): Promise<Row> {
  const row: Row = {};
  const heapBefore = heap();
  const list = connections(size);
  if (gc) row.connectionHeap = once((heap() - heapBefore) / 1024);

  const routes = { receive: [...list], read: [...list], observe: [...list] };
  const rig: Rig = new core.Rig({ routes });
  const few = sample(size, 200, 0);
  const batch = sample(size, fanout, 1);
  const outputs = batch.map((uri): Output => [uri, { n: 1 }]);

  row.readOne = await timed(1e3 / few.length, async () => {
    for (const uri of few) await rig.read([uri]);
  });
  row.readFan = await timed(1, async () => {
    await rig.read(batch);
  });
  row.receiveOne = await timed(1e3 / few.length, async () => {
    for (const uri of few) {
      const op = rig.receive([[uri, { n: 1 }]]);
      await op;
      await op.settled;
    }
  });
  row.receiveFan = await timed(1, async () => {
    const op = rig.receive(outputs);
    await op;
    await op.settled;
  });
  row.observeFan = await timed(1, async () => {
    const stop = new AbortController();
    const stream = rig.observe(batch, stop.signal)[Symbol.asyncIterator]();
    const first = stream.next();
    stop.abort();
    await first;
  });
  row.freshRig = await timed(1e3 / few.length, async () => {
    for (const uri of few) await new core.Rig({ routes }).read([uri]);
  });

  // The matching alone, without the rig around it.
  Object.assign(row, await resolution(list, batch));
  if (internal.RouteTable) {
    const RouteTable = internal.RouteTable;

    // A list with a first connection of its own shares no index with
    // any other, so each pass builds one.
    const fresh = () =>
      Object.freeze([
        core.connection(memoryNode(), ["bench://fresh/**"]),
        ...list,
      ]);
    row.indexBuild = await timed(1, () => {
      new RouteTable(fresh()).index();
    });
    if (gc) {
      const kept: unknown[] = [];
      const runs: number[] = [];
      for (let i = 0; i < 3; i++) {
        const own = fresh();
        const base = heap();
        kept.push(new RouteTable(own).index());
        runs.push((heap() - base) / 1024);
      }
      row.indexHeap = { median: [...runs].sort((a, b) => a - b)[1], runs };
    }
  }
  return row;
}

/** Live heap, after collecting what earlier steps left behind. */
function heap(): number {
  for (let i = 0; i < 3; i++) gc?.();
  return Deno.memoryUsage().heapUsed;
}

const once = (value: number): Stat => ({ median: value, runs: [value] });

/**
 * The median of three timed runs, in `scale` × ms per pass. A run
 * repeats the pass until it lasts long enough to time; the passes that
 * find out how many repeats that takes are the warm-up.
 */
async function timed(
  scale: number,
  pass: () => void | Promise<void>,
): Promise<Stat> {
  const run = async (repeats: number) => {
    const start = performance.now();
    for (let i = 0; i < repeats; i++) await pass();
    return (performance.now() - start) / repeats;
  };
  let repeats = 1;
  while (await run(repeats) * repeats < 25 && repeats < 4096) repeats *= 2;
  const runs: number[] = [];
  for (let i = 0; i < 3; i++) runs.push(await run(repeats) * scale);
  return { median: [...runs].sort((a, b) => a - b)[1], runs };
}

// ── Output ──

function show(value: number | undefined): string {
  if (value === undefined) return "—";
  return value >= 100
    ? Math.round(value).toLocaleString("en-US")
    : value >= 10
    ? value.toFixed(1)
    : value >= 1
    ? value.toFixed(2)
    : value.toPrecision(2);
}

function printReport(r: Report): void {
  const counts = Object.keys(r.sizes);
  console.log(
    `core: ${r.core} · deno ${r.deno} · batch ≤ ${r.fanout} · load ${
      r.load.map((l) => l.toFixed(1)).join(" → ")
    }\n`,
  );
  console.log(`| patterns | ${counts.join(" | ")} |`);
  console.log(`| --- | ${counts.map(() => "---:").join(" | ")} |`);
  for (const [key, label, unit] of METRICS) {
    if (!counts.some((n) => r.sizes[n][key])) continue;
    const cells = counts.map((n) => show(r.sizes[n][key]?.median));
    console.log(`| ${label} (${unit}) | ${cells.join(" | ")} |`);
  }
}

function printShapes(r: Report): void {
  if (!r.shapes) return;
  const keys = ["scanFirst", "tableFirst", "scanAll", "tableAll"];
  const labels = keys.map((key) => METRICS.find(([k]) => k === key)![1]);
  console.log(`\n| 5,000 connections of (µs/uri) | ${labels.join(" | ")} |`);
  console.log(`| --- | ${keys.map(() => "---:").join(" | ")} |`);
  for (const [shape, row] of Object.entries(r.shapes)) {
    const cells = keys.map((key) => show(row[key]?.median));
    console.log(`| ${shape} | ${cells.join(" | ")} |`);
  }
}

function printComparison(before: Report, after: Report): void {
  const counts = Object.keys(after.sizes).filter((n) => before.sizes[n]);
  for (const [name, r] of [["before", before], ["after", after]] as const) {
    console.log(
      `${name}: ${r.core} · deno ${r.deno} · batch ≤ ${r.fanout} · load ${
        r.load.map((l) => l.toFixed(1)).join(" → ")
      }`,
    );
  }
  console.log();
  console.log(`| patterns | | ${counts.join(" | ")} |`);
  console.log(`| --- | --- | ${counts.map(() => "---:").join(" | ")} |`);
  for (const [key, label, unit] of METRICS) {
    const b = counts.map((n) => before.sizes[n][key]?.median);
    const a = counts.map((n) => after.sizes[n][key]?.median);
    if (b.every((v) => v === undefined)) {
      if (a.some((v) => v !== undefined)) {
        console.log(
          `| ${label} (${unit}) | after | ${a.map(show).join(" | ")} |`,
        );
      }
      continue;
    }
    console.log(`| ${label} (${unit}) | before | ${b.map(show).join(" | ")} |`);
    console.log(`| | after | ${a.map(show).join(" | ")} |`);
    if (unit === "KB") continue;
    const gain = counts.map((_, i) =>
      a[i] && b[i] ? `${show(b[i]! / a[i]!)}×` : "—"
    );
    console.log(`| | faster by | ${gain.join(" | ")} |`);
  }
  printShapes(after);
}

// ── Run ──

if (args.has("compare")) {
  const [before, after] = args.get("compare")!.map((path) =>
    JSON.parse(Deno.readTextFileSync(path)) as Report
  );
  printComparison(before, after);
  Deno.exit(0);
}

const report: Report = {
  core: coreUrl.pathname,
  deno: Deno.version.deno,
  fanout,
  load: [Deno.loadavg()[0]],
  sizes: {},
};
for (const size of sizes) {
  report.sizes[size] = await measure(size);
  console.error(`measured ${size} patterns`);
}
if (args.has("shapes")) {
  report.shapes = {};
  const uris = Array.from(
    { length: 1000 },
    (_, k) => `mutable://app/${tenant(k * 5)}/users/u-${k}/profile`,
  );
  for (const [label, make] of SHAPES) {
    const list = Array.from({ length: 5000 }, (_, i) => make(i));
    report.shapes[label] = await resolution(list, uris);
    console.error(`measured ${label}`);
  }
}
report.load.push(Deno.loadavg()[0]);
if (args.has("json")) {
  Deno.writeTextFileSync(
    args.get("json")![0],
    JSON.stringify(report, null, 2),
  );
}
printReport(report);
printShapes(report);
