import { assertEquals, assertRejects } from "@std/assert";
import type { Output } from "../types/types.ts";
import { confirm, type ConfirmOptions, sendAndConfirm } from "./confirm.ts";

const soon: ConfirmOptions = {
  same: (a, b) => a === b,
  withinMs: 200,
  everyMs: 5,
};

/** A node whose writes land `lateMs` after it has answered. */
function late(lateMs: number, change: (o: Output) => Output | null = (o) => o) {
  const held = new Map<string, unknown>();
  const node = {
    reads: [] as string[][],
    sends: 0,
    held,
    receive: (msgs: Output[]) => {
      node.sends++;
      const land = () => {
        for (const m of msgs) {
          const o = change(m);
          if (o === null) continue;
          if (o[1] === null) held.delete(o[0]);
          else held.set(o[0], o[1]);
        }
      };
      if (lateMs === 0) land();
      else setTimeout(land, lateMs);
      return Promise.resolve(
        msgs.map(([u]) =>
          u.startsWith("no://")
            ? { accepted: false, error: "not here" }
            : { accepted: true }
        ),
      );
    },
    read: <T>(urls: string[]) => {
      node.reads.push(urls);
      return Promise.resolve(urls.map((u): Output<T> => [u, held.get(u) as T]));
    },
  };
  return node;
}

Deno.test("confirm - a write already there takes one read for all of them", async () => {
  const node = late(0);
  const got = await sendAndConfirm(node, [["a://1", 1], ["a://2", 2]], soon);
  assertEquals(got.map((c) => c.state), ["settled", "settled"]);
  assertEquals(node.reads, [["a://1", "a://2"]]);
});

Deno.test("confirm - a write that settles late is waited for", async () => {
  const node = late(30);
  const [got] = await sendAndConfirm(node, [["a://1", 1]], soon);
  assertEquals(got, { uri: "a://1", state: "settled" });
  assertEquals(node.sends, 1);
});

Deno.test("confirm - accepted and lost is unsettled, and only it is read again", async () => {
  const node = late(0, (o) => o[0] === "a://lost" ? null : o);
  const got = await sendAndConfirm(node, [["a://1", 1], ["a://lost", 2]], soon);
  assertEquals(got, [
    { uri: "a://1", state: "settled" },
    { uri: "a://lost", state: "unsettled", found: undefined },
  ]);
  assertEquals(node.reads[1], ["a://lost"]);
});

Deno.test("confirm - another's payload in its place is unsettled, with what was found", async () => {
  const node = late(0, ([u]) => [u, "theirs"]);
  const [got] = await sendAndConfirm(node, [["a://1", "mine"]], soon);
  assertEquals(got, { uri: "a://1", state: "unsettled", found: "theirs" });
});

Deno.test("confirm - a refused output is said to be, and not looked for", async () => {
  const node = late(0);
  const got = await sendAndConfirm(node, [["no://1", 1], ["a://1", 1]], soon);
  assertEquals(got, [
    { uri: "no://1", state: "refused", error: "not here" },
    { uri: "a://1", state: "settled" },
  ]);
  assertEquals(node.reads, [["a://1"]]);
});

Deno.test("confirm - a delete settles when nothing is there, undefined or null", async () => {
  for (const miss of [undefined, null]) {
    const node = late(0);
    node.held.set("a://1", 1);
    const read = <T>(urls: string[]) =>
      Promise.resolve(
        urls.map((u): Output<T> => [u, (node.held.get(u) ?? miss) as T]),
      );
    const it = { receive: node.receive, read };
    const once = { ...soon, withinMs: 0 };
    assertEquals((await confirm(it, [["a://1", null]], once))[0], {
      uri: "a://1",
      state: "unsettled",
      found: 1,
    });
    const [got] = await sendAndConfirm(it, [["a://1", null]], soon);
    assertEquals(got.state, "settled");
  }
});

Deno.test("confirm - a send whose answer was lost is found all the same", async () => {
  const node = late(0);
  const receive = async (msgs: Output[]) => {
    await node.receive(msgs);
    throw new Error("timed out");
  };
  const it = { receive, read: node.read };
  const [got] = await sendAndConfirm(it, [["a://1", 1]], soon);
  assertEquals(got.state, "settled");
  assertEquals(node.sends, 1);
});

Deno.test("confirm - reads that fail leave it unknown; one that passes ends that", async () => {
  const node = late(0);
  let fails = 2;
  const read = <T>(urls: string[]) =>
    fails-- > 0 ? Promise.reject(new Error("down")) : node.read<T>(urls);
  const it = { receive: node.receive, read };
  const [got] = await sendAndConfirm(it, [["a://1", 1]], soon);
  assertEquals(got.state, "settled");

  fails = Infinity;
  const [lost] = await confirm(it, [["a://1", 1]], soon);
  assertEquals(lost.state, "unknown");
  assertEquals((lost as { error: Error }).error.message, "down");
});

Deno.test("confirm - refuses a repeated URI and a missing knob, sending nothing", async () => {
  const node = late(0);
  await assertRejects(
    () => sendAndConfirm(node, [["a://1", 1], ["a://1", 2]], soon),
    Error,
    "twice",
  );
  const none = { same: soon.same, everyMs: 1 } as unknown as ConfirmOptions;
  await assertRejects(
    () => sendAndConfirm(node, [["a://1", 1]], none),
    Error,
    "withinMs",
  );
  assertEquals(node.sends, 0);
});
