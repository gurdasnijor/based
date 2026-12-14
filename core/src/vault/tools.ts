import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { LanceDbAdapter } from "../db/lanceAdapter";
import type { ResolvedEmbeddingProfile, ResolvedRerankerProfile } from "../db/types";
import { VaultCatalog, isSource, literal, passageColumns, projectedRows, rowsByColumn, sourcePredicate, sources } from "./catalog";
import { passage, rankedRecords, VaultEvidence, type Hit } from "./evidence";
import { VaultRecords } from "./records";
import { SearchTraceStore, type SearchTrace } from "./trace";

const sourceName = z.string().trim().min(1).max(50);
const term = z.string().trim().min(1).max(2000);
const count = z.number().int().min(1).max(20).default(8);
const date = z.union([z.string().date(), z.string().datetime({ offset: true })]);
const recordId = z.string().min(1).max(500);
const evidenceId = z.string().min(1).max(1000);
const searchInput = z.object({
  query: term.describe("Natural-language query"),
  sources: z.array(sourceName).min(1).max(20).optional().describe("Source names from catalog. Omit for all configured feeds."),
  since: date.optional().describe("Inclusive source timestamp. Unsupported feeds are skipped and reported in coverage."),
  until: date.optional().describe("Exclusive source timestamp. Unsupported feeds are skipped and reported in coverage."),
  limit: count.describe("Maximum distinct records, with up to two excerpts per record"),
}).strict();

export function vaultTools(db: LanceDbAdapter, traces: SearchTraceStore, scope: string, profiles: {
  embedding: ResolvedEmbeddingProfile;
  reranker: ResolvedRerankerProfile;
}, slackOrigin?: string) {
  const catalog = new VaultCatalog(db);
  const records = new VaultRecords(db, slackOrigin);
  const evidence = new VaultEvidence(db, records);
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const search = createTool({
    id: "search",
    description: "Rank distinct Vault records from one shared passage index. Open an excerpt with read to verify it. Coverage describes the searched feeds, index lag, missing feeds, and unsupported filters.",
    inputSchema: searchInput,
    mcp: { annotations: readOnly },
    execute: async ({ query, sources: sourceFilter, since, until, limit }) => {
      if (since && until && Date.parse(since) >= Date.parse(until)) throw new Error("since must be earlier than until");
      const filters = { sources: [...new Set(sourceFilter ?? sources)], since, until, limit };
      const searchId = crypto.randomUUID();
      const startedAt = new Date().toISOString();
      const started = performance.now();
      const dateFilters: ("since" | "until")[] = [];
      if (since) dateFilters.push("since");
      if (until) dateFilters.push("until");
      const coverage = await catalog.coverage(filters.sources, dateFilters);
      const candidatePool = coverage.searched.length ? Math.max(40, limit * 6) : 0;
      const trace: SearchTrace = {
        searchId, query, filters, startedAt, coverage, candidatePool,
        durationMs: 0, retrievalMs: 0, status: "ok", embeddingModel: null,
        rerankerModel: null, candidateCount: 0, results: [],
      };
      let hits: Hit[] = [];
      const retrievalStarted = performance.now();
      try {
        if (candidatePool) {
          const where = coverage.searched.map(({ source }) => `(${sourcePredicate(source)})`).join(" OR ");
          const result = await db.search({
            schema: "search", table: "passages", mode: "hybrid", query, where,
            embeddingProfile: profiles.embedding, rerankerProfile: profiles.reranker,
            rerankTextColumn: "text", vectorColumn: "vector", distanceType: "cosine",
            columns: passageColumns, candidatePool, keepSize: candidatePool,
          });
          trace.embeddingModel = profiles.embedding.model;
          trace.rerankerModel = result.columns.some((column) => column.name === "_rerank_score") ? (profiles.reranker.model ?? null) : null;
          trace.candidateCount = result.rows.length;
          hits = rankedRecords(rowsByColumn(result).map(passage), limit);
          trace.results = hits.map(({ recordId, excerpts }) => ({
            recordId, evidence: excerpts.map(({ evidenceId, revision }) => ({ evidenceId, revision })),
          }));
          if (hits.length < limit && result.rows.length >= candidatePool) {
            coverage.notes.push("The ranked candidate budget was reached before collecting the requested number of distinct records.");
          }
        }
      } catch {
        trace.status = "error";
        trace.error = "Vault hybrid retrieval failed.";
        for (const entry of coverage.searched.splice(0)) coverage.missing.push({ source: entry.source, reason: trace.error });
      } finally {
        trace.retrievalMs = candidatePool ? Math.round(performance.now() - retrievalStarted) : 0;
        trace.durationMs = Math.round(performance.now() - started);
        traces.save(scope, trace);
      }
      return { searchId, coverage, records: hits, ...(trace.error ? { error: trace.error } : {}) };
    },
  });

  const read = createTool({
    id: "read",
    description: "Open an exact, versioned indexed excerpt by evidenceId or the original captured record by recordId. Evidence identifies whether the excerpt could be verified against a source section.",
    inputSchema: z.object({
      evidenceId: evidenceId.optional(),
      recordId: recordId.optional(),
      context: z.enum(["none", "surrounding"]).optional().describe("Evidence context (default surrounding)"),
      offset: z.number().int().min(0).optional().describe("Original record offset in UTF-16 units"),
      limit: z.number().int().min(1).max(16_000).optional().describe("Original record page size in UTF-16 units (default 8000)"),
      revision: z.string().max(100).optional().describe("Expected original record revision for subsequent pages"),
    }).strict(),
    mcp: { annotations: readOnly },
    execute: async (args) => {
      if (Boolean(args.evidenceId) === Boolean(args.recordId)) throw new Error("Pass exactly one of evidenceId or recordId");
      if (args.evidenceId) {
        if (args.offset !== undefined || args.limit !== undefined || args.revision !== undefined) {
          throw new Error("offset, limit and revision apply to original record reads");
        }
        return evidence.readPassage(args.evidenceId, args.context ?? "surrounding");
      }
      if (args.context !== undefined) throw new Error("context applies to evidence reads");
      return evidence.readRecord(args.recordId!, args.offset ?? 0, args.limit ?? 8000, args.revision);
    },
  });

  const find = createTool({
    id: "find",
    description: "Find an exact Jira or Linear key, a GitHub repo#number, or a literal phrase in captured passages. Exact keys use original source tables.",
    inputSchema: z.object({ source: sourceName.optional(), exact: term.optional(), phrase: term.optional(), limit: count }).strict(),
    mcp: { annotations: readOnly },
    execute: async ({ source, exact, phrase, limit }) => {
      if (Boolean(exact) === Boolean(phrase)) throw new Error("Pass exactly one of exact or phrase");
      if (source && !isSource(source)) throw new Error("Unknown source. Call catalog for available sources.");
      if (exact) {
        const matches = await records.findExact(exact, source, limit);
        if (matches === null) throw new Error("Exact lookup supports Jira and Linear keys and GitHub repo#number. Use read for a recordId or read_table for other exact predicates.");
        return { mode: "exact-key", records: matches.map(({ recordId, source, title, url }) => ({ recordId, source, title, url, excerpts: [] })) };
      }
      const coverage = await catalog.coverage(source ? [source] : sources, []);
      const eligible = coverage.searched.map(({ source }) => `(${sourcePredicate(source)})`).join(" OR ");
      const rows = eligible ? await projectedRows(db, "search", "passages", passageColumns,
        `(${eligible}) AND strpos(lower(text), ${literal(phrase!.toLowerCase())}) > 0`, limit * 6) : [];
      return { mode: "indexed-phrase", coverage, records: rankedRecords(rows.map(passage), limit) };
    },
  });

  const describe = createTool({
    id: "catalog",
    description: "Report Vault source namespaces and tables, passage-index coverage and available capture timestamps.",
    inputSchema: z.object({}).strict(),
    mcp: { annotations: readOnly },
    execute: () => catalog.describe(),
  });

  const searchTrace = createTool({
    id: "search_trace",
    description: "Open the saved search run by searchId within this Vault access scope. Includes the query, filters, timing, models, coverage, and result IDs and versions.",
    inputSchema: z.object({ searchId: z.string().uuid() }).strict(),
    mcp: { annotations: readOnly },
    execute: async ({ searchId }) => {
      const trace = traces.get(scope, searchId);
      if (!trace) throw new Error("Search run is unavailable in this access scope.");
      return trace;
    },
  });

  return { search, read, find, catalog: describe, search_trace: searchTrace };
}
