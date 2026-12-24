/**
 * `trophilot/handoff`: explicit opt-in session handoff. The default plugin
 * entry never hands off. No handoff surface is registered until a caller calls
 * `setupHandoff` (or the low-level `installHandoff`) itself, and release is
 * equally explicit (`dispose`).
 * The interface covers only coordinated pause, switch and resume of a direct
 * child: no agent invitations, preset writes, compression settings or GUI.
 *
 * A caller keeps the operation ID it passed to `begin` and, after a cancel,
 * timeout or unknown outcome, queries `status` with that same ID. It never
 * opens a new ID for the same intent and never blindly retries a write.
 *
 * Not proven offline: the real RPC transport, the host's check-to-switch
 * concurrency window, actual model execution and the Rune client.
 */
export * from "./handoff/core";
export * from "./handoff/journal";
export * from "./handoff/adapter";
export * from "./handoff/registration";

import { readdirSync } from "node:fs";
import { z } from "zod";
import {
  createHandoffHost, type HandoffObservationPort, type HandoffSessionPort,
} from "./handoff/adapter";
import {
  createHandoffCoordinator, emptyHandoffGraph, validateHandoffGraph, type HandoffSwitchPort,
} from "./handoff/core";
import { createHandoffJournal, type CreateHandoffJournalOptions, type Journal } from "./handoff/journal";
import {
  installHandoff, type HandoffCallerResolver, type HandoffInstall, type HandoffInstallContext,
} from "./handoff/registration";

/** Pin a unique store ID outside the journal, alongside the host identity.
 * Never reuse it for another directory or host. It is not a credential. */
export interface HandoffStore extends CreateHandoffJournalOptions {
  readonly storeID: string;
}

const envelope = z.strictObject({
  scheme: z.literal("trophilot/handoff.store.v1"),
  storeID: z.uuidv4(),
  graph: z.string(),
});

function store({ storeID, directory, handover }: HandoffStore) {
  if (!envelope.shape.storeID.safeParse(storeID).success) throw Error("Invalid handoff store ID");
  const disk = createHandoffJournal({ directory, handover });
  const encode = (graph: string) => JSON.stringify({ scheme: envelope.shape.scheme.value, storeID, graph });
  const journal: Journal = {
    async read() {
      const { data, version } = await disk.read();
      try {
        const value = envelope.parse(data === null ? null : JSON.parse(data));
        // Only our serializer writes this format. Reject duplicate JSON keys
        // rather than letting a later occurrence erase an earlier lock.
        if (value.storeID === storeID && data === encode(value.graph) &&
            JSON.stringify(JSON.parse(value.graph)) === value.graph) return { version, data: value.graph };
      } catch {
        // Do not disclose journal contents, host IDs or parse errors.
      }
      throw Error("Missing or invalid handoff store");
    },
    write: (version, graph) => disk.write(version, encode(graph)),
  };
  return { disk, journal, directory };
}

/** First use only, in a new, empty, private directory. Never a recovery step.
 * Provisioning is intentionally separate from installation: a missing journal
 * on restart must not silently permit replay of an already executed intent. */
export async function provisionHandoffStore(options: HandoffStore): Promise<void> {
  const { disk, journal, directory } = store(options);
  const { version, data } = await disk.read();
  try {
    if (data === null && readdirSync(directory).length === 0) {
      return journal.write(version, emptyHandoffGraph);
    }
  } catch {
    // Keep filesystem diagnostics private.
  }
  throw Error("Handoff provisioning requires an empty private directory");
}

export interface HandoffSetup {
  readonly store: HandoffStore;
  readonly observation: Required<HandoffObservationPort>;
  readonly resolveCaller: HandoffCallerResolver;
  readonly correlatedSwitch?: HandoffSwitchPort;
}

/** Open an existing store after external writer handover. No host probes or
 * automatic continuation on startup. Retain the handle and dispose on unload.
 * The SDK alone supplies neither trusted RPC identity nor observation proofs. */
export async function setupHandoff(
  ctx: HandoffInstallContext & { readonly session: HandoffSessionPort },
  { store: options, observation, resolveCaller, correlatedSwitch }: HandoffSetup,
): Promise<HandoffInstall> {
  for (const key of ["active", "inbox", "receipt", "execution"] as const) {
    if (typeof observation?.[key] !== "function") throw Error("Missing handoff observation");
  }
  const host = createHandoffHost(ctx.session, observation, correlatedSwitch);
  const { journal } = store(options);
  const { version, data } = await journal.read();
  try {
    if (data === null) throw Error();
    validateHandoffGraph(data);
  } catch {
    throw Error("Invalid handoff graph");
  }
  // Identical bytes under the same complete version: trusted-file checks the
  // handover, residue and backup but never replaces the file on this path.
  await journal.write(version, data);
  return installHandoff(ctx, createHandoffCoordinator({ journal, host }), resolveCaller);
}
