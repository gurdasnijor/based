import type { LanceDbAdapter } from "../db/lanceAdapter";
import type { WireValue } from "../db/types";

const raw = {
  github: ["issues", "issue_comments", "review_comments"],
  "github-docs": ["contents"],
  jira: ["issues", "issue_comments"],
  linear: ["issues", "comments"],
  meetings: ["documents", "transcript", "questions", "suggestions"],
  notion: ["pages", "records", "trashed_pages"],
  people: ["people", "overrides"],
  screenpipe: ["screenpipe_events"],
  slack: ["messages", "replies"],
} as const;

export type Source = keyof typeof raw;
export const sources = Object.keys(raw) as Source[];
export const isSource = (source: string): source is Source => Object.hasOwn(raw, source);
const namespace = (source: Source) => source.replace("-", "_");

export function vaultTable(schema: string, table: string): boolean {
  return (schema === "search" && table === "passages") ||
    (sources.some((source) => namespace(source) === schema) && !table.startsWith("_"));
}

export const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
export const githubDoc = "doc_id LIKE 'github:%/%'";
export function sourcePredicate(source: Source): string {
  const github = source === "github" || source === "github-docs";
  return github
    ? `source = 'github' AND ${source === "github" ? "NOT " : ""}(${githubDoc})`
    : `source = ${literal(source)}`;
}

export const passageColumns = ["doc_id", "chunk_id", "source", "source_load", "title", "url", "text"];

export function rowsByColumn(page: { rows: WireValue[][]; columns: { name: string }[] }): Record<string, WireValue>[] {
  return page.rows.map((row) => Object.fromEntries(page.columns.map((column, index) => [column.name, row[index]])));
}

export function projectedRows(db: LanceDbAdapter, schema: string, table: string, columns: string[], where: string, limit: number) {
  return db.readTablePage(schema, table, { columns, where, limit, offset: 0 }).then(rowsByColumn);
}

type CoverageIssue = { source: string; reason: string };
export type Coverage = {
  searched: { source: Source; passageLabel: string; passageCount: number }[];
  missing: CoverageIssue[];
  stale: CoverageIssue[];
  unsupported: (CoverageIssue & { filters?: ("since" | "until")[] })[];
  indexVersion: number | null;
  indexUpdatedAt: string | null;
  checkedAt: string;
  notes: string[];
};

export class VaultCatalog {
  private snapshot?: { expires: number; promise: ReturnType<VaultCatalog["inspect"]> };

  constructor(private readonly db: LanceDbAdapter) {}

  private async inspect() {
    const checkedAt = new Date().toISOString();
    const index = await this.db.latestTableVersion("search", "passages").catch(() => null);
    const status = await Promise.all(sources.map(async (source) => {
      const count = index
        ? await this.db.countRows("search", "passages", { where: sourcePredicate(source) }).catch(() => null)
        : null;
      const captured = count ? await this.db.latestTableVersion(namespace(source), raw[source][0]).catch(() => null) : null;
      return { source, count, capturedAt: captured?.timestamp.toISOString() ?? null };
    }));
    return { checkedAt, index: index ?? null, status };
  }

  status() {
    const now = Date.now();
    if (!this.snapshot || this.snapshot.expires <= now) {
      this.snapshot = { expires: now + 60_000, promise: this.inspect() };
    }
    return this.snapshot.promise;
  }

  async coverage(requested: string[], dateFilters: ("since" | "until")[]): Promise<Coverage> {
    const { checkedAt, index, status } = await this.status();
    const coverage: Coverage = {
      searched: [], missing: [], stale: [], unsupported: [], checkedAt,
      indexVersion: index?.version ?? null,
      indexUpdatedAt: index?.timestamp.toISOString() ?? null,
      notes: [
        "Ranked coverage is limited to captured passages. A successful search does not certify full capture or freshness.",
        "Stale means the primary source table changed after the latest passage-table commit.",
      ],
    };
    for (const source of requested) {
      const entry = status.find((s) => s.source === source);
      if (!entry) {
        coverage.unsupported.push({ source, reason: "Unknown source. Call catalog for supported names." });
        continue;
      }
      if (!entry.count) {
        coverage.missing.push({ source, reason: entry.count === null ? "Passage index unavailable" : "No indexed passages" });
      }
      if (dateFilters.length) {
        coverage.unsupported.push({ source, filters: dateFilters,
          reason: "The passage table has no source event timestamp. These filters were not applied and this source was not searched." });
      } else if (entry.count) {
        coverage.searched.push({
          source: entry.source, passageLabel: source === "github-docs" ? "github" : source, passageCount: entry.count,
        });
      }
      if (entry.capturedAt && coverage.indexUpdatedAt && entry.capturedAt > coverage.indexUpdatedAt) {
        coverage.stale.push({ source, reason: `Primary source table changed at ${entry.capturedAt}, after the passage index.` });
      }
    }
    return coverage;
  }

  async describe() {
    const { status } = await this.status();
    const objects = await this.db.listObjects();
    return {
      coverage: await this.coverage(sources, []),
      sources: status.map(({ source, capturedAt }) => ({
        source, namespace: namespace(source), capturedAt,
        tables: objects.filter((o) => o.schema === namespace(source)).map((o) => o.name),
      })),
    };
  }
}
