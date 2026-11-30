import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getXlvQualificationDetail } from "@/lib/xlv-rules";
import {
  applyXlvListMonthProgressFromSnapshots,
  type XlvListProgressSnapshot,
} from "@/services/xlv/list-month-progress";

const AS_OF = new Date(Date.UTC(2026, 10, 30));

function utc(y: number, m: number, d: number) {
  return new Date(Date.UTC(y, m - 1, d));
}

function snap(
  y: number,
  m: number,
  d: number,
  users: number,
  txns: number
): XlvListProgressSnapshot {
  const statDate = utc(y, m, d);
  return {
    deviceSn: "TEST-SN",
    statDate,
    cumulativeUsers: users,
    cumulativeTxns: txns,
    dailyUsers: 0,
    dailyTxns: 0,
    sleepDays: 0,
    lastTxnDate: statDate,
  };
}

const device = {
  firstTxnDate: utc(2026, 9, 14),
  lastTxnDate: utc(2026, 11, 29),
  cumulativeUsers: 366,
  cumulativeTxns: 639,
};

/** 9 月 78/92、10 月增量 169/294、11 月增量 119/253，各月都未同时达标 */
const fullSnapshots = [
  snap(2026, 9, 30, 78, 92),
  snap(2026, 10, 31, 247, 386),
  snap(2026, 11, 29, 366, 639),
];

/** 只给 10 月起且缺 10 月 1 日：10 月末累计会把 9 月算进去 */
const truncatedWithoutOct1 = [
  snap(2026, 10, 31, 247, 386),
  snap(2026, 11, 29, 366, 639),
];

describe("list month progress must not promote truncated snapshots to qualified", () => {
  it("full history stays in_progress: no calendar month hits 20 users and 300 txns", () => {
    const detail = getXlvQualificationDetail(device, fullSnapshots, AS_OF, true);
    assert.equal(detail.status, "in_progress");
    assert.equal(
      detail.months.some((row) => row.met),
      false
    );
  });

  it("truncated snapshots from October without Oct 1 would falsely look qualified", () => {
    const detail = getXlvQualificationDetail(
      device,
      truncatedWithoutOct1,
      AS_OF,
      true
    );
    assert.equal(detail.status, "qualified");
    const october = detail.months.find((row) => row.period === "2026-10");
    assert.ok(october);
    assert.equal(october.met, true);
    assert.equal(october.users, 247);
    assert.equal(october.txns, 386);
  });

  it("list helper keeps stored in_progress when only October-onward snapshots are given", () => {
    const item = {
      deviceSn: "TEST-SN",
      qualificationStatus: "in_progress" as const,
      firstTxnDate: "2026-09-14",
      lastTxnDate: "2026-11-29",
      cumulativeUsers: 366,
      cumulativeTxns: 639,
    };
    applyXlvListMonthProgressFromSnapshots(item, truncatedWithoutOct1);
    assert.equal(item.qualificationStatus, "in_progress");
    assert.equal(typeof item.monthProgressLine, "string");
    assert.equal(typeof item.qualificationGapLine, "string");
  });
});
