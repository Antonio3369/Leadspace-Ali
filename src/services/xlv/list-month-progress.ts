import { normalizeXlvStatDate } from "@/lib/xlv-stat-date";
import {
  getXlvQualificationDetail,
  xlvQualificationListProgress,
  type XlvQualificationStatus,
} from "@/lib/xlv-rules";

export type XlvListMonthProgressItem = {
  deviceSn: string;
  qualificationStatus?: XlvQualificationStatus | string;
  firstTxnDate: string | null;
  lastTxnDate: string | null;
  cumulativeUsers: number;
  cumulativeTxns: number;
  monthProgressLine?: string;
  qualificationGapLine?: string;
};

export type XlvListProgressSnapshot = {
  deviceSn: string;
  statDate: Date;
  cumulativeUsers: number;
  cumulativeTxns: number;
  dailyUsers: number;
  dailyTxns: number;
  sleepDays: number;
  lastTxnDate: Date | null;
};

/**
 * 用已加载的快照给列表补当月进度文案。
 * 截断快照可能把前月累计算进当月，因此只填文案，不改 qualificationStatus。
 */
export function applyXlvListMonthProgressFromSnapshots<
  T extends XlvListMonthProgressItem,
>(device: T, snapshots: XlvListProgressSnapshot[]): T {
  const snaps = [...snapshots];
  const latest = snaps[snaps.length - 1];
  if (
    !latest ||
    latest.cumulativeTxns < device.cumulativeTxns ||
    latest.cumulativeUsers < device.cumulativeUsers
  ) {
    snaps.push({
      deviceSn: device.deviceSn,
      statDate: device.lastTxnDate
        ? normalizeXlvStatDate(device.lastTxnDate)
        : new Date(),
      cumulativeUsers: device.cumulativeUsers,
      cumulativeTxns: device.cumulativeTxns,
      dailyUsers: 0,
      dailyTxns: 0,
      sleepDays: 0,
      lastTxnDate: device.lastTxnDate
        ? normalizeXlvStatDate(device.lastTxnDate)
        : null,
    });
  }

  const detail = getXlvQualificationDetail(
    {
      firstTxnDate: device.firstTxnDate
        ? normalizeXlvStatDate(device.firstTxnDate)
        : null,
      lastTxnDate: device.lastTxnDate
        ? normalizeXlvStatDate(device.lastTxnDate)
        : null,
      cumulativeUsers: device.cumulativeUsers,
      cumulativeTxns: device.cumulativeTxns,
    },
    snaps,
    undefined,
    true
  );
  const { monthLine, gapLine } = xlvQualificationListProgress(detail);
  Object.assign(device, {
    monthProgressLine: monthLine,
    qualificationGapLine: gapLine,
  });
  return device;
}
