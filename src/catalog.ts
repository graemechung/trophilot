import type { Plugin } from "@opencode/plugin";
import { createHash } from "node:crypto";
import { CatalogModel, providerLabel, type Catalog, type Reason } from "./phase6-contract";

export function revision(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export class ReadFailure extends Error {
  constructor(readonly code: Reason) { super(code); }
}

export function catalogIndex(rows: readonly CatalogModel[]) {
  const index = new Map<string, CatalogModel>();
  for (const row of rows) {
    const key = `${row.providerID}/${row.id}`;
    if (index.has(key)) return null;
    index.set(key, row);
  }
  return index;
}

export async function readCatalog(
  ctx: Pick<Plugin.Context, "model" | "provider">,
  signal?: AbortSignal,
) {
  const [models] = await Promise.all([
    ctx.model.list({ types: ["chat"] }, { signal }), ctx.provider.list({}, { signal }),
  ]);
  // Older hosts omit the type for ordinary chat models.
  const rows = models.data.filter(m => m.type === undefined || m.type === "chat").map(m => {
    const row = CatalogModel.safeParse({
      providerID: m.providerID, providerLabel: providerLabel(m.providerID),
      id: m.id, name: m.id, enabled: m.enabled, variants: m.variants.map(v => v.id),
      defaultVariant: m.experimental?.defaultVariant ?? null,
    });
    if (!row.success) throw new ReadFailure("CATALOG_CHANGED");
    return row.data;
  });
  if (!catalogIndex(rows)) throw new ReadFailure("CATALOG_CHANGED");
  return { rows, revision: revision(rows) };
}

export async function modelCatalog(
  ctx: Pick<Plugin.Context, "model" | "provider">,
  { cursor, limit = 50 }: { cursor?: string; limit?: number },
  signal?: AbortSignal,
): Promise<{ catalog: Catalog; revision: string }> {
  const { rows, revision: hash } = await readCatalog(ctx, signal);
  let offset = 0;
  if (cursor !== undefined) {
    const match = /^([0-9a-f]{64}):([1-9]\d*)$/.exec(cursor);
    if (!match) throw new ReadFailure("INVALID_INPUT");
    if (match[1] !== hash) throw new ReadFailure("CATALOG_CHANGED");
    offset = Number(match[2]);
    if (offset >= rows.length) throw new ReadFailure("INVALID_INPUT");
  }
  const complete = offset + limit >= rows.length;
  return { revision: hash, catalog: {
    models: rows.slice(offset, offset + limit), complete,
    nextCursor: complete ? null : `${hash}:${offset + limit}`,
  } };
}
