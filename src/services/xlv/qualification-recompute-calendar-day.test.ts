import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { xlvSnapshotQueryStatDateFrom } from "@/lib/xlv-stat-date";
import { assessXlvQualification } from "@/lib/xlv-rules";
import { planQualificationSnapshotBatches } from "@/services/xlv/qualification-snapshot-batch";
import {
  dedupeXlvSnapshotsByStatDate,
  enrichXlvSnapshotDailyMetrics,
} from "@/services/xlv/snapshot-daily";

type Snap = {
  deviceSn: string;
  statDate: Date;
  cumulativeUsers: number;
  cumulativeTxns: number;
  dailyUsers: number;
  dailyTxns: number;
  sleepDays: number;
  lastTxnDate: Date | null;
};

function utc(y: number, m: number, d: number) {
  return new Date(Date.UTC(y, m - 1, d));
}

function snap(
  y: number,
  m: number,
  d: number,
  users: number,
  txns: number,
  deviceSn = "SN-ALIGN"
): Snap {
  const statDate = utc(y, m, d);
  return {
    deviceSn,
    statDate,
    cumulativeUsers: users,
    cumulativeTxns: txns,
    dailyUsers: 0,
    dailyTxns: 0,
    sleepDays: 0,
    lastTxnDate: statDate,
  };
}

function enrichList(rows: Snap[]) {
  return enrichXlvSnapshotDailyMetrics(dedupeXlvSnapshotsByStatDate(rows));
}

/** 模拟官方 Prisma：statDate >= 原始时间戳 */
function filterByRawTimestampGte(rows: Snap[], from: Date) {
  return rows.filter((s) => s.statDate.getTime() >= from.getTime());
}

/** 模拟修好后的查询：先把下界对齐到中国日历日上海零点，再做时间戳 gte */
function filterByCalendarQueryBound(rows: Snap[], from: Date) {
  const bound = xlvSnapshotQueryStatDateFrom(from);
  return rows.filter((s) => s.statDate.getTime() >= bound.getTime());
}

describe("official recompute snapshot bound vs detail calendar-day口径", () => {
  // 首笔在 9 月 30 日下午（晚于当天 UTC 零点的月末快照）。
  // 9 月末 78/92、10 月末累计 247/386（当月增量 169/294）、11 月 366/639（119/253），各月都未同时达标。
  // 若按原始时间戳 gte 漏掉 9-30 截面，10 月会按减 0 把 9 月累计折进去，误判已达标。
  const firstTxnDate = new Date("2026-09-30T08:30:00.000Z");
  const asOf = new Date(Date.UTC(2026, 10, 30));
  const device = {
    firstTxnDate,
    relocatedAt: null,
    cumulativeUsers: 366,
    cumulativeTxns: 639,
  };
  const snapshots = [
    snap(2026, 9, 30, 78, 92),
    snap(2026, 10, 31, 247, 386),
    snap(2026, 11, 29, 366, 639),
  ];
  const sep30 = Date.UTC(2026, 8, 30);

  it("keeps in_progress with the full snapshot set (detail口径)", () => {
    const status = assessXlvQualification(device, enrichList(snapshots), asOf, true);
    assert.equal(status, "in_progress");
  });

  it("raw timestamp gte drops the same-day month-end snapshot and falsely qualifies", () => {
    const dropped = filterByRawTimestampGte(snapshots, firstTxnDate);
    assert.equal(
      dropped.some((s) => s.statDate.getTime() === sep30),
      false
    );
    const status = assessXlvQualification(device, enrichList(dropped), asOf, true);
    assert.equal(status, "qualified");
  });

  it("calendar-day query bound keeps that snapshot and matches detail: in_progress", () => {
    const kept = filterByCalendarQueryBound(snapshots, firstTxnDate);
    assert.equal(
      kept.some((s) => s.statDate.getTime() === sep30),
      true
    );
    const status = assessXlvQualification(device, enrichList(kept), asOf, true);
    assert.equal(status, "in_progress");
    assert.equal(
      status,
      assessXlvQualification(device, enrichList(snapshots), asOf, true)
    );
  });

  it("planQualificationSnapshotBatches uses the calendar-day bound for mid-day firstTxn", () => {
    const batches = planQualificationSnapshotBatches(
      [
        {
          deviceSn: "SN-ALIGN",
          firstTxnDate,
          relocatedAt: null,
          cumulativeUsers: 366,
          cumulativeTxns: 639,
        },
      ],
      32
    );
    assert.equal(batches.length, 1);
    const from = batches[0]!.statDateFrom!;
    assert.equal(from.toISOString(), xlvSnapshotQueryStatDateFrom(firstTxnDate).toISOString());
    assert.ok(from.getTime() <= sep30);
  });
});
