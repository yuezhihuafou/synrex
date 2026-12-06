type Fields = Record<string, unknown>;
type IdentityField = "workspaceId" | "taskId";

function record(value: unknown): Fields | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
}

/** Rewrite protocol identities, never source text, log bytes or opaque payloads.
 * The separate content block also exposes coordinator handles to text-only
 * clients without editing a peer's original content or sourceResult.
 */
export function rewriteResultIdentity<T>(value: T, field: IdentityField, from: string, to: string): T {
  return rewriteResultIdentities(value, { [field]: new Map([[from, to]]) });
}

export function rewriteResultIdentities<T>(value: T, identities: Partial<Record<IdentityField, ReadonlyMap<string, string>>>): T {
  const result = record(value);
  if (!result) return value;
  const notices = new Set<string>();
  const rewriteFields = (input: Fields): Fields => {
    const output = { ...input };
    for (const field of ["workspaceId", "taskId"] as const) {
      const current = input[field];
      const next = typeof current === "string" ? identities[field]?.get(current) : undefined;
      if (next && next !== current) {
        output[field] = next;
        notices.add(`${field}=${next}`);
      }
    }
    return output;
  };
  const source = record(result.structuredContent);
  const structured = source ? rewriteFields(source) : undefined;
  if (source && structured) {
    const rewriteObservation = (value: unknown): unknown => {
      const observation = record(value);
      const origin = record(observation?.source);
      return observation && origin ? { ...observation, source: rewriteFields(origin) } : value;
    };
    if (source.observation) structured.observation = rewriteObservation(source.observation);
    if (Array.isArray(source.observations)) {
      structured.observations = source.observations.map((item) => record(item)
        ? { ...item, observation: rewriteObservation(item.observation) } : item);
    }
    for (const key of ["pendingTasks", "activeTasks", "completionNotices"]) {
      if (Array.isArray(source[key])) structured[key] = source[key].map((item) => record(item) ? rewriteFields(item) : item);
    }
    // Only a task receipt defines these nested protocol records. Arbitrary
    // detail/payload/result objects from reads and mounted tools stay opaque.
    if (typeof source.taskId === "string" && ["working", "input_required", "completed", "failed", "cancelled"].includes(String(source.status))) {
      for (const key of ["detail", "finalBarrier"]) {
        const nested = record(source[key]);
        if (nested) structured[key] = rewriteFields(nested);
      }
    }
  }
  const meta = record(result._meta);
  const card = record(meta?.card);
  const nextMeta = meta && card ? { ...meta, card: rewriteFields(card) } : meta;
  // A task_cancel receipt may contain text only. Its verified call still has a
  // coordinator task handle that must be usable by a content-only client.
  for (const [from, to] of identities.taskId ?? []) {
    if (from !== to) notices.add(`taskId=${to}`);
  }
  if (!notices.size) return value;
  return {
    ...result,
    ...(structured ? { structuredContent: structured } : {}),
    ...(nextMeta ? { _meta: nextMeta } : {}),
    content: [
      ...(Array.isArray(result.content) ? result.content : []),
      { type: "text", text: `Coordinator handles (not source content): ${[...notices].join(" ")}` },
    ],
  } as T;
}
