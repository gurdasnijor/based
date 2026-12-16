// Traces: BASED-LANCE-CONNECT, BASED-LANCE-BROWSE, BASED-LANCE-VECTOR-SEARCH, BASED-LANCE-FTS,
//         BASED-LANCE-HYBRID, BASED-LANCE-WIRE
// File-based LanceDB needs no external service, so unlike the MSSQL suite this always runs in CI:
// it seeds a scratch table in a temp dir with @lancedb/lancedb, then drives it through the adapter.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as lancedb from "@lancedb/lancedb";
import { agentSurfaceFor, AuditStore, EmbeddingProfileStore, openDb, RerankerProfileStore, testConnection } from "@based/core";
import { LanceDbAdapter } from "@based/core/lancedb";
import type { ConnectionConfig, WireValue } from "@based/core";

const DIM = 8;
const dir = mkdtempSync(join(tmpdir(), "based-lance-"));
const noSecret = () => null;

const cfg: ConnectionConfig = {
  id: "spec-lance",
  name: "spec-lance",
  server: "",
  database: "lancedb",
  engine: "lancedb",
  authType: "lancedb-local",
  uri: dir,
  encrypt: false,
  trustServerCertificate: false,
  createdAt: "",
  updatedAt: "",
};

// A separable set of rows: row i's vector is its own signature, so a search for it returns i first.
const rows = Array.from({ length: 40 }, (_, i) => ({
  id: i,
  text: `document ${i} about ${i % 2 === 0 ? "apples" : "oranges"} and fruit`,
  vector: Array.from({ length: DIM }, (_, j) => Math.sin(i * 0.7 + j * 0.13)),
}));

beforeAll(async () => {
  const db = await lancedb.connect(dir);
  const table = await db.createTable("docs", rows, { mode: "overwrite" });
  await table.createIndex("text", { config: lancedb.Index.fts() });
});

afterAll(() => {
  // temp dir is left for the OS to reap; rm on Windows can race the still-open native handle.
});

function newAdapter(): LanceDbAdapter {
  return new LanceDbAdapter(cfg, noSecret);
}

describe("LanceDB adapter (file-based)", () => {
  test("BASED-LANCE-CONNECT: probe reports ok + a LanceDB server string; a bad dir errors", async () => {
    const good = await testConnection(cfg, noSecret);
    expect(good.ok).toBe(true);
    expect(good.serverVersion).toMatch(/LanceDB/i);

    const missing = join(dir, "nope", "does-not-exist");
    const bad = await testConnection({ ...cfg, uri: missing }, noSecret);
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/Folder not found/);
    // A typo must not leave a new, empty database behind.
    expect(existsSync(join(dir, "nope"))).toBe(false);
  });

  test("BASED-LANCE-BROWSE: listObjects returns the table; no schemas", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      expect(await a.listDatabases()).toEqual(["lancedb"]);
      expect(await a.listSchemas()).toEqual([]);
      const objects = await a.listObjects();
      expect(objects.map((o) => o.name)).toContain("docs");
      expect(objects.every((o) => o.type === "table")).toBe(true);
    } finally {
      await a.disconnect();
    }
  });

  test("BASED-LANCE-BROWSE: getTableColumns flags the vector column with its dimension", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const cols = await a.getTableColumns("", "docs");
      const byName = Object.fromEntries(cols.map((c) => [c.name, c]));
      expect(byName.text!.isVector ?? false).toBe(false);
      const vec = byName.vector!;
      expect(vec.isVector).toBe(true);
      expect(vec.vectorDimension).toBe(DIM);
      expect(vec.elementType).toMatch(/float/);
      // no primary keys in LanceDB → the editable grid stays read-only
      expect(cols.every((c) => c.isPrimaryKey === false)).toBe(true);
    } finally {
      await a.disconnect();
    }
  });

  test("BASED-LANCE-BROWSE + BASED-LANCE-WIRE: readTablePage returns rows with a summarized vector cell", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const page = await a.readTablePage("", "docs", { offset: 0, limit: 5 });
      expect(page.rows.length).toBe(5);
      expect(page.orderBy).toEqual([]);
      const vecIdx = page.columns.findIndex((c) => c.name === "vector");
      const cell = page.rows[0]![vecIdx] as Extract<WireValue, { $: "vec" }>;
      expect(cell.$).toBe("vec");
      expect(cell.dim).toBe(DIM);
      expect(cell.preview.length).toBeGreaterThan(0);
      expect(cell.preview.length).toBeLessThanOrEqual(8);
      // a second page returns different rows
      const page2 = await a.readTablePage("", "docs", { offset: 5, limit: 5 });
      expect(page2.rows[0]).not.toEqual(page.rows[0]);
    } finally {
      await a.disconnect();
    }
  });

  test("BASED-LANCE-VECTOR-SEARCH: nearest neighbour of a row's own vector is that row", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const res = await a.search!({ table: "docs", mode: "vector", vector: rows[12]!.vector, keepSize: 3 });
      const idIdx = res.columns.findIndex((c) => c.name === "id");
      expect(res.rows.length).toBe(3);
      expect(res.rows[0]![idIdx]).toBe(12);
      // the search adds a distance column
      expect(res.columns.some((c) => c.name.startsWith("_"))).toBe(true);
    } finally {
      await a.disconnect();
    }
  });

  test("BASED-LANCE-FTS: text search finds documents by keyword", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const res = await a.search!({ table: "docs", mode: "text", query: "apples", keepSize: 5 });
      expect(res.rows.length).toBeGreaterThan(0);
      const textIdx = res.columns.findIndex((c) => c.name === "text");
      for (const row of res.rows) expect(String(row[textIdx])).toContain("apples");
    } finally {
      await a.disconnect();
    }
  });

  test("BASED-LANCE-HYBRID: hybrid search returns reranked rows with a relevance score", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const res = await a.search!({ table: "docs", mode: "hybrid", query: "oranges", vector: rows[7]!.vector, keepSize: 5 });
      expect(res.rows.length).toBeGreaterThan(0);
      expect(res.columns.some((c) => c.name.includes("score") || c.name.startsWith("_"))).toBe(true);
    } finally {
      await a.disconnect();
    }
  });

  test("BASED-LANCE-HYBRID: hybrid search returns rows that carry an all-null Boolean column", async () => {
    // The column is written by Lance itself, as the pipeline's tables are. Explicit RRF reranking
    // round-trips these batches through JS Arrow, which writes an all-null Boolean with no values
    // buffer and fails; LanceDB's default hybrid fusion keeps them in Rust.
    const db = await lancedb.connect(dir);
    const flagged = await db.createTable("flagged", rows, { mode: "overwrite" });
    await flagged.addColumns([{ name: "trashed", valueSql: "CAST(NULL AS BOOLEAN)" }]);
    await flagged.createIndex("text", { config: lancedb.Index.fts() });
    flagged.close();
    const a = newAdapter();
    await a.connect();
    try {
      const res = await a.search!({ table: "flagged", mode: "hybrid", query: "oranges", vector: rows[7]!.vector, keepSize: 5 });
      expect(res.rows.length).toBe(5);
      const names = res.columns.map((c) => c.name);
      expect(names).toContain("trashed");
      expect(names).toContain("_relevance_score");
      const trashed = names.indexOf("trashed");
      for (const row of res.rows) expect(row[trashed]).toBeNull();
      expect(res.rows[0]![names.indexOf("id")]).toBe(7);
    } finally {
      await a.disconnect();
    }
  });

  test("BASED-LANCE-SEARCH-UNIFIED: where prefilter narrows vector/text/hybrid results", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const vec = await a.search!({ table: "docs", mode: "vector", vector: rows[12]!.vector, candidatePool: 40, keepSize: 40, where: "id < 20" });
      const idIdx = vec.columns.findIndex((c) => c.name === "id");
      expect(vec.rows.every((r) => (r[idIdx] as number) < 20)).toBe(true);

      const text = await a.search!({ table: "docs", mode: "text", query: "fruit", candidatePool: 40, keepSize: 40, where: "id < 10" });
      const textIdIdx = text.columns.findIndex((c) => c.name === "id");
      expect(text.rows.every((r) => (r[textIdIdx] as number) < 10)).toBe(true);
    } finally {
      await a.disconnect();
    }
  });

  test("BASED-LANCE-SEARCH-UNIFIED: floor/delta filter the final (ascending distance) score", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const unfiltered = await a.search!({ table: "docs", mode: "vector", vector: rows[3]!.vector, candidatePool: 20, keepSize: 20 });
      const distIdx = unfiltered.columns.findIndex((c) => c.name === "_distance");
      const topScore = unfiltered.rows[0]![distIdx] as number;
      const worstScore = unfiltered.rows[unfiltered.rows.length - 1]![distIdx] as number;
      expect(worstScore).toBeGreaterThan(topScore);

      // maxScoreGapFromTop: keep only rows within a tight margin of the best match
      const tight = await a.search!({ table: "docs", mode: "vector", vector: rows[3]!.vector, candidatePool: 20, keepSize: 20, maxScoreGapFromTop: 0.001 });
      expect(tight.rows.length).toBeLessThan(unfiltered.rows.length);
      for (const row of tight.rows) expect((row[distIdx] as number) - topScore).toBeLessThanOrEqual(0.001);

      // minScore: drop rows scoring worse (ascending distance) than the threshold
      const floored = await a.search!({ table: "docs", mode: "vector", vector: rows[3]!.vector, candidatePool: 20, keepSize: 20, minScore: worstScore - 0.0001 });
      expect(floored.rows.length).toBeLessThan(unfiltered.rows.length);
    } finally {
      await a.disconnect();
    }
  });

  test("BASED-LANCE-RERANK-PIPELINE: a configured reranker profile reorders and shrinks to keepSize", async () => {
    const a = newAdapter();
    await a.connect();
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { documents: string[] };
        // Score every document by how many times it mentions "oranges" — deliberately different
        // ranking than the native FTS/vector order, so we can prove the rerank step actually reorders.
        const results = body.documents.map((doc, index) => ({
          index,
          relevance_score: (doc.match(/oranges/g) ?? []).length + Math.random() * 0.001,
        }));
        return Response.json({ results });
      },
    });
    try {
      const res = await a.search!({
        table: "docs",
        mode: "text",
        query: "fruit",
        candidatePool: 40,
        keepSize: 3,
        rerankerProfile: { baseUrl: `http://127.0.0.1:${server.port}` },
      });
      expect(res.rows.length).toBe(3);
      const scoreIdx = res.columns.findIndex((c) => c.name === "_rerank_score");
      expect(scoreIdx).toBeGreaterThanOrEqual(0);
      const textIdx = res.columns.findIndex((c) => c.name === "text");
      for (const row of res.rows) expect(String(row[textIdx])).toContain("oranges");
    } finally {
      server.stop(true);
      await a.disconnect();
    }
  });

  // Traces: BASED-LANCE-RERANK-OPENAI — a reranker profile with api:"openai" scores each candidate
  // via one chat-completions call (Qwen3-Reranker yes/no logprob trick) instead of POST /rerank.
  test("BASED-LANCE-RERANK-OPENAI: openai-api profile scores documents via chat-completions logprobs", async () => {
    const a = newAdapter();
    await a.connect();
    const requests: Array<{ path: string; auth: string | null; body: Record<string, unknown> }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json()) as Record<string, unknown>;
        requests.push({ path: url.pathname, auth: req.headers.get("authorization"), body });
        const messages = body.messages as Array<{ role: string; content: string }>;
        const doc = /<Document>: (.*)$/s.exec(messages[1]!.content)?.[1] ?? "";
        const id = Number(/document (\d+)/.exec(doc)?.[1] ?? "0");
        // Orange docs are strong "yes" (higher id → slightly stronger), apple docs a weak "yes" —
        // deliberately different from the native FTS order so reordering is observable. Split the
        // yes mass across two case/whitespace variants to prove the parser sums variants.
        const pYes = doc.includes("oranges") ? 0.8 + id * 0.002 : 0.05;
        const top_logprobs = [
          { token: " yes", logprob: Math.log(pYes * 0.75) },
          { token: "Yes", logprob: Math.log(pYes * 0.25) },
          { token: " no", logprob: Math.log(Math.max(1e-9, 1 - pYes)) },
        ];
        return Response.json({
          choices: [{ message: { role: "assistant", content: "yes" }, logprobs: { content: [{ token: " yes", top_logprobs }] } }],
        });
      },
    });
    try {
      const res = await a.search!({
        table: "docs",
        mode: "text",
        query: "fruit",
        candidatePool: 20,
        keepSize: 4,
        rerankerProfile: {
          api: "openai",
          baseUrl: `http://127.0.0.1:${server.port}/v1`,
          model: "qwen3-reranker",
          apiKey: "sk-test",
          instruction: "Find documents about the queried fruit",
        },
      });

      // One request per candidate document, to /v1/chat/completions, with the scoring shape.
      expect(requests.length).toBe(20);
      for (const r of requests) {
        expect(r.path).toBe("/v1/chat/completions");
        expect(r.auth).toBe("Bearer sk-test");
        expect(r.body.model).toBe("qwen3-reranker");
        expect(r.body.max_tokens).toBe(1);
        expect(r.body.temperature).toBe(0);
        expect(r.body.logprobs).toBe(true);
        expect(r.body.top_logprobs).toBe(20);
        const messages = r.body.messages as Array<{ role: string; content: string }>;
        expect(messages[0]!.role).toBe("system");
        expect(messages[0]!.content).toContain('"yes" or "no"');
        expect(messages[1]!.role).toBe("user");
        expect(messages[1]!.content).toContain("<Instruct>: Find documents about the queried fruit");
        expect(messages[1]!.content).toContain("<Query>: fruit");
        expect(messages[1]!.content).toContain("<Document>: ");
      }

      // Reordered by _rerank_score = pYes/(pYes+pNo): oranges outrank apples, scores in (0,1) desc.
      expect(res.rows.length).toBe(4);
      const textIdx = res.columns.findIndex((c) => c.name === "text");
      for (const row of res.rows) expect(String(row[textIdx])).toContain("oranges");
      const scoreIdx = res.columns.findIndex((c) => c.name === "_rerank_score");
      expect(scoreIdx).toBeGreaterThanOrEqual(0);
      const scores = res.rows.map((row) => row[scoreIdx] as number);
      for (const s of scores) {
        expect(s).toBeGreaterThan(0);
        expect(s).toBeLessThan(1);
      }
      for (let i = 1; i < scores.length; i++) expect(scores[i]!).toBeLessThanOrEqual(scores[i - 1]!);
    } finally {
      server.stop(true);
      await a.disconnect();
    }
  });

  test("BASED-LANCE-RERANK-OPENAI: missing 'no' falls back to P(yes); topN truncates like Cohere top_n", async () => {
    const a = newAdapter();
    await a.connect();
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { messages: Array<{ content: string }> };
        const doc = /<Document>: (.*)$/s.exec(body.messages[1]!.content)?.[1] ?? "";
        const id = Number(/document (\d+)/.exec(doc)?.[1] ?? "0");
        // Only a "yes" variant in top_logprobs — the score must fall back to raw P(yes), which
        // still orders by id here.
        const top_logprobs = [{ token: "yes", logprob: Math.log(0.3 + id * 0.01) }];
        return Response.json({
          choices: [{ message: { role: "assistant", content: "yes" }, logprobs: { content: [{ token: "yes", top_logprobs }] } }],
        });
      },
    });
    try {
      const res = await a.search!({
        table: "docs",
        mode: "text",
        query: "fruit",
        candidatePool: 20,
        keepSize: 10,
        rerankerProfile: { api: "openai", baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "qwen3-reranker" },
        rerankerOptions: { topN: 5 },
      });
      // topN=5 shrinks the scored set below keepSize=10, mirroring the rerank endpoint's top_n.
      expect(res.rows.length).toBe(5);
      const idIdx = res.columns.findIndex((c) => c.name === "id");
      const ids = res.rows.map((row) => row[idIdx] as number);
      // P(yes) fallback ordering: highest ids scored highest.
      expect(ids).toEqual([...ids].sort((x, y) => y - x));
    } finally {
      server.stop(true);
      await a.disconnect();
    }
  });

  test("BASED-LANCE-RERANK-OPENAI: thinking-template and missing-logprobs responses error descriptively", async () => {
    const a = newAdapter();
    await a.connect();
    // First mode: model emits <think> as its first token (thinking-enabled chat template) so
    // neither yes nor no ever appears; second mode: server returns no logprobs at all.
    let mode: "think" | "no-logprobs" = "think";
    const attempts = new Map<string, number>();
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (mode === "no-logprobs") {
          const body = (await req.json()) as { messages: Array<{ content: string }> };
          const doc = /<Document>: (.*)$/s.exec(body.messages[1]!.content)?.[1] ?? "";
          attempts.set(doc, (attempts.get(doc) ?? 0) + 1);
          return Response.json({ choices: [{ message: { role: "assistant", content: "yes" } }] });
        }
        return Response.json({
          choices: [
            {
              message: { role: "assistant", content: "<think>" },
              logprobs: { content: [{ token: "<think>", top_logprobs: [{ token: "<think>", logprob: -0.01 }] }] },
            },
          ],
        });
      },
    });
    const params = {
      table: "docs",
      mode: "text" as const,
      query: "fruit",
      candidatePool: 5,
      keepSize: 3,
      rerankerProfile: { api: "openai" as const, baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "qwen3-reranker" },
    };
    try {
      await expect(a.search!(params)).rejects.toThrow(/yes.*no|thinking|template/i);
      mode = "no-logprobs";
      // A server that never returns logprobs still fails the search descriptively — but only
      // after each document got a retry (missing logprobs is treated as transient).
      await expect(a.search!(params)).rejects.toThrow(/logprobs/i);
      expect(attempts.size).toBeGreaterThan(0);
      for (const [, n] of attempts) expect(n).toBe(2);
    } finally {
      server.stop(true);
      await a.disconnect();
    }
  });

  test("BASED-LANCE-RERANK-OPENAI: transient per-document failures retry then degrade to score 0 without aborting", async () => {
    const a = newAdapter();
    await a.connect();
    const attempts = new Map<number, number>();
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { messages: Array<{ content: string }> };
        const doc = /<Document>: (.*)$/s.exec(body.messages[1]!.content)?.[1] ?? "";
        const id = Number(/document (\d+)/.exec(doc)?.[1] ?? "0");
        const n = (attempts.get(id) ?? 0) + 1;
        attempts.set(id, n);
        // document 0: LM Studio's flaky mode — 200 but no logprobs, on every attempt.
        if (id === 0) return Response.json({ choices: [{ message: { role: "assistant", content: "" } }] });
        // document 1: one transient 500 (HTML error page), then healthy.
        if (id === 1 && n === 1) {
          return new Response("<html><body><pre>Internal Server Error</pre></body></html>", { status: 500 });
        }
        const pYes = 0.3 + id * 0.01;
        const top_logprobs = [
          { token: "yes", logprob: Math.log(pYes) },
          { token: "no", logprob: Math.log(1 - pYes) },
        ];
        return Response.json({
          choices: [{ message: { role: "assistant", content: "yes" }, logprobs: { content: [{ token: "yes", top_logprobs }] } }],
        });
      },
    });
    try {
      const res = await a.search!({
        table: "docs",
        mode: "text",
        query: "fruit",
        candidatePool: 20,
        keepSize: 20,
        rerankerProfile: { api: "openai", baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "qwen3-reranker" },
      });
      // The search completes despite the flaky documents, with every candidate still present.
      expect(res.rows.length).toBe(20);
      const idIdx = res.columns.findIndex((c) => c.name === "id");
      const scoreIdx = res.columns.findIndex((c) => c.name === "_rerank_score");
      const byId = new Map(res.rows.map((row) => [row[idIdx] as number, row[scoreIdx] as number]));
      // document 0 never scored → retried once, then degraded to 0 (sorted last, not fatal).
      expect(attempts.get(0)).toBe(2);
      expect(byId.get(0)).toBe(0);
      expect((res.rows[res.rows.length - 1]![idIdx] as number)).toBe(0);
      // document 1's 500 was retried and absorbed — scored normally on the second attempt.
      expect(attempts.get(1)).toBe(2);
      expect(byId.get(1)!).toBeGreaterThan(0);
      // healthy documents were not retried
      expect(attempts.get(2)).toBe(1);
    } finally {
      server.stop(true);
      await a.disconnect();
    }
  });

  test("BASED-LANCE-RERANK-PIPELINE: document column heuristic prefers content names and long values over first-string; text is capped", async () => {
    const db = await lancedb.connect(dir);
    // `facts`: the first string column is an id/ref (the memory_facts failure) — the conventionally
    // named `text` column must win the heuristic anyway.
    await db.createTable(
      "facts",
      Array.from({ length: 6 }, (_, i) => ({
        source_ref: `deadbeef${i}c0ffee11579d6b693b51659666`,
        text: `passage ${i} about oranges`,
        vector: Array.from({ length: DIM }, (_, j) => Math.sin(i + j)),
      })),
      { mode: "overwrite" },
    );
    // `notes`: no conventionally-named column — the string column with the longest sampled values
    // (`details`, > 6000 chars) must beat the shorter `code`, and get capped before sending.
    await db.createTable(
      "notes",
      Array.from({ length: 4 }, (_, i) => ({
        code: `X${i}`,
        details: `note ${i} `.padEnd(7000, "y"),
        vector: Array.from({ length: DIM }, (_, j) => Math.cos(i + j)),
      })),
      { mode: "overwrite" },
    );

    const a = newAdapter();
    await a.connect();
    let captured: string[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { documents: string[] };
        captured = body.documents;
        return Response.json({ results: body.documents.map((_, index) => ({ index, relevance_score: 1 - index * 0.01 })) });
      },
    });
    const queryVec = Array.from({ length: DIM }, () => 0.5);
    const base = { mode: "vector" as const, query: "oranges", vector: queryVec, candidatePool: 4, keepSize: 4 };
    const rerankerProfile = { baseUrl: `http://127.0.0.1:${server.port}` };
    try {
      await a.search!({ ...base, table: "facts", rerankerProfile });
      expect(captured.length).toBe(4);
      for (const doc of captured) {
        expect(doc).toContain("passage");
        expect(doc).not.toContain("deadbeef");
      }

      // Explicit rerankTextColumn still always wins over the heuristic.
      await a.search!({ ...base, table: "facts", rerankerProfile, rerankTextColumn: "source_ref" });
      for (const doc of captured) expect(doc).toContain("deadbeef");

      await a.search!({ ...base, table: "notes", rerankerProfile });
      expect(captured.length).toBe(4);
      for (const doc of captured) {
        expect(doc).toContain("note");
        expect(doc).not.toMatch(/^X\d/);
        expect(doc.length).toBe(6000);
      }
    } finally {
      server.stop(true);
      await a.disconnect();
    }
  });

  test("BASED-LANCE-RERANK-OPENAI + BASED-LANCE-RERANK-PIPELINE: upstream HTML error bodies are stripped in error messages", async () => {
    const a = newAdapter();
    await a.connect();
    // 400 = misconfiguration: fails immediately (no retry, no degrade) on both api paths, with the
    // HTML error page reduced to its text before it reaches the thrown message.
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response("<html><body><pre>Bad model requested</pre></body></html>", { status: 400 }),
    });
    const base = { table: "docs", mode: "text" as const, query: "fruit", candidatePool: 5, keepSize: 3 };
    try {
      for (const rerankerProfile of [
        { api: "openai" as const, baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "qwen3-reranker" },
        { baseUrl: `http://127.0.0.1:${server.port}` },
      ]) {
        const err = await a.search!({ ...base, rerankerProfile }).then(
          () => null,
          (e) => e as Error,
        );
        expect(err).not.toBeNull();
        expect(err!.message).toContain("400");
        expect(err!.message).toContain("Bad model requested");
        expect(err!.message).not.toContain("<pre>");
        expect(err!.message).not.toContain("<html>");
      }
    } finally {
      server.stop(true);
      await a.disconnect();
    }
  });

  test("BASED-LANCE-AGENT-SURFACE: the vector_search agent tool runs end-to-end against the live table", async () => {
    const a = newAdapter();
    await a.connect();
    const audit = new AuditStore(openDb(join(mkdtempSync(join(tmpdir(), "based-lance-audit-")), "app.db")));
    const surface = agentSurfaceFor(a.capabilities, {
      getAdapter: () => a,
      connectionId: () => "spec-lance",
      database: () => "lancedb",
      audit,
    });
    try {
      const names = Object.keys(surface.tools);
      expect(names).toContain("vector_search");
      // BASED-LANCE-AGENT-SQL: local Lance sessions now get read-only DuckDB SQL too.
      expect(names).toContain("run_query");
      expect(names).not.toContain("run_mutation");
      const tool = surface.tools.vector_search as { execute: (a: unknown, b: unknown) => Promise<unknown> };
      const out = (await tool.execute({ table: "docs", vector: rows[5]!.vector, k: 2 }, {} as never)) as {
        columns?: string[];
        rows?: WireValue[][];
      };
      expect(out.columns).toContain("id");
      const idIdx = out.columns!.indexOf("id");
      expect(out.rows![0]![idIdx]).toBe(5);
    } finally {
      await a.disconnect();
    }
  });

  // Traces: BASED-LANCE-AGENT-SQL
  test("BASED-LANCE-AGENT-SQL: run_query executes read-only DuckDB SQL and refuses writes", async () => {
    const a = newAdapter();
    await a.connect();
    const audit = new AuditStore(openDb(join(mkdtempSync(join(tmpdir(), "based-lance-audit2-")), "app.db")));
    const surface = agentSurfaceFor(a.capabilities, {
      getAdapter: () => a,
      connectionId: () => "spec-lance",
      database: () => "lancedb",
      audit,
    });
    try {
      const tool = surface.tools.run_query as { execute: (a: unknown, b: unknown) => Promise<unknown> };
      const out = (await tool.execute({ sql: "SELECT count(*) AS n FROM docs" }, {} as never)) as {
        resultSets?: Array<{ columns: string[]; rows: WireValue[][] }>;
      };
      expect(out.resultSets?.[0]?.columns).toEqual(["n"]);
      expect(out.resultSets?.[0]?.rows[0]![0]).toBe(40);

      const refused = (await tool.execute({ sql: "DELETE FROM docs" }, {} as never)) as { refused?: boolean };
      expect(refused.refused).toBe(true);

      // Audit rows recorded for the read.
      const entries = audit.list("spec-lance");
      expect(entries.some((e) => e.sql.includes("count(*)"))).toBe(true);
    } finally {
      await a.disconnect();
    }
  }, 120_000);

  test("runCommands stays read-only; local execute now runs SQL (BASED-LANCE-SQL)", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const commandResult = await a.runCommands([{ sql: "x", params: [] }]);
      expect(commandResult.error).toBeTruthy();

      // Local connections run real SQL via the embedded DuckDB bridge (deep coverage lives in
      // integration.lanceSql.test.ts; cloud connections still error there too).
      const chunks: string[] = [];
      const exec = a.execute("SELECT 1 AS one", (c) => chunks.push(c.type));
      const { status } = await exec.completion;
      expect(status).toBe("ok");
      expect(chunks).toContain("resultset");
    } finally {
      await a.disconnect();
    }
  }, 120_000);
});

// Traces: BASED-LANCE-SEARCH-KNOBS
describe("BASED-LANCE-SEARCH-KNOBS: vector-query tuning knobs", () => {
  test("distanceRange bounds results; ANN knobs are no-ops on the unindexed (exact) table", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const all = await a.search!({ table: "docs", mode: "vector", vector: rows[3]!.vector, candidatePool: 40, keepSize: 40 });
      const distIdx = all.columns.findIndex((c) => c.name === "_distance");
      const scores = all.rows.map((r) => r[distIdx] as number);
      const mid = scores[Math.floor(scores.length / 2)]!;

      const bounded = await a.search!({
        table: "docs",
        mode: "vector",
        vector: rows[3]!.vector,
        candidatePool: 40,
        keepSize: 40,
        distanceRangeUpper: mid,
      });
      expect(bounded.rows.length).toBeGreaterThan(0);
      expect(bounded.rows.length).toBeLessThan(all.rows.length);
      const boundedIdx = bounded.columns.findIndex((c) => c.name === "_distance");
      for (const row of bounded.rows) expect(row[boundedIdx] as number).toBeLessThanOrEqual(mid);

      // Flat (unindexed) search: recall knobs must pass through without erroring.
      const noop = await a.search!({
        table: "docs",
        mode: "vector",
        vector: rows[3]!.vector,
        keepSize: 3,
        nprobes: 10,
        ef: 32,
        refineFactor: 2,
        bypassVectorIndex: true,
      });
      const idIdx = noop.columns.findIndex((c) => c.name === "id");
      expect(noop.rows[0]![idIdx]).toBe(3);
    } finally {
      await a.disconnect();
    }
  });

  test("postfilter with a selective where returns no more rows than the prefiltered equivalent", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const pre = await a.search!({ table: "docs", mode: "vector", vector: rows[12]!.vector, candidatePool: 40, keepSize: 40, where: "id < 5" });
      const post = await a.search!({
        table: "docs",
        mode: "vector",
        vector: rows[12]!.vector,
        candidatePool: 40,
        keepSize: 40,
        where: "id < 5",
        postfilter: true,
      });
      const idIdx = post.columns.findIndex((c) => c.name === "id");
      expect(post.rows.every((r) => (r[idIdx] as number) < 5)).toBe(true);
      expect(post.rows.length).toBeLessThanOrEqual(pre.rows.length);
    } finally {
      await a.disconnect();
    }
  });

  test("any vector-only knob with mode:text errors descriptively without querying", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      await expect(a.search!({ table: "docs", mode: "text", query: "apples", nprobes: 8 })).rejects.toThrow(/vector or hybrid/);
      await expect(a.search!({ table: "docs", mode: "text", query: "apples", distanceRangeUpper: 1 })).rejects.toThrow(/vector or hybrid/);
    } finally {
      await a.disconnect();
    }
  });

  test("agent vector_search forwards rerankTopN as top_n; text_search's schema omits the vector knobs", async () => {
    const a = newAdapter();
    await a.connect();
    const audit = new AuditStore(openDb(join(mkdtempSync(join(tmpdir(), "based-lance-knobs-")), "app.db")));
    let seenTopN: number | undefined;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { documents: string[]; top_n?: number };
        seenTopN = body.top_n;
        return Response.json({ results: body.documents.map((_, index) => ({ index, relevance_score: 1 - index * 0.01 })) });
      },
    });
    const surface = agentSurfaceFor(a.capabilities, {
      getAdapter: () => a,
      connectionId: () => "spec-lance",
      database: () => "lancedb",
      audit,
      rerankerProfiles: undefined,
    });
    try {
      const vectorTool = surface.tools.vector_search as {
        inputSchema: { shape: Record<string, unknown> };
        execute: (a: unknown, b: unknown) => Promise<unknown>;
      };
      // The knobs live on vector_search under one nested `tuning` object and are absent from
      // text_search entirely. Nested, not flat: the schema-compat layer marks every top-level
      // property required with anyOf:[...,null], and a model under that pressure fills plausible
      // values rather than nulls — eight flat knobs meant eight spurious values on unindexed tables.
      const vectorFields = Object.keys(vectorTool.inputSchema.shape);
      expect(vectorFields).toEqual(expect.arrayContaining(["tuning", "rerankTopN", "rerankTextColumn", "vectorColumn"]));
      const tuningShape = Object.keys(
        (vectorTool.inputSchema.shape.tuning as { _def: { innerType: { shape: Record<string, unknown> } } })._def.innerType.shape,
      );
      expect(tuningShape).toEqual(
        expect.arrayContaining(["nprobes", "ef", "refineFactor", "distanceType", "postfilter", "bypassVectorIndex", "distanceRangeLower", "distanceRangeUpper"]),
      );
      const textTool = surface.tools.text_search as { inputSchema: { shape: Record<string, unknown> } };
      const textFields = Object.keys(textTool.inputSchema.shape);
      expect(textFields).not.toContain("tuning");
      for (const knob of ["nprobes", "ef", "refineFactor", "distanceType", "postfilter", "bypassVectorIndex", "distanceRangeLower", "distanceRangeUpper"]) {
        expect(textFields).not.toContain(knob);
      }
      expect(textFields).toContain("rerankTopN"); // rerank fields are mode-independent

      // rerankTopN flows through the tool → adapter → rerank endpoint as top_n. The tool path
      // resolves profiles via stores; call the adapter directly with the resolved profile plus the
      // same option mapping the tool builds, exercising the wire-visible contract.
      const res = await a.search!({
        table: "docs",
        mode: "vector",
        vector: rows[9]!.vector,
        candidatePool: 20,
        keepSize: 3,
        query: "fruit",
        rerankerProfile: { baseUrl: `http://127.0.0.1:${server.port}` },
        rerankerOptions: { topN: 7 },
      });
      expect(res.rows.length).toBe(3);
      expect(seenTopN).toBe(7);
    } finally {
      server.stop(true);
      await a.disconnect();
    }
  });
});

// Traces: BASED-LANCE-CONN-DEFAULT-PROFILES, BASED-LANCE-PROFILE-DISCOVERY, BASED-LANCE-EMBED-DIM-GUARD
// The agent can neither invent a profile uuid nor be expected to pass one on every call, so a text
// query falls back to the *connection's* embedding profile — while its reranker stays opt-in,
// because an openai-api reranker costs one chat completion per candidate.
describe("BASED-LANCE-CONN-DEFAULT-PROFILES: connection-scoped profile defaults", () => {
  /** An OpenAI-compatible /v1/embeddings stub that always returns row 12's vector, so a successful
   *  embed is observable as "id 12 came back first". */
  function embedServer(vector: number[] = rows[12]!.vector) {
    return Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (!url.pathname.endsWith("/embeddings")) return new Response("not found", { status: 404 });
        const body = (await req.json()) as { input?: unknown };
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        return Response.json({
          data: inputs.map((_, index) => ({ object: "embedding", index, embedding: vector })),
          model: "stub-embed",
          usage: { prompt_tokens: 1, total_tokens: 1 },
        });
      },
    });
  }

  function stores() {
    const db = openDb(join(mkdtempSync(join(tmpdir(), "based-lance-profiles-")), "app.db"));
    return {
      embeddingProfiles: new EmbeddingProfileStore(db),
      rerankerProfiles: new RerankerProfileStore(db),
      audit: new AuditStore(db),
    };
  }

  test("a text query with no embeddingProfileId embeds via the connection's default profile", async () => {
    const a = newAdapter();
    await a.connect();
    const server = embedServer();
    const { embeddingProfiles, rerankerProfiles, audit } = stores();
    const embed = embeddingProfiles.save({ name: "local", baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "stub-embed" });
    try {
      const surface = agentSurfaceFor(a.capabilities, {
        getAdapter: () => a,
        connectionId: () => "spec-lance",
        database: () => "lancedb",
        audit,
        embeddingProfiles,
        rerankerProfiles,
        getEmbeddingKey: () => null,
        getRerankerKey: () => null,
        defaultEmbeddingProfileId: () => embed.id,
        defaultRerankerProfileId: () => null,
      });
      const tool = surface.tools.vector_search as { execute: (a: unknown, b: unknown) => Promise<unknown> };
      const out = (await tool.execute({ table: "docs", query: "anything at all", k: 2 }, {} as never)) as {
        columns?: string[];
        rows?: WireValue[][];
        error?: string;
      };
      expect(out.error).toBeUndefined();
      const idIdx = out.columns!.indexOf("id");
      expect(out.rows![0]![idIdx]).toBe(12);
    } finally {
      server.stop(true);
      await a.disconnect();
    }
  });

  test("the connection's reranker is advertised but never auto-applied to a search", async () => {
    const a = newAdapter();
    await a.connect();
    const server = embedServer();
    let rerankCalls = 0;
    const rerankServer = Bun.serve({
      port: 0,
      async fetch(req) {
        rerankCalls++;
        const body = (await req.json()) as { documents: string[] };
        return Response.json({ results: body.documents.map((_, index) => ({ index, relevance_score: index })) });
      },
    });
    const { embeddingProfiles, rerankerProfiles, audit } = stores();
    const embed = embeddingProfiles.save({ name: "local", baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "stub-embed" });
    const rrk = rerankerProfiles.save({ name: "reranker", baseUrl: `http://127.0.0.1:${rerankServer.port}`, model: "" });
    try {
      const surface = agentSurfaceFor(a.capabilities, {
        getAdapter: () => a,
        connectionId: () => "spec-lance",
        database: () => "lancedb",
        audit,
        embeddingProfiles,
        rerankerProfiles,
        getEmbeddingKey: () => null,
        getRerankerKey: () => null,
        defaultEmbeddingProfileId: () => embed.id,
        defaultRerankerProfileId: () => rrk.id,
      });
      const tool = surface.tools.vector_search as { execute: (a: unknown, b: unknown) => Promise<unknown> };

      const implicit = (await tool.execute({ table: "docs", query: "fruit", k: 3 }, {} as never)) as { columns?: string[] };
      expect(implicit.columns).not.toContain("_rerank_score");
      expect(rerankCalls).toBe(0);

      // Passing the id explicitly (what the agent does after list_search_profiles) does rerank.
      const explicit = (await tool.execute({ table: "docs", query: "fruit", k: 3, rerankerProfileId: rrk.id }, {} as never)) as {
        columns?: string[];
      };
      expect(explicit.columns).toContain("_rerank_score");
      expect(rerankCalls).toBe(1);
    } finally {
      server.stop(true);
      rerankServer.stop(true);
      await a.disconnect();
    }
  });

  test("a dangling default (profile since deleted) degrades to the no-profile guidance, not 'Unknown profile'", async () => {
    const a = newAdapter();
    await a.connect();
    const { embeddingProfiles, rerankerProfiles, audit } = stores();
    try {
      const surface = agentSurfaceFor(a.capabilities, {
        getAdapter: () => a,
        connectionId: () => "spec-lance",
        database: () => "lancedb",
        audit,
        embeddingProfiles,
        rerankerProfiles,
        getEmbeddingKey: () => null,
        getRerankerKey: () => null,
        defaultEmbeddingProfileId: () => "deleted-profile-id",
        defaultRerankerProfileId: () => null,
      });
      const tool = surface.tools.vector_search as { execute: (a: unknown, b: unknown) => Promise<unknown> };
      const out = (await tool.execute({ table: "docs", query: "fruit" }, {} as never)) as { error?: string };
      expect(out.error).toBeTruthy();
      expect(out.error).not.toMatch(/unknown embedding profile/i);
      expect(out.error).toMatch(/embedding profile/i);

      // An explicitly-passed unknown id is the model guessing — that still errors by name.
      const guessed = (await tool.execute({ table: "docs", query: "fruit", embeddingProfileId: "made-up" }, {} as never)) as {
        error?: string;
      };
      expect(guessed.error).toMatch(/unknown embedding profile/i);
    } finally {
      await a.disconnect();
    }
  });

  test("BASED-LANCE-PROFILE-DISCOVERY: list_search_profiles reports profiles, flags the connection's defaults, and leaks no keys", async () => {
    const a = newAdapter();
    await a.connect();
    const { embeddingProfiles, rerankerProfiles, audit } = stores();
    const embed1 = embeddingProfiles.save({ name: "lm-studio", baseUrl: "http://127.0.0.1:1234/v1", model: "nomic-embed-text", apiKey: "sk-embed" });
    embeddingProfiles.save({ name: "openai", baseUrl: "https://api.openai.com/v1", model: "text-embedding-3-small" });
    const rrk = rerankerProfiles.save({ name: "qwen", baseUrl: "http://127.0.0.1:1234/v1", model: "qwen3-reranker", api: "openai" });
    // A profile saved before `api` existed — must report the default wire shape, not undefined.
    rerankerProfiles.save({ name: "legacy", baseUrl: "http://127.0.0.1:9999", model: "" });
    try {
      const surface = agentSurfaceFor(a.capabilities, {
        getAdapter: () => a,
        connectionId: () => "spec-lance",
        database: () => "lancedb",
        audit,
        embeddingProfiles,
        rerankerProfiles,
        getEmbeddingKey: () => "sk-embed",
        getRerankerKey: () => null,
        defaultEmbeddingProfileId: () => embed1.id,
        defaultRerankerProfileId: () => rrk.id,
      });
      const tool = surface.tools.list_search_profiles as { execute: (a: unknown, b: unknown) => Promise<unknown> };
      const out = (await tool.execute({}, {} as never)) as {
        embedding: Array<{ id: string; name: string; model: string; isConnectionDefault: boolean }>;
        reranker: Array<{ id: string; name: string; model: string; api?: string; isConnectionDefault: boolean }>;
      };

      expect(out.embedding.map((p) => p.name).sort()).toEqual(["lm-studio", "openai"]);
      expect(out.embedding.find((p) => p.id === embed1.id)!.isConnectionDefault).toBe(true);
      expect(out.embedding.find((p) => p.name === "openai")!.isConnectionDefault).toBe(false);
      expect(out.embedding.find((p) => p.id === embed1.id)!.model).toBe("nomic-embed-text");
      expect(out.reranker.map((p) => p.name).sort()).toEqual(["legacy", "qwen"]);
      expect(out.reranker.find((p) => p.id === rrk.id)!.isConnectionDefault).toBe(true);
      expect(out.reranker.find((p) => p.id === rrk.id)!.api).toBe("openai");
      expect(out.reranker.find((p) => p.name === "legacy")!.api).toBe("rerank");
      expect(out.reranker.find((p) => p.name === "legacy")!.isConnectionDefault).toBe(false);

      // No key material of any kind reaches the model.
      const serialized = JSON.stringify(out);
      expect(serialized).not.toContain("sk-embed");
      expect(serialized).not.toContain("apiKey");
    } finally {
      await a.disconnect();
    }
  });

  test("BASED-LANCE-EMBED-DIM-GUARD: a query vector that matches no vector column fails before LanceDB, naming both dimensions", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const err = await a
        .search!({ table: "docs", mode: "vector", vector: [1, 2, 3], keepSize: 3 })
        .then(() => null, (e) => e as Error);
      expect(err).not.toBeNull();
      // The guard's own message, not LanceDB's ("No vector column found to match…").
      expect(err!.message).toMatch(/query vector has 3 dimensions/i);
      expect(err!.message).toContain("vector"); // the column name
      expect(err!.message).toContain(String(DIM)); // expected dim

      // The right length is unaffected.
      const ok = await a.search!({ table: "docs", mode: "vector", vector: rows[4]!.vector, keepSize: 1 });
      const idIdx = ok.columns.findIndex((c) => c.name === "id");
      expect(ok.rows[0]![idIdx]).toBe(4);
    } finally {
      await a.disconnect();
    }
  });

  test("BASED-LANCE-EMBED-DIM-GUARD: an embedded query of the wrong dimension names the profile's model", async () => {
    const a = newAdapter();
    await a.connect();
    // A profile whose endpoint returns 4 floats against an 8-dim column — the realistic mistake once
    // a connection has a default: right-looking config, wrong model.
    const server = embedServer([0.1, 0.2, 0.3, 0.4]);
    const { embeddingProfiles, rerankerProfiles, audit } = stores();
    const embed = embeddingProfiles.save({ name: "wrong-dim", baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "half-size-embed" });
    try {
      const surface = agentSurfaceFor(a.capabilities, {
        getAdapter: () => a,
        connectionId: () => "spec-lance",
        database: () => "lancedb",
        audit,
        embeddingProfiles,
        rerankerProfiles,
        getEmbeddingKey: () => null,
        getRerankerKey: () => null,
        defaultEmbeddingProfileId: () => embed.id,
        defaultRerankerProfileId: () => null,
      });
      const tool = surface.tools.vector_search as { execute: (a: unknown, b: unknown) => Promise<unknown> };
      const out = (await tool.execute({ table: "docs", query: "fruit" }, {} as never)) as { error?: string };
      expect(out.error).toMatch(/query vector has 4 dimensions/i);
      expect(out.error).toContain("half-size-embed");
      expect(out.error).toContain(String(DIM));
    } finally {
      server.stop(true);
      await a.disconnect();
    }
  });

  test("BASED-LANCE-EMBED-DIM-GUARD: a table with no vector column is left to LanceDB (no new error)", async () => {
    const db = await lancedb.connect(dir);
    await db.createTable("plain", [{ id: 1, text: "no vectors here" }], { mode: "overwrite" });
    const a = newAdapter();
    await a.connect();
    try {
      const err = await a
        .search!({ table: "plain", mode: "vector", vector: [1, 2, 3], keepSize: 1 })
        .then(() => null, (e) => e as Error);
      // Still fails (there is nothing to search), but with LanceDB's error — not the guard's.
      expect(err).not.toBeNull();
      expect(err!.message).not.toMatch(/query vector has/i);
      expect(err!.message).toMatch(/no vector column/i);
    } finally {
      await a.disconnect();
    }
  });
});

// Traces: BASED-LANCE-VECTOR-METRIC
describe("BASED-LANCE-VECTOR-METRIC: index metric on vector columns", () => {
  test("unindexed vector column reports vectorMetric null", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const cols = await a.getTableColumns("", "docs");
      expect(cols.find((c) => c.name === "vector")!.vectorMetric ?? null).toBeNull();
    } finally {
      await a.disconnect();
    }
  });

  test("an ANN-indexed vector column reports its metric; the lookup memoizes per connection", async () => {
    const metricDir = mkdtempSync(join(tmpdir(), "based-lance-metric-"));
    const db = await lancedb.connect(metricDir);
    // 256 rows so IVF kmeans training has enough data; self-skip if training still refuses.
    const bigRows = Array.from({ length: 256 }, (_, i) => ({
      id: i,
      vector: Array.from({ length: DIM }, (_, j) => Math.sin(i * 0.31 + j * 0.7)),
    }));
    const table = await db.createTable("indexed", bigRows, { mode: "overwrite" });
    try {
      await table.createIndex("vector", { config: lancedb.Index.ivfPq({ distanceType: "cosine", numPartitions: 2, numSubVectors: 2 }) });
    } catch (err) {
      console.warn(`[BASED-LANCE-VECTOR-METRIC] self-skip: index training failed on the small fixture (${err})`);
      return;
    }
    const a = new LanceDbAdapter({ ...cfg, uri: metricDir }, noSecret);
    await a.connect();
    try {
      const cols = await a.getTableColumns("", "indexed");
      expect(cols.find((c) => c.name === "vector")!.vectorMetric).toBe("cosine");

      // Memoization: drop the index behind the adapter's back — the cached metric must survive
      // within this connection (getTableColumns must not re-run the introspection).
      const raw = await db.openTable("indexed");
      const indices = await raw.listIndices();
      for (const idx of indices) await raw.dropIndex(idx.name);
      const again = await a.getTableColumns("", "indexed");
      expect(again.find((c) => c.name === "vector")!.vectorMetric).toBe("cosine");
    } finally {
      await a.disconnect();
    }
  }, 120_000);
});

// Traces: BASED-SCRIPT-OBJECT (LanceDB half) — merged into describe_table, which is the same tool
// name SQL Server uses; the pyarrow snippet is one `format` of it rather than a separate tool with
// an SSMS-heritage name that says nothing about what it returns.
describe("BASED-SCRIPT-OBJECT: lance describe_table tool", () => {
  test("describes the seeded table and lists valid names on an unknown one", async () => {
    const a = newAdapter();
    await a.connect();
    const audit = new AuditStore(openDb(join(mkdtempSync(join(tmpdir(), "based-lance-script-")), "app.db")));
    const surface = agentSurfaceFor(a.capabilities, {
      getAdapter: () => a,
      connectionId: () => "spec-lance",
      database: () => "lancedb",
      audit,
    });
    try {
      const tool = surface.tools.describe_table as { execute: (a: unknown, b: unknown) => Promise<unknown> };
      // Default format is "columns": the plain column list, replacing the old get_schema(table).
      const columns = (await tool.execute({ table: "docs" }, {} as never)) as { columns?: Array<{ name: string; isVector?: boolean }> };
      expect(columns.columns?.some((c) => c.name === "id")).toBe(true);
      expect(columns.columns?.some((c) => c.isVector)).toBe(true);

      const out = (await tool.execute({ table: "docs", format: "pyarrow" }, {} as never)) as { description?: string };
      expect(out.description).toContain("table docs");
      expect(out.description).toContain(`vector[${DIM}]`);
      expect(out.description).toContain("pa.schema([");

      const missing = (await tool.execute({ table: "nope", format: "pyarrow" }, {} as never)) as { error?: string; validNames?: string[] };
      expect(missing.error).toBeTruthy();
      expect(missing.validNames).toContain("docs");
    } finally {
      await a.disconnect();
    }
  });
});

// Traces: BASED-AGENT-EXPORT
describe("BASED-AGENT-EXPORT: export_data tool end-to-end", () => {
  test("exports the seeded table to a real CSV, audits the read, and refuses a mutating sql", async () => {
    const a = newAdapter();
    await a.connect();
    const exportDir = mkdtempSync(join(tmpdir(), "based-lance-export-"));
    const audit = new AuditStore(openDb(join(mkdtempSync(join(tmpdir(), "based-lance-export-audit-")), "app.db")));
    const surface = agentSurfaceFor(a.capabilities, {
      getAdapter: () => a,
      connectionId: () => "spec-lance",
      database: () => "lancedb",
      audit,
      exportDir: () => exportDir,
    });
    try {
      const tool = surface.tools.export_data as { execute: (a: unknown, b: unknown) => Promise<unknown> };
      const out = (await tool.execute({ format: "csv", table: "docs" }, {} as never)) as {
        path?: string;
        rowCount?: number;
        truncated?: boolean;
      };
      expect(out.path).toBeTruthy();
      expect(out.path!.startsWith(exportDir)).toBe(true);
      expect(out.rowCount).toBe(40);
      expect(out.truncated).toBe(false);
      const written = await Bun.file(out.path!).text();
      expect(written.split("\r\n")[0]).toBe("id,text,vector");

      const entries = audit.list("spec-lance");
      expect(entries.some((e) => e.kind === "read" && e.sql.includes("export_data(csv"))).toBe(true);

      const refused = (await tool.execute({ format: "csv", sql: "DELETE FROM docs" }, {} as never)) as { refused?: boolean };
      expect(refused.refused).toBe(true);

      const both = (await tool.execute({ format: "csv", sql: "SELECT 1", table: "docs" }, {} as never)) as { error?: string };
      expect(both.error).toContain("exactly one");
    } finally {
      await a.disconnect();
    }
  }, 120_000);
});

describe("BASED-LANCE-BASEFOLDER: base folder holding several LanceDB directories", () => {
  const baseDir = mkdtempSync(join(tmpdir(), "based-lance-base-"));
  const emptyBaseDir = mkdtempSync(join(tmpdir(), "based-lance-empty-"));

  const baseCfg: ConnectionConfig = { ...cfg, id: "spec-lance-base", name: "spec-lance-base", uri: baseDir };

  beforeAll(async () => {
    const alpha = await lancedb.connect(join(baseDir, "alpha.lancedb"));
    await alpha.createTable("items", [{ id: 1, vector: [0, 1, 2, 3] }], { mode: "overwrite" });

    const beta = await lancedb.connect(join(baseDir, "beta.lancedb"));
    await beta.createTable("widgets", [{ id: 1, vector: [4, 5, 6, 7] }], { mode: "overwrite" });

    // Two different subfolders each with a table of the same name — exercises the ambiguous-name error.
    const gamma = await lancedb.connect(join(baseDir, "gamma.lancedb"));
    await gamma.createTable("shared", [{ id: 1 }], { mode: "overwrite" });
    const delta = await lancedb.connect(join(baseDir, "delta.lancedb"));
    await delta.createTable("shared", [{ id: 2 }], { mode: "overwrite" });

    // A subfolder that is not a LanceDB directory at all — must be silently skipped, not error.
    mkdirSync(join(baseDir, "notes"));
    writeFileSync(join(baseDir, "notes", "readme.txt"), "not a database");
  });

  function newBaseAdapter(): LanceDbAdapter {
    return new LanceDbAdapter(baseCfg, noSecret);
  }

  test("auto-detects subfolders and flattens their tables with schema = subfolder name", async () => {
    const a = newBaseAdapter();
    await a.connect();
    try {
      expect(await a.listSchemas()).toEqual(["alpha.lancedb", "beta.lancedb", "delta.lancedb", "gamma.lancedb"]);
      const objects = await a.listObjects();
      expect(objects).toContainEqual({ schema: "alpha.lancedb", name: "items", type: "table" });
      expect(objects).toContainEqual({ schema: "beta.lancedb", name: "widgets", type: "table" });
    } finally {
      await a.disconnect();
    }
  });

  test("getTableColumns/readTablePage given a schema route to that subfolder's table", async () => {
    const a = newBaseAdapter();
    await a.connect();
    try {
      const cols = await a.getTableColumns("alpha.lancedb", "items");
      expect(cols.map((c) => c.name)).toContain("vector");
      const page = await a.readTablePage("beta.lancedb", "widgets", { offset: 0, limit: 10 });
      expect(page.rows.length).toBe(1);
    } finally {
      await a.disconnect();
    }
  });

  test("search resolves a table name that's unique across subfolders without a schema", async () => {
    const a = newBaseAdapter();
    await a.connect();
    try {
      const res = await a.search!({ table: "items", mode: "vector", vector: [0, 1, 2, 3], keepSize: 1 });
      expect(res.rows.length).toBe(1);
    } finally {
      await a.disconnect();
    }
  });

  test("BASED-AGENT-SCHEMA-CTX: get_schema tool omits schema without falling back to 'dbo'", async () => {
    const a = newBaseAdapter();
    await a.connect();
    const audit = new AuditStore(openDb(join(mkdtempSync(join(tmpdir(), "based-lance-audit-")), "app.db")));
    const surface = agentSurfaceFor(a.capabilities, {
      getAdapter: () => a,
      connectionId: () => "spec-lance-base",
      database: () => "lancedb",
      audit,
    });
    try {
      const tool = surface.tools.describe_table as { execute: (a: unknown, b: unknown) => Promise<{ columns: unknown[] }> };
      // "items" is unique to alpha.lancedb; omitting schema must search every subfolder, not throw
      // "Unknown LanceDB folder: dbo" the way a hardcoded SQL-Server default would.
      const out = await tool.execute({ table: "items" }, {} as never);
      expect(out.columns.length).toBeGreaterThan(0);
    } finally {
      await a.disconnect();
    }
  });

  test("a table name absent from every subfolder throws a clear error", async () => {
    const a = newBaseAdapter();
    await a.connect();
    try {
      await expect(a.getTableColumns("", "nope")).rejects.toThrow(/not found/i);
    } finally {
      await a.disconnect();
    }
  });

  test("a table name present in more than one subfolder throws an ambiguous error", async () => {
    const a = newBaseAdapter();
    await a.connect();
    try {
      await expect(a.getTableColumns("", "shared")).rejects.toThrow(/multiple folders/i);
    } finally {
      await a.disconnect();
    }
  });

  test("a non-empty directory with no LanceDB tables anywhere fails to connect", async () => {
    // A truly empty dir now bootstraps as an empty database (BASED-LANCE-CONNECT); the refusal is
    // for pointing a connection at a populated folder that just isn't a database.
    writeFileSync(join(emptyBaseDir, "stray.txt"), "not a database");
    const a = new LanceDbAdapter({ ...cfg, id: "spec-lance-empty", uri: emptyBaseDir }, noSecret);
    await expect(a.connect()).rejects.toThrow(/no lancedb tables found/i);
  });

  test("connect() rejects a directory that is itself a single table's .lance folder, not a base folder", async () => {
    const soloDir = mkdtempSync(join(tmpdir(), "based-lance-solo-"));
    const soloDb = await lancedb.connect(soloDir);
    await soloDb.createTable("memory_facts", [{ id: 1, vector: [0, 1] }], { mode: "overwrite" });
    const tableDir = join(soloDir, "memory_facts.lance");

    const a = new LanceDbAdapter({ ...cfg, id: "spec-lance-solo", uri: tableDir }, noSecret);
    await expect(a.connect()).rejects.toThrow(/looks like a single LanceDB table directory/i);
  });

  test("a stray top-level 'data' folder (mimicking Lance fragment internals) is never surfaced as a schema", async () => {
    const dataDir = join(baseDir, "data");
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, "0001101110110001101010007a2ad444fa8b811761e4f342a9.lance"), "");

    const a = newBaseAdapter();
    await a.connect();
    try {
      expect(await a.listSchemas()).not.toContain("data");
      const objects = await a.listObjects();
      expect(objects.some((o) => o.schema === "data")).toBe(false);
    } finally {
      await a.disconnect();
    }
  });
});

// Traces: BASED-EMBED-VECTORS — raw full-precision vector sample for the Embeddings view. Uses a
// dedicated table whose dimension (16) exceeds the wire preview cap (8) so these tests prove the
// sample carries FULL vectors, not the summarized {$:"vec"} preview.
const EDIM = 16;
const embedComponent = (id: number, j: number) => Math.cos(id * 0.31 + j * 0.17);

describe("BASED-EMBED-VECTORS: raw vector sample (readVectorSample)", () => {
  beforeAll(async () => {
    const db = await lancedb.connect(dir);
    const embedRows = Array.from({ length: 120 }, (_, i) => ({
      id: i,
      text: `note ${i} on ${i % 3 === 0 ? "billing" : i % 3 === 1 ? "shipping" : "returns"}`,
      vector: Array.from({ length: EDIM }, (_, j) => embedComponent(i, j)),
    }));
    await db.createTable("embed_docs", embedRows, { mode: "overwrite" });
  });

  test("returns full-precision vectors with dim/count/totalRows and aligned non-vector cells", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const s = await a.readVectorSample!("", "embed_docs", { column: "vector", limit: 500 });
      expect(s.dim).toBe(EDIM);
      expect(s.totalRows).toBe(120);
      expect(s.count).toBe(120);
      expect(s.sampled).toBe(false);
      expect(s.vectors.length).toBe(120 * EDIM);
      const idIdx = s.columns.findIndex((c) => c.name === "id");
      const textIdx = s.columns.findIndex((c) => c.name === "text");
      expect(idIdx).toBeGreaterThanOrEqual(0);
      // the vector column itself is carried in the float block, not duplicated in the cells
      expect(s.columns.some((c) => c.name === "vector")).toBe(false);
      for (let r = 0; r < s.count; r++) {
        const id = Number(s.rows[r]![idIdx]);
        // components PAST the 8-float preview cap must be present and exact
        for (let j = 0; j < EDIM; j++) {
          const v = s.vectors[r * EDIM + j]!;
          expect(Number.isFinite(v)).toBe(true);
          expect(v).toBeCloseTo(embedComponent(id, j), 5);
        }
        expect(String(s.rows[r]![textIdx])).toContain(`note ${id} `);
      }
    } finally {
      await a.disconnect();
    }
  });

  test("limit below totalRows samples across the table and sets sampled:true", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const s = await a.readVectorSample!("", "embed_docs", { column: "vector", limit: 30 });
      expect(s.count).toBeLessThanOrEqual(30);
      expect(s.count).toBeGreaterThan(0);
      expect(s.totalRows).toBe(120);
      expect(s.sampled).toBe(true);
      expect(s.vectors.length).toBe(s.count * EDIM);
      // strided sampling should reach past the first `limit` rows of insert order
      const idIdx = s.columns.findIndex((c) => c.name === "id");
      const maxId = Math.max(...s.rows.map((r) => Number(r[idIdx])));
      expect(maxId).toBeGreaterThan(30);
    } finally {
      await a.disconnect();
    }
  });

  test("the adapter row cap clamps the requested limit", async () => {
    const a = new LanceDbAdapter(cfg, noSecret, { rowCap: 10 });
    await a.connect();
    try {
      const s = await a.readVectorSample!("", "embed_docs", { column: "vector", limit: 5000 });
      expect(s.count).toBeLessThanOrEqual(10);
      expect(s.sampled).toBe(true);
    } finally {
      await a.disconnect();
    }
  });

  test("a non-vector column is rejected", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      await expect(a.readVectorSample!("", "embed_docs", { column: "text", limit: 10 })).rejects.toThrow(/vector/i);
    } finally {
      await a.disconnect();
    }
  });

  test("long text cells are capped to textCap characters", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const s = await a.readVectorSample!("", "embed_docs", { column: "vector", limit: 5, textCap: 4 });
      const textIdx = s.columns.findIndex((c) => c.name === "text");
      for (const row of s.rows) expect(String(row[textIdx]).length).toBeLessThanOrEqual(4);
    } finally {
      await a.disconnect();
    }
  });
});

// Traces: BASED-INDEX-INTROSPECT, BASED-LANCE-SCAN, BASED-LANCE-VECTOR-COLUMN
// The capabilities added alongside the capability-discovery work. Each closes a gap where the agent
// previously had no legitimate way to learn something it needed: which index type exists (so which
// tuning knob is even live), how many rows there are, how to fetch rows by id, and which embedding
// column to search on a table with more than one.
describe("BASED-INDEX-INTROSPECT: index metadata reaches the adapter surface", () => {
  test("getIndexes reports the seeded FTS index with its type and row coverage", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const indexes = await a.getIndexes!("", "docs");
      expect(indexes.length).toBeGreaterThan(0);
      const fts = indexes.find((i) => i.keyColumns[0]?.name === "text");
      expect(fts).toBeDefined();
      // The index type is the whole point: nprobes only applies to IVF and ef only to HNSW, so
      // without this the agent sets both and concludes the knob does nothing.
      expect(fts!.typeDesc).toBeTruthy();
      // numIndexedRows/numUnindexedRows come from the same indexStats call that already ran for the
      // vector metric and used to be discarded.
      expect(typeof fts!.numIndexedRows === "number" || fts!.numIndexedRows === null).toBe(true);
    } finally {
      await a.disconnect();
    }
  });

  test("a table with no indexes reports an empty list, not an error", async () => {
    // Absence is the actionable fact: text/hybrid search cannot run without an FTS index.
    const a = newAdapter();
    await a.connect();
    try {
      expect(await a.getIndexes!("", "plain")).toEqual([]);
    } finally {
      await a.disconnect();
    }
  });

  test("the agent's get_indexes explains what an empty list means for search", async () => {
    const a = newAdapter();
    await a.connect();
    const audit = new AuditStore(openDb(join(mkdtempSync(join(tmpdir(), "based-lance-idx-")), "app.db")));
    const surface = agentSurfaceFor(a.capabilities, {
      getAdapter: () => a,
      connectionId: () => "spec-lance",
      database: () => "lancedb",
      audit,
    });
    try {
      const tool = surface.tools.get_indexes as { execute: (x: unknown, y: unknown) => Promise<unknown> };
      const none = (await tool.execute({ table: "plain" }, {} as never)) as { indexes: unknown[]; note?: string };
      expect(none.indexes).toEqual([]);
      expect(none.note).toContain("full-text index");

      const some = (await tool.execute({ table: "docs" }, {} as never)) as { indexes: unknown[]; note?: string };
      expect(some.indexes.length).toBeGreaterThan(0);
      expect(some.note).toBeUndefined();
    } finally {
      await a.disconnect();
    }
  });

  test("index introspection is memoized per table across calls", async () => {
    // getTableColumns runs on every page read and every search; the metric lookup shares this cache.
    const a = newAdapter();
    await a.connect();
    try {
      const first = await a.getIndexes!("", "docs");
      const second = await a.getIndexes!("", "docs");
      expect(second).toBe(first); // same array identity ⇒ served from the cache
    } finally {
      await a.disconnect();
    }
  });
});

describe("BASED-LANCE-SCAN: filtered scan, counting, and take-by-key", () => {
  test("readTablePage honours a where predicate and returns rows in table order", async () => {
    // The gap this closes: on a cloud connection there is no SQL, so before this the only way to
    // ask "rows where id < 5" was to abuse vector_search with a throwaway query — which returns
    // ANN-ordered results, not the rows.
    const a = newAdapter();
    await a.connect();
    try {
      const page = await a.readTablePage("", "docs", { offset: 0, limit: 100, where: "id < 5" });
      expect(page.rows.length).toBe(5);
      const idIdx = page.columns.findIndex((c) => c.name === "id");
      expect(page.rows.map((r) => r[idIdx])).toEqual([0, 1, 2, 3, 4]);
    } finally {
      await a.disconnect();
    }
  });

  test("countRows counts the table and honours the same predicate", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      expect(await a.countRows!("", "docs")).toBe(40);
      expect(await a.countRows!("", "docs", { where: "id < 7" })).toBe(7);
    } finally {
      await a.disconnect();
    }
  });

  test("takeRows fetches by key and escapes the literals itself", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const page = await a.takeRows!("", "docs", { keyColumn: "id", keys: [3, 9, 17] });
      const idIdx = page.columns.findIndex((c) => c.name === "id");
      expect(page.rows.map((r) => r[idIdx]).sort((x, y) => Number(x) - Number(y))).toEqual([3, 9, 17]);
    } finally {
      await a.disconnect();
    }
  });

  test("takeRows quotes string keys safely — a quote in a key is data, never syntax", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      // No row matches; the point is that it returns cleanly instead of producing a broken predicate.
      const page = await a.takeRows!("", "docs", { keyColumn: "text", keys: ["it's a trap"] });
      expect(page.rows).toEqual([]);
    } finally {
      await a.disconnect();
    }
  });

  test("takeRows rejects an unknown key column by name", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      await expect(a.takeRows!("", "docs", { keyColumn: "nope", keys: [1] })).rejects.toThrow(/nope/);
    } finally {
      await a.disconnect();
    }
  });

  test("an empty key list is a no-op, not a scan of everything", async () => {
    const a = newAdapter();
    await a.connect();
    try {
      const page = await a.takeRows!("", "docs", { keyColumn: "id", keys: [] });
      expect(page.rows).toEqual([]);
      expect(page.columns.length).toBeGreaterThan(0);
    } finally {
      await a.disconnect();
    }
  });
});

describe("BASED-LANCE-VECTOR-COLUMN: targeting one of several embeddings", () => {
  const multiDir = mkdtempSync(join(tmpdir(), "based-lance-multivec-"));
  const ALT_DIM = 4;
  const multiRows = Array.from({ length: 12 }, (_, i) => ({
    id: i,
    text: `row ${i}`,
    vector: Array.from({ length: DIM }, (_, j) => Math.sin(i * 0.7 + j * 0.13)),
    alt_vector: Array.from({ length: ALT_DIM }, (_, j) => Math.cos(i * 0.5 + j * 0.2)),
  }));

  const multiCfg: ConnectionConfig = { ...cfg, id: "spec-lance-multivec", uri: multiDir };

  beforeAll(async () => {
    const db = await lancedb.connect(multiDir);
    await db.createTable("multi", multiRows, { mode: "overwrite" });
  });

  test("naming a vector column searches THAT column", async () => {
    const a = new LanceDbAdapter(multiCfg, noSecret);
    await a.connect();
    try {
      const res = await a.search!({
        table: "multi",
        mode: "vector",
        vector: multiRows[4]!.alt_vector,
        vectorColumn: "alt_vector",
        candidatePool: 12,
        keepSize: 3,
      });
      const idIdx = res.columns.findIndex((c) => c.name === "id");
      expect(res.rows[0]![idIdx]).toBe(4);
    } finally {
      await a.disconnect();
    }
  });

  test("the dimension guard checks the NAMED column, not just any vector column", async () => {
    // Without this, a query vector sized for one embedding passes the guard because the OTHER
    // column happens to match, and the engine's own error names neither column nor model.
    const a = new LanceDbAdapter(multiCfg, noSecret);
    await a.connect();
    try {
      await expect(
        a.search!({
          table: "multi",
          mode: "vector",
          vector: multiRows[0]!.vector, // DIM-sized, but aimed at the ALT_DIM column
          vectorColumn: "alt_vector",
          candidatePool: 12,
          keepSize: 3,
        }),
      ).rejects.toThrow(new RegExp(String(ALT_DIM)));
    } finally {
      await a.disconnect();
    }
  });

  test("naming a non-vector column fails by name", async () => {
    const a = new LanceDbAdapter(multiCfg, noSecret);
    await a.connect();
    try {
      await expect(
        a.search!({ table: "multi", mode: "vector", vector: multiRows[0]!.vector, vectorColumn: "text", keepSize: 1 }),
      ).rejects.toThrow(/not a vector column/);
    } finally {
      await a.disconnect();
    }
  });
});

// Traces: BASED-LANCE-CREATE-TABLE, BASED-LANCE-CONNECT (empty-dir bootstrap)
describe("BASED-LANCE-CREATE-TABLE: create empty tables and folder-databases", () => {
  test("an empty directory bootstraps as an empty database and can grow a table", async () => {
    const fresh = mkdtempSync(join(tmpdir(), "based-lance-create-"));
    const a = new LanceDbAdapter({ ...cfg, id: "spec-lance-create", uri: fresh }, noSecret);
    await a.connect();
    try {
      expect(await a.listObjects()).toEqual([]);
      expect(a.capabilities.createTable).toBe(true);
      const res = await a.createTable({
        name: "notes",
        columns: [
          { name: "id", type: "string" },
          { name: "score", type: "float" },
          { name: "embedding", type: "vector", dim: 8 },
        ],
      });
      const vec = res.columns.find((c) => c.name === "embedding");
      expect(vec?.isVector).toBe(true);
      expect(vec?.vectorDimension).toBe(8);
      // Visible to this session without reconnecting, and empty.
      expect((await a.listObjects()).map((o) => o.name)).toContain("notes");
      expect(await a.countRows("", "notes")).toBe(0);
      // mode "create": an existing name errors instead of silently overwriting.
      await expect(a.createTable({ name: "notes", columns: [{ name: "x", type: "int" }] })).rejects.toThrow(/already exists/i);
    } finally {
      await a.disconnect();
    }
  });

  test("a base-folder connection creates into an existing folder and a brand-new one", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "based-lance-base-"));
    const sub = await lancedb.connect(join(baseDir, "docs"));
    await sub.createTable("seeded", [{ id: 1 }]);
    const a = new LanceDbAdapter({ ...cfg, id: "spec-lance-base", uri: baseDir }, noSecret);
    await a.connect();
    try {
      expect(a.capabilities.variant).toBe("lancedb-basefolder");
      await a.createTable({ name: "extra", folder: "docs", columns: [{ name: "id", type: "int" }] });
      expect((await a.listObjects()).some((o) => o.schema === "docs" && o.name === "extra")).toBe(true);
      // A new folder name creates a new folder-database.
      await a.createTable({ name: "first", folder: "logs", columns: [{ name: "msg", type: "string" }] });
      expect(await a.listSchemas()).toContain("logs");
      expect((await a.listObjects()).some((o) => o.schema === "logs" && o.name === "first")).toBe(true);
      // Guards: Lance's own on-disk layout names, and folder-less calls on a base-folder connection.
      await expect(a.createTable({ name: "t", folder: "data", columns: [{ name: "x", type: "int" }] })).rejects.toThrow(/reserved/i);
      await expect(a.createTable({ name: "t", columns: [{ name: "x", type: "int" }] })).rejects.toThrow(/folder/i);
    } finally {
      await a.disconnect();
    }
  });

  test("a populated non-Lance directory still refuses to connect", async () => {
    const junk = mkdtempSync(join(tmpdir(), "based-lance-junk-"));
    writeFileSync(join(junk, "readme.txt"), "not a database");
    const a = new LanceDbAdapter({ ...cfg, id: "spec-lance-junk", uri: junk }, noSecret);
    await expect(a.connect()).rejects.toThrow(/No LanceDB tables/i);
  });
});

// BASED-LANCE-CONNECT (cloud). Opt-in: set BASED_LANCE_CLOUD_URI (db://slug), BASED_LANCE_CLOUD_KEY,
// and optionally BASED_LANCE_CLOUD_REGION. Self-skips otherwise so CI stays green without credentials.
const cloudUri = process.env.BASED_LANCE_CLOUD_URI;
const cloudKey = process.env.BASED_LANCE_CLOUD_KEY;
const cloud = cloudUri && cloudKey ? describe : describe.skip;
if (!cloudUri || !cloudKey) console.warn("[integration.lancedb] cloud creds absent, skipping cloud connect");

cloud("LanceDB cloud connect", () => {
  const cloudCfg: ConnectionConfig = {
    ...cfg,
    id: "spec-lance-cloud",
    name: "spec-lance-cloud",
    authType: "lancedb-cloud",
    uri: cloudUri!,
    region: process.env.BASED_LANCE_CLOUD_REGION ?? "us-east-1",
  };

  test("BASED-LANCE-CONNECT: cloud probe connects and lists tables", async () => {
    const probe = await testConnection(cloudCfg, () => cloudKey!);
    expect(probe.ok).toBe(true);
    expect(probe.serverVersion).toMatch(/LanceDB/i);
  }, 60_000);
});
