/**
 * @module
 * Send, then find out by reading.
 *
 * `receive` says a node took an output, not that it settled: a sender can
 * expect nothing of the receiving node by default. A sender that needs to
 * know looks, with the `read` every node has. This is that look, on the
 * sender's side, so it works the same over any node and asks nothing new
 * of one.
 *
 * It costs one `read` of the outputs' URIs a try, however many outputs
 * there are, so use it where a lost write matters and not on every write.
 *
 * What it cannot tell: `settled` says the node answers what was sent, not
 * who wrote it nor that it will stay. Where two writers may send the same
 * payload, put something of the sender's own in it.
 */

import type { Output, ProtocolRead, ProtocolReceive } from "../types/types.ts";

/** What is known of one output. */
export type Confirmation =
  /** Read back as sent (for a delete: nothing is there). */
  | { uri: string; state: "settled" }
  /** The node said it did not take it. It was not looked for. */
  | { uri: string; state: "refused"; error: string | undefined }
  /** Reads answered something else to the end; `found` is the last. */
  | { uri: string; state: "unsettled"; found: unknown }
  /** No read answered, so nothing is known. */
  | { uri: string; state: "unknown"; error: unknown };

export interface ConfirmOptions {
  /**
   * True when what was read is what was sent. The payloads are the
   * protocol's, so only it can say. Not asked about a delete.
   */
  same: (sent: unknown, found: unknown) => boolean | Promise<boolean>;
  /** How long to go on looking. 0 looks once. */
  withinMs: number;
  /** How long to wait between looks. */
  everyMs: number;
}

const absent = (payload: unknown) => payload === undefined || payload === null;

/**
 * Read until each of `outputs` is there as sent, for up to `withinMs`. It
 * sends nothing, so it also answers whether an earlier send landed whose
 * own answer never came. One confirmation an output, in order.
 */
export async function confirm(
  node: ProtocolRead,
  outputs: readonly Output[],
  options: ConfirmOptions,
): Promise<Confirmation[]> {
  const { same, withinMs, everyMs } = options;
  for (const [name, ms] of Object.entries({ withinMs, everyMs })) {
    if (!(ms >= 0)) throw new Error(`confirm: ${name} is required, 0 or more`);
  }
  if (new Set(outputs.map(([uri]) => uri)).size !== outputs.length) {
    throw new Error(
      "confirm: a URI is there twice, and only its last output can be read",
    );
  }
  const known: Confirmation[] = outputs.map(([uri]) => ({
    uri,
    state: "unknown",
    error: undefined,
  }));
  const until = Date.now() + withinMs;
  let open = outputs.map((_, i) => i);
  while (open.length > 0) {
    try {
      const rows = await node.read(open.map((i) => outputs[i][0]));
      const left: number[] = [];
      for (let at = 0; at < open.length; at++) {
        const i = open[at];
        const [uri, sent] = outputs[i];
        const found = rows[at]?.[1];
        const there = sent === null
          ? absent(found)
          : !absent(found) && await same(sent, found);
        known[i] = there
          ? { uri, state: "settled" }
          : { uri, state: "unsettled", found };
        if (!there) left.push(i);
      }
      open = left;
    } catch (error) {
      // What an earlier look answered still stands.
      for (const i of open) {
        if (known[i].state === "unknown") {
          known[i] = { uri: outputs[i][0], state: "unknown", error };
        }
      }
    }
    if (open.length === 0 || Date.now() + everyMs > until || withinMs === 0) {
      break;
    }
    await new Promise((done) => setTimeout(done, everyMs));
  }
  return known;
}

/**
 * `receive` the outputs, then `confirm` those the node did not refuse. A
 * `receive` that throws is not taken for a failure: the outputs may have
 * landed before its answer was lost, so they are looked for all the same.
 * It sends once and never again; sending again is the caller's to decide.
 */
export async function sendAndConfirm(
  node: ProtocolReceive & ProtocolRead,
  outputs: readonly Output[],
  options: ConfirmOptions,
): Promise<Confirmation[]> {
  const known: (Confirmation | undefined)[] = outputs.map(() => undefined);
  // Checks the options and the URIs before anything is sent.
  await confirm(node, [], options);
  if (new Set(outputs.map(([uri]) => uri)).size !== outputs.length) {
    throw new Error("sendAndConfirm: a URI is there twice; send it in turn");
  }
  try {
    const results = await node.receive([...outputs]);
    results.forEach((result, i) => {
      if (!result.accepted) {
        known[i] = {
          uri: outputs[i][0],
          state: "refused",
          error: result.error,
        };
      }
    });
  } catch {
    // The reads below say what became of them.
  }
  const looked = outputs.map((_, i) => i).filter((i) => !known[i]);
  const found = await confirm(node, looked.map((i) => outputs[i]), options);
  looked.forEach((i, at) => known[i] = found[at]);
  return known as Confirmation[];
}
