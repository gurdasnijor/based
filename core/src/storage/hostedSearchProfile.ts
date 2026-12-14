// Only operator-configured endpoints may use the server credential.
export function hostedSearchProfile(kind: "EMBEDDING" | "RERANKER") {
  const baseUrl = process.env[`BASED_${kind}_BASE_URL`];
  const model = process.env[`BASED_${kind}_MODEL`];
  if (!baseUrl && !model) return undefined;
  if (!baseUrl || !model) throw new Error(`Set both BASED_${kind}_BASE_URL and BASED_${kind}_MODEL`);
  const now = new Date().toISOString();
  return { id: `server-${kind.toLowerCase()}`, name: kind === "EMBEDDING" ? "Vault embeddings" : "Vault reranker",
    baseUrl, model, managed: true, hasKey: Boolean(hostedSearchKey(kind)), createdAt: now, updatedAt: now };
}

export function hostedSearchKey(kind: "EMBEDDING" | "RERANKER"): string | undefined {
  return process.env[`BASED_${kind}_API_KEY`] || process.env.BASED_GATEWAY_API_KEY;
}
