import { z } from "zod";
import type { LanceDbAdapter } from "../db/lanceAdapter";
import type { WireValue } from "../db/types";
import { literal, passageColumns, projectedRows } from "./catalog";
import { fingerprint, VaultRecords } from "./records";

const passageIdSchema = z.tuple([
  z.string().min(1).max(500), z.number().int().nonnegative().safe(), z.string().regex(/^[\w-]{43}$/),
]);

export type Passage = {
  recordId: string;
  chunk: number;
  source: string;
  title: string;
  url: string | null;
  revision: string;
  text: string;
};
export type Hit = {
  recordId: string;
  title: string;
  source: string;
  url: string | null;
  excerpts: { evidenceId: string; revision: string; text: string; kind: "indexed-passage" }[];
};

export function passage(row: Record<string, WireValue>): Passage {
  const { doc_id, chunk_id, source, title, url, source_load, text } = row;
  const chunk = Number(chunk_id);
  if (typeof doc_id !== "string" || !Number.isSafeInteger(chunk) || chunk_id === null ||
      typeof source !== "string" || !doc_id.startsWith(source + ":") ||
      typeof source_load !== "string" || !source_load || typeof text !== "string" || !text) {
    throw new Error("The passage index returned a row without a usable evidence locator.");
  }
  return { recordId: doc_id, chunk, source, title: typeof title === "string" && title ? title : doc_id,
    url: typeof url === "string" && /^(https:\/\/|mailto:)/i.test(url) ? url : null, revision: source_load, text };
}

function evidenceId(p: Passage) {
  const key = [p.recordId, p.chunk, fingerprint(p)];
  return "passage:v1:" + Buffer.from(JSON.stringify(key)).toString("base64url");
}

export function rankedRecords(passages: Passage[], limit: number): Hit[] {
  const unique = new Map<string, Hit>();
  for (const p of passages) {
    let hit = unique.get(p.recordId);
    if (!hit) {
      if (unique.size >= limit) continue;
      hit = { recordId: p.recordId, source: p.source, title: p.title, url: p.url, excerpts: [] };
      unique.set(p.recordId, hit);
    }
    if (hit.excerpts.length < 2 && !hit.excerpts.some((existing) => existing.text === p.text)) {
      hit.excerpts.push({ evidenceId: evidenceId(p), revision: p.revision, text: p.text, kind: "indexed-passage" });
    }
  }
  return [...unique.values()];
}

export class VaultEvidence {
  constructor(private readonly db: LanceDbAdapter, private readonly records: VaultRecords) {}

  async readRecord(recordId: string, offset: number, limit: number, expectedRevision?: string) {
    const record = await this.records.open(recordId);
    if (!record) throw new Error("Original record is unavailable in the captured source.");
    const { sections, ...summary } = record;
    const revision = fingerprint(record);
    if (expectedRevision && expectedRevision !== revision) {
      throw new Error("Record revision changed. Reopen the current record before paging.");
    }
    const totalLength = sections.reduce((total, section) => total + section.text.length, 0);
    let start = 0;
    const page = sections.flatMap(({ text, ...section }) => {
      const end = start + text.length;
      const from = Math.max(0, offset - start);
      const to = Math.min(text.length, offset + limit - start);
      const sectionOffset = start;
      start = end;
      return from < to ? [{ ...section, offset: sectionOffset + from, text: text.slice(from, to) }] : [];
    });
    return {
      ...summary, kind: "original-record", revision, permalink: record.url, sections: page,
      offset, totalLength, nextOffset: offset + limit < totalLength ? offset + limit : null,
    };
  }

  async readPassage(id: string, context: "none" | "surrounding") {
    let decoded: unknown;
    try {
      const prefix = "passage:v1:";
      if (!id.startsWith(prefix)) throw new Error();
      decoded = JSON.parse(Buffer.from(id.slice(prefix.length), "base64url").toString("utf8"));
    } catch { throw new Error("Invalid evidenceId. Use a versioned evidenceId returned by search or find."); }
    const [recordId, chunk, hash] = passageIdSchema.parse(decoded);
    const range = context === "none" ? `chunk_id = ${chunk}` : `chunk_id BETWEEN ${Math.max(0, chunk - 1)} AND ${chunk + 1}`;
    const rows = await projectedRows(this.db, "search", "passages", passageColumns,
      `doc_id = ${literal(recordId)} AND ${range}`, 6).catch(() => {
      throw new Error("Evidence is unavailable because the passage index could not be read.");
    });
    const candidates = rows.map(passage);
    const exact = candidates.find((p) => p.chunk === chunk && fingerprint(p) === hash);
    if (!exact) throw new Error("Evidence is stale or unavailable. The indexed passage changed or was removed. Search again.");
    const contextExcerpts = candidates.filter((p) => p.chunk !== chunk && p.revision === exact.revision)
      .sort((a, b) => a.chunk - b.chunk).map((p) => ({ chunk: p.chunk, text: p.text }));
    const original = await this.records.open(recordId).catch(() => null);
    const body = exact.text.startsWith(exact.title + "\n\n") ? exact.text.slice(exact.title.length + 2) : exact.text;
    const start = (text: string) => body && body !== exact.title ? text.indexOf(body) : -1;
    const matches = original?.sections.filter((s) => start(s.text) >= 0) ?? [];
    const match = matches.length === 1 ? matches[0] : undefined;
    const sourceMatch = original && match ? {
      sectionId: match.id, revision: fingerprint(original), offset: start(match.text),
      length: body.length, permalink: match.permalink, at: match.at, speaker: match.speaker,
      ...(context === "surrounding" ? {
        before: match.text.slice(Math.max(0, start(match.text) - 500), start(match.text)),
        after: match.text.slice(start(match.text) + body.length, start(match.text) + body.length + 500),
      } : {}),
    } : null;
    return {
      ...exact, evidenceId: id, kind: "indexed-passage", contextExcerpts, sourceMatch,
      permalink: sourceMatch?.permalink ?? null,
      verification: sourceMatch ? "source-verified" : "indexed-only",
      verificationReason: sourceMatch ? null : original
        ? "The indexed text could not be located uniquely within one captured source section."
        : "The original record is unavailable for source verification.",
    };
  }
}
