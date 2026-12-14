import type { Database } from "bun:sqlite";
import type { Coverage } from "./catalog";

export type SearchTrace = {
  searchId: string;
  query: string;
  filters: { sources: string[]; since?: string; until?: string; limit: number };
  startedAt: string;
  durationMs: number;
  retrievalMs: number;
  status: "ok" | "error";
  error?: string;
  coverage: Coverage;
  embeddingModel: string | null;
  rerankerModel: string | null;
  candidatePool: number;
  candidateCount: number;
  results: { recordId: string; evidence: { evidenceId: string; revision: string }[] }[];
};

export class SearchTraceStore {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS vault_search_runs (
        scope TEXT NOT NULL,
        search_id TEXT NOT NULL,
        trace TEXT NOT NULL,
        PRIMARY KEY (scope, search_id)
      );
    `);
  }

  save(scope: string, trace: SearchTrace) {
    this.db.run("INSERT INTO vault_search_runs (scope, search_id, trace) VALUES (?, ?, ?)",
      [scope, trace.searchId, JSON.stringify(trace)]);
  }

  get(scope: string, searchId: string): SearchTrace | null {
    const row = this.db.query<{ trace: string }, [string, string]>(
      "SELECT trace FROM vault_search_runs WHERE scope = ? AND search_id = ?",
    ).get(scope, searchId);
    return row ? JSON.parse(row.trace) as SearchTrace : null;
  }
}
