/**
 * Tests for a rig's read when one read route fails or stalls.
 *
 * Contract:
 *  - Locators are grouped by connection: one call per connection.
 *  - Without `readFailure`, a route that throws (or misses
 *    `readDeadlineMs`) rejects the whole read, as soon as it fails.
 *  - With `readFailure`, that route's slots hold
 *    `readFailure(locator, error, { connectionId })` and the other
 *    routes' answers come back beside them. A `readFailure` that throws
 *    rejects the read with what it threw.
 *  - "No read route accepts" still throws.
 *  - `read:error` fires for filled slots only; `read:success` and
 *    `afterRead` for the rest.
 */

import {
  assert,
  assertEquals,
  assertInstanceOf,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { Rig } from "./rig.ts";
import { connection } from "./connection.ts";
import type { RigEvent } from "./events.ts";
import type { ReadFailure } from "./types.ts";
import { RecordingClient } from "../testing/recording-client.ts";
import type { Output } from "../types/types.ts";

// ── helpers ──────────────────────────────────────────────────────────────────

/** A node that answers every locator with `tag`. */
function answering(tag: string) {
  return new RecordingClient({
    read: (urls) => urls.map((u): Output => [u, tag]),
  });
}

/** A node whose read throws `error`. */
function failing(error: Error) {
  return new RecordingClient({
    read: () => {
      throw error;
    },
  });
}

/** A node whose read answers `tag` once `release()` is called, never before. */
function stalled(tag: string) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const node = new RecordingClient({
    read: async (urls) => {
      await gate;
      return urls.map((u): Output => [u, tag]);
    },
  });
  return { node, release };
}

/** A node whose read never settles. */
function hung() {
  return new RecordingClient({ read: () => new Promise<Output[]>(() => {}) });
}

const refusal: ReadFailure = (locator, error, route) => ({
  refused: {
    locator,
    route: route.connectionId,
    error: error instanceof Error ? error.name + ": " + error.message : error,
  },
});

/** Two routes: `store://a/**` on `a`, `store://b/**` on `b`. */
function twoRoutes(
  a: RecordingClient,
  b: RecordingClient,
  options: Partial<ConstructorParameters<typeof Rig>[0]> = {},
) {
  const connA = connection(a, ["store://a/**"], { id: "A" });
  const connB = connection(b, ["store://b/**"], { id: "B" });
  return new Rig({ routes: { read: [connA, connB] }, ...options });
}

// ── a route that throws ──────────────────────────────────────────────────────

Deno.test(
  "Rig read() - without readFailure, one route throwing rejects the read",
  async () => {
    const rig = twoRoutes(answering("A"), failing(new Error("B is down")));
    await assertRejects(
      () => rig.read(["store://a/1", "store://b/1"]),
      Error,
      "B is down",
    );
  },
);

Deno.test(
  "Rig read() - without readFailure, a throwing route rejects at once, not after the others",
  async () => {
    // B never answers: the read must not wait for it to reject.
    const rig = twoRoutes(failing(new Error("A is down")), hung());
    await assertRejects(
      () => rig.read(["store://a/1", "store://b/1"]),
      Error,
      "A is down",
    );
  },
);

Deno.test(
  "Rig read() - with readFailure, the other route answers and the failed slots are filled",
  async () => {
    const down = new Error("B is down");
    const rig = twoRoutes(answering("A"), failing(down), {
      readFailure: refusal,
    });

    const out = await rig.read(["store://a/1", "store://b/1", "store://a/2"]);

    assertEquals(out, [
      ["store://a/1", "A"],
      [
        "store://b/1",
        {
          refused: {
            locator: "store://b/1",
            route: "B",
            error: "Error: B is down",
          },
        },
      ],
      ["store://a/2", "A"],
    ]);
  },
);

Deno.test(
  "Rig read() - readFailure gets the locator, the route's error and its connection id",
  async () => {
    const down = new Error("B is down");
    const seen: [string, unknown, string][] = [];
    const rig = twoRoutes(answering("A"), failing(down), {
      readFailure: (locator, error, route) => {
        seen.push([locator, error, route.connectionId]);
        return null;
      },
    });

    await rig.read(["store://b/1", "store://a/1", "store://b/2"]);

    assertEquals(seen.length, 2);
    assertEquals(seen[0][0], "store://b/1");
    assertEquals(seen[1][0], "store://b/2");
    assert(seen.every(([, e, id]) => e === down && id === "B"));
  },
);

Deno.test(
  "Rig read() - a readFailure that throws rejects the read with its throw",
  async () => {
    const rig = twoRoutes(answering("A"), failing(new Error("B is down")), {
      readFailure: (locator, error) => {
        if (locator.endsWith("/plain")) throw error;
        return "filled";
      },
    });

    // A slot readFailure fills, beside one it refuses to fill.
    await assertRejects(
      () => rig.read(["store://a/1", "store://b/search", "store://b/plain"]),
      Error,
      "B is down",
    );
    // Every slot fillable: the read answers.
    assertEquals(await rig.read(["store://b/search"]), [
      ["store://b/search", "filled"],
    ]);
  },
);

Deno.test(
  "Rig read() - with readFailure, an unrouted locator still throws",
  async () => {
    const rig = twoRoutes(answering("A"), answering("B"), {
      readFailure: refusal,
    });
    await assertRejects(
      () => rig.read(["store://a/1", "elsewhere://x"]),
      Error,
      "No read route accepts elsewhere://x",
    );
  },
);

Deno.test(
  "Rig client.read() - readFailure applies to the raw composite client too",
  async () => {
    const rig = twoRoutes(answering("A"), failing(new Error("down")), {
      readFailure: () => "filled",
    });
    assertEquals(await rig.client.read(["store://a/1", "store://b/1"]), [
      ["store://a/1", "A"],
      ["store://b/1", "filled"],
    ]);
  },
);

// ── batching per connection ──────────────────────────────────────────────────

Deno.test(
  "Rig read() - with readFailure, each connection still gets one batched call",
  async () => {
    const a = answering("A");
    const b = failing(new Error("down"));
    const rig = twoRoutes(a, b, { readFailure: () => "filled" });

    const out = await rig.read([
      "store://a/1",
      "store://b/1",
      "store://a/2",
      "store://b/2",
    ]);

    assertEquals(a.callsOf("read").length, 1);
    assertEquals(a.callsOf("read")[0].urls, ["store://a/1", "store://a/2"]);
    assertEquals(b.callsOf("read").length, 1);
    assertEquals(b.callsOf("read")[0].urls, ["store://b/1", "store://b/2"]);
    assertEquals(out.map(([, p]) => p), ["A", "filled", "A", "filled"]);
  },
);

// ── a route that stalls ──────────────────────────────────────────────────────

Deno.test(
  "Rig read() - a stalled route past readDeadlineMs is filled by readFailure",
  async () => {
    const b = stalled("B");
    const rig = twoRoutes(answering("A"), b.node, {
      readFailure: refusal,
      readDeadlineMs: 30,
    });

    const t = performance.now();
    const out = await rig.read(["store://a/1", "store://b/1"]);
    const took = performance.now() - t;

    assert(took < 1000, `read took ${took} ms`);
    assertEquals(out[0], ["store://a/1", "A"]);
    assertEquals(out[1], [
      "store://b/1",
      {
        refused: {
          locator: "store://b/1",
          route: "B",
          error: "TimeoutError: read route B did not answer within 30 ms",
        },
      },
    ]);

    // The late answer is dropped: the returned slots do not change.
    b.release();
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(out[1][0], "store://b/1");
    assert((out[1][1] as { refused?: unknown }).refused);
  },
);

Deno.test(
  "Rig read() - a stalled route past readDeadlineMs rejects the read without readFailure",
  async () => {
    const rig = twoRoutes(answering("A"), hung(), { readDeadlineMs: 30 });
    const err = await assertRejects(() =>
      rig.read(["store://a/1", "store://b/1"])
    );
    assertInstanceOf(err, DOMException);
    assertEquals(err.name, "TimeoutError");
  },
);

Deno.test(
  "Rig read() - readDeadlineMs does not touch routes that answer in time",
  async () => {
    // Deno's sanitizer fails this test if a deadline timer is left running.
    const rig = twoRoutes(answering("A"), answering("B"), {
      readDeadlineMs: 10_000,
    });
    assertEquals(await rig.read(["store://a/1", "store://b/1"]), [
      ["store://a/1", "A"],
      ["store://b/1", "B"],
    ]);
  },
);

Deno.test(
  "Rig read() - a route error inside the deadline goes to readFailure as itself",
  async () => {
    const down = new Error("B is down");
    let got: unknown;
    const rig = twoRoutes(answering("A"), failing(down), {
      readDeadlineMs: 10_000,
      readFailure: (_l, error) => {
        got = error;
        return null;
      },
    });
    await rig.read(["store://b/1"]);
    assertEquals(got, down);
  },
);

Deno.test("Rig - readDeadlineMs must be a positive number", () => {
  const conn = connection(answering("A"), ["**"]);
  for (const bad of [0, -1, NaN, Infinity]) {
    assertThrows(
      () => new Rig({ routes: { read: [conn] }, readDeadlineMs: bad }),
      Error,
      "readDeadlineMs",
    );
  }
});

// ── events and hooks ─────────────────────────────────────────────────────────

Deno.test(
  "Rig read() - read:error fires for failed slots only; read:success and afterRead for the rest",
  async () => {
    const successes: RigEvent[] = [];
    const errors: RigEvent[] = [];
    const after: [string, unknown][] = [];
    const rig = twoRoutes(answering("A"), failing(new Error("B is down")), {
      readFailure: () => "filled",
      hooks: {
        afterRead: (ctx, result) => {
          after.push([ctx.url, result]);
        },
      },
      on: {
        "read:success": [(e) => {
          successes.push(e);
        }],
        "read:error": [(e) => {
          errors.push(e);
        }],
      },
    });

    await rig.read(["store://a/1", "store://b/1", "store://a/2"]);
    await Promise.all(rig.drain());

    assertEquals(after, [
      ["store://a/1", ["store://a/1", "A"]],
      ["store://a/2", ["store://a/2", "A"]],
    ]);
    assertEquals(successes.map((e) => e.uri), ["store://a/1", "store://a/2"]);
    assertEquals(errors.map((e) => [e.op, e.uri, e.error]), [
      ["read", "store://b/1", "B is down"],
    ]);
  },
);

Deno.test(
  "Rig read() - without readFailure, a failed route fires read:error for every slot and no afterRead",
  async () => {
    const errors: RigEvent[] = [];
    let afterCalls = 0;
    const rig = twoRoutes(answering("A"), failing(new Error("B is down")), {
      hooks: {
        afterRead: () => {
          afterCalls++;
        },
      },
      on: { "read:error": [(e) => void errors.push(e)] },
    });

    await assertRejects(() => rig.read(["store://a/1", "store://b/1"]));
    await Promise.all(rig.drain());

    assertEquals(afterCalls, 0);
    assertEquals(errors.map((e) => e.uri), ["store://a/1", "store://b/1"]);
  },
);
