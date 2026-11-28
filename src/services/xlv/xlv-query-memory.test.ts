import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  invalidateXlvBoardCache,
  withXlvBoardCache,
  xlvBoardCacheSize,
} from "@/services/xlv/board-cache";
import {
  releaseXlvQueryMemory,
  shouldReclaimXlvQueryMemory,
  withXlvQueryMemory,
  XLV_QUERY_RECLAIM_RSS_MB,
} from "@/services/xlv/xlv-query-memory";

const origMemoryUsage = process.memoryUsage;

function stubRssMb(mb: number) {
  process.memoryUsage = (() => ({
    ...origMemoryUsage(),
    rss: mb * 1024 * 1024,
  })) as typeof process.memoryUsage;
}

afterEach(() => {
  process.memoryUsage = origMemoryUsage;
  invalidateXlvBoardCache();
});

describe("xlv-query-memory", () => {
  it("reclaims only when RSS hits the query threshold", () => {
    assert.equal(shouldReclaimXlvQueryMemory(XLV_QUERY_RECLAIM_RSS_MB - 1), false);
    assert.equal(shouldReclaimXlvQueryMemory(XLV_QUERY_RECLAIM_RSS_MB), true);
    assert.equal(shouldReclaimXlvQueryMemory(1500), true);
  });

  it("does not keep board-cache entries when RSS is already high", async () => {
    stubRssMb(700);
    const data = await withXlvBoardCache("hot", async () => ({ ok: true }));
    assert.deepEqual(data, { ok: true });
    assert.equal(xlvBoardCacheSize(), 0);
  });

  it("clears board-cache after releaseXlvQueryMemory", async () => {
    await withXlvBoardCache("warm", async () => ({ n: 1 }));
    assert.equal(xlvBoardCacheSize(), 1);
    const used = await releaseXlvQueryMemory("test-reclaim");
    assert.equal(xlvBoardCacheSize(), 0);
    assert.equal(typeof used, "number");
  });

  it("withXlvQueryMemory reclaims when RSS stays high after the query", async () => {
    await withXlvBoardCache("keep", async () => ({ n: 2 }));
    assert.equal(xlvBoardCacheSize(), 1);
    stubRssMb(1200);
    const value = await withXlvQueryMemory("test-query", async () => 7);
    assert.equal(value, 7);
    assert.equal(xlvBoardCacheSize(), 0);
  });
});
