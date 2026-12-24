// The server Lance catalog keeps one handle per table instead of opening the table on every call. A
// kept handle must still see a writer's appended rows and an overwritten table once the catalog's
// read-consistency interval (5 s) has passed. Uses core's LanceDB for its directory namespace.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as lancedb from "../../../core/node_modules/@lancedb/lancedb";
import { LanceDbAdapter } from "@based/core/lancedb";
import type { ConnectionConfig } from "@based/core";

const root = mkdtempSync(join(tmpdir(), "based-lance-catalog-"));
const previousUri = process.env.BASED_LANCE_URI;

const cfg: ConnectionConfig = {
  id: "spec-lance-catalog",
  name: "spec-lance-catalog",
  server: "",
  database: "Vault",
  engine: "lancedb",
  authType: "lancedb-catalog",
  encrypt: false,
  trustServerCertificate: false,
  createdAt: "",
  updatedAt: "",
};

const rows = (n: number, word: string, from = 0) =>
  Array.from({ length: n }, (_, i) => ({
    id: from + i,
    text: `note ${from + i} about ${word}`,
    vector: Array.from({ length: 8 }, (_, j) => Math.sin((from + i) * 0.7 + j * 0.13)),
  }));

beforeAll(async () => {
  process.env.BASED_LANCE_URI = root;
  const writer = await lancedb.connectNamespace("dir", { root }, {});
  await writer.createNamespace(["notes"]);
  const table = await writer.createTable("docs", rows(20, "apples"), ["notes"]);
  await table.createIndex("text", { config: lancedb.Index.fts() });
});

const second = mkdtempSync(join(tmpdir(), "based-lance-catalog-second-"));
const previousCatalogs = process.env.BASED_LANCE_CATALOGS;

afterAll(() => {
  if (previousCatalogs === undefined) delete process.env.BASED_LANCE_CATALOGS;
  else process.env.BASED_LANCE_CATALOGS = previousCatalogs;
  if (previousUri === undefined) delete process.env.BASED_LANCE_URI;
  else process.env.BASED_LANCE_URI = previousUri;
});

describe("Lance catalog: kept table handles", () => {
  test("see a writer's appended rows and an overwritten table after the consistency interval", async () => {
    const adapter = new LanceDbAdapter(cfg, () => null);
    await adapter.connect();
    try {
      expect(await adapter.countRows("notes", "docs")).toBe(20);
      const apples = await adapter.search({ table: "docs", schema: "notes", mode: "text", query: "apples" });
      expect(apples.rows.length).toBe(10);

      const writer = await lancedb.connectNamespace("dir", { root }, {});
      await (await writer.openTable("docs", ["notes"])).add(rows(5, "pears", 100));
      await Bun.sleep(5_500);
      expect(await adapter.countRows("notes", "docs")).toBe(25);
      const pears = await adapter.search({ table: "docs", schema: "notes", mode: "text", query: "pears" });
      expect(pears.rows.length).toBe(5);

      await writer.createTable("docs", rows(3, "plums").map((r) => ({ ...r, extra: "x" })), ["notes"], { mode: "overwrite" });
      await Bun.sleep(5_500);
      expect(await adapter.countRows("notes", "docs")).toBe(3);
      expect((await adapter.getTableColumns("notes", "docs")).map((c) => c.name)).toContain("extra");
    } finally {
      await adapter.disconnect();
    }
  }, 30_000);
});

describe("Lance catalog: more than one server root", () => {
  test("a listed catalog's connection browses its own root; any other browses the first", async () => {
    const writer = await lancedb.connectNamespace("dir", { root: second }, {});
    await writer.createNamespace(["recast"]);
    await writer.createTable("clips", [{ id: "a", box: [1n, 2n, 3n, 4n] }], ["recast"]);
    process.env.BASED_LANCE_CATALOGS = `Media=${second}`;

    const media = new LanceDbAdapter({ ...cfg, id: "server-catalog-media", database: "Media" }, () => null);
    await media.connect();
    try {
      expect(await media.countRows("recast", "clips")).toBe(1);
      await expect(media.countRows("notes", "docs")).rejects.toThrow();
    } finally {
      await media.disconnect();
    }

    const first = new LanceDbAdapter(cfg, () => null);
    await first.connect();
    try {
      expect(await first.countRows("notes", "docs")).toBeGreaterThan(0);
    } finally {
      await first.disconnect();
    }
  }, 30_000);
});
