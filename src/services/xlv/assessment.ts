import { db } from "@/lib/db";
import { normalizeXlvStatDate, xlvStatDateKey } from "@/lib/xlv-stat-date";
import {
  assessXlvQualification,
  getXlvQualificationDetail,
  xlvQualificationListProgress,
  type XlvQualificationDetail,
  type XlvQualificationStatus,
} from "@/lib/xlv-rules";
import {
  dedupeXlvSnapshotsByStatDate,
  enrichXlvSnapshotDailyMetrics,
} from "@/services/xlv/snapshot-daily";
import { planQualificationSnapshotBatches } from "@/services/xlv/qualification-snapshot-batch";

export type { QualificationSnapshotBatch } from "@/services/xlv/qualification-snapshot-batch";
export {
  planQualificationSnapshotBatches,
  QUALIFICATION_IMPORT_DEVICE_BATCH,
} from "@/services/xlv/qualification-snapshot-batch";

export type { XlvQualificationDetail, XlvQualificationStatus };

export type XlvDeviceQualificationInput = {
  deviceSn: string;
  firstTxnDate: Date | null;
  relocatedAt?: Date | null;
  cumulativeUsers: number;
  cumulativeTxns: number;
};

export type XlvSnapshotRow = {
  deviceSn: string;
  statDate: Date;
  cumulativeUsers: number;
  cumulativeTxns: number;
  dailyUsers: number;
  dailyTxns: number;
  sleepDays: number;
  lastTxnDate: Date | null;
};

export type LoadXlvSnapshotMapOpts = {
  /** 只拉该日（含）之后的快照；不传则与原来一样拉全历史 */
  statDateFrom?: Date;
};

/** 单批最多拉这么多台的快照，用完即丢，避免看板一次钉死整段历史 */
export const SNAPSHOT_DEVICE_BATCH = 80;

export async function loadXlvSnapshotMap(
  deviceSns: string[],
  opts?: LoadXlvSnapshotMapOpts
) {
  if (deviceSns.length === 0) {
    return new Map<string, XlvSnapshotRow[]>();
  }

  return loadXlvSnapshotMapSerial(deviceSns, opts);
}

function previousCalendarMonthStart(asOf = new Date()) {
  const key = xlvStatDateKey(asOf);
  const [y, m] = key.split("-").map(Number);
  const prevM = m === 1 ? 12 : m - 1;
  const prevY = m === 1 ? y - 1 : y;
  return new Date(Date.UTC(prevY, prevM - 1, 1));
}

type XlvListMonthProgressItem = {
  deviceSn: string;
  qualificationStatus?: XlvQualificationStatus | string;
  firstTxnDate: string | null;
  lastTxnDate: string | null;
  cumulativeUsers: number;
  cumulativeTxns: number;
  monthProgressLine?: string;
  qualificationGapLine?: string;
};

/** 给列表里「考核中」补当月成绩，避免把终身累计显示成进度 */
export async function attachXlvInProgressMonthProgress<
  T extends XlvListMonthProgressItem,
>(devices: T[]): Promise<T[]> {
  const targets = devices.filter((d) => d.qualificationStatus === "in_progress");
  if (targets.length === 0) return devices;

  const statusUpdates: { deviceSn: string; status: XlvQualificationStatus }[] = [];
  const from = previousCalendarMonthStart();

  for (let i = 0; i < targets.length; i += SNAPSHOT_DEVICE_BATCH) {
    const chunk = targets.slice(i, i + SNAPSHOT_DEVICE_BATCH);
    const snapshotMap = await loadXlvSnapshotMap(
      chunk.map((d) => d.deviceSn),
      { statDateFrom: from }
    );

    for (const d of chunk) {
      const snaps = [...(snapshotMap.get(d.deviceSn) ?? [])];
      const latest = snaps[snaps.length - 1];
      if (
        !latest ||
        latest.cumulativeTxns < d.cumulativeTxns ||
        latest.cumulativeUsers < d.cumulativeUsers
      ) {
        snaps.push({
          deviceSn: d.deviceSn,
          statDate: d.lastTxnDate
            ? normalizeXlvStatDate(d.lastTxnDate)
            : new Date(),
          cumulativeUsers: d.cumulativeUsers,
          cumulativeTxns: d.cumulativeTxns,
          dailyUsers: 0,
          dailyTxns: 0,
          sleepDays: 0,
          lastTxnDate: d.lastTxnDate
            ? normalizeXlvStatDate(d.lastTxnDate)
            : null,
        });
      }

      const detail = getXlvQualificationDetail(
        {
          firstTxnDate: d.firstTxnDate
            ? normalizeXlvStatDate(d.firstTxnDate)
            : null,
          lastTxnDate: d.lastTxnDate
            ? normalizeXlvStatDate(d.lastTxnDate)
            : null,
          cumulativeUsers: d.cumulativeUsers,
          cumulativeTxns: d.cumulativeTxns,
        },
        snaps,
        undefined,
        true
      );
      const { monthLine, gapLine } = xlvQualificationListProgress(detail);
      if (d.qualificationStatus && detail.status !== d.qualificationStatus) {
        d.qualificationStatus = detail.status;
        statusUpdates.push({ deviceSn: d.deviceSn, status: detail.status });
      }
      Object.assign(d, {
        monthProgressLine: monthLine,
        qualificationGapLine: gapLine,
      });
    }
    snapshotMap.clear();
  }

  if (statusUpdates.length > 0) {
    const byStatus = new Map<XlvQualificationStatus, string[]>();
    for (const row of statusUpdates) {
      const list = byStatus.get(row.status) ?? [];
      list.push(row.deviceSn);
      byStatus.set(row.status, list);
    }
    const assessedAt = new Date();
    await Promise.all(
      [...byStatus.entries()].map(([status, sns]) =>
        db.xlvDeviceRecord.updateMany({
          where: { deviceSn: { in: sns } },
          data: { qualificationStatus: status, qualificationAssessedAt: assessedAt },
        })
      )
    );
  }

  return devices;
}

/**
 * 唤醒判定只需 followUpAt 之后的快照。按跟进时间排序分批，
 * 每批用该批最早跟进日做下界，避免把跟进前的历史一并拉进堆。
 */
export async function loadXlvSnapshotMapAfterFollowUp(
  devices: { deviceSn: string; followUpAt: Date | null | undefined }[]
) {
  const items = devices
    .filter(
      (d): d is { deviceSn: string; followUpAt: Date } => d.followUpAt != null
    )
    .sort((a, b) => a.followUpAt.getTime() - b.followUpAt.getTime());

  if (items.length === 0) {
    return new Map<string, XlvSnapshotRow[]>();
  }

  const run = async () => {
    const map = new Map<string, XlvSnapshotRow[]>();
    for (let i = 0; i < items.length; i += SNAPSHOT_DEVICE_BATCH) {
      const chunk = items.slice(i, i + SNAPSHOT_DEVICE_BATCH);
      const part = await fetchSnapshotChunk(
        chunk.map((d) => d.deviceSn),
        chunk[0]!.followUpAt
      );
      for (const [deviceSn, list] of part) {
        map.set(deviceSn, list);
      }
    }
    return map;
  };

  return enqueueSnapshotLoad(run);
}

/**
 * 按批拉跟进后快照，访问完当前批立刻丢弃，只把访客函数的结果留下。
 */
export async function forEachFollowUpSnapshotChunk<
  T extends { deviceSn: string; followUpAt: Date | null | undefined },
>(
  devices: T[],
  visitor: (
    device: NoInfer<T> & { followUpAt: Date },
    snapshots: XlvSnapshotRow[]
  ) => void
): Promise<void> {
  const items = devices
    .filter(
      (d): d is T & { followUpAt: Date } => d.followUpAt != null
    )
    .sort((a, b) => a.followUpAt.getTime() - b.followUpAt.getTime());

  if (items.length === 0) return;

  await enqueueSnapshotLoad(async () => {
    for (let i = 0; i < items.length; i += SNAPSHOT_DEVICE_BATCH) {
      const chunk = items.slice(i, i + SNAPSHOT_DEVICE_BATCH);
      const part = await fetchSnapshotChunk(
        chunk.map((d) => d.deviceSn),
        chunk[0]!.followUpAt
      );
      for (const device of chunk) {
        visitor(device, part.get(device.deviceSn) ?? []);
      }
      part.clear();
    }
  });
}

/**
 * 考核重算专用快照加载：与 loadXlvSnapshotMapAfterFollowUp 同思路，
 * 按考核起点分批拉取，缩短每批历史跨度。
 */
export async function loadXlvSnapshotMapForQualification(
  devices: Array<XlvDeviceQualificationInput>
): Promise<Map<string, XlvSnapshotRow[]>> {
  if (devices.length === 0) {
    return new Map<string, XlvSnapshotRow[]>();
  }

  const batches = planQualificationSnapshotBatches(devices);
  const run = async () => {
    const map = new Map<string, XlvSnapshotRow[]>();
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i]!;
      const part = await fetchSnapshotChunk(
        batch.deviceSns,
        batch.statDateFrom
      );
      for (const [deviceSn, list] of part) {
        map.set(deviceSn, list);
      }
    }
    return map;
  };

  return enqueueSnapshotLoad(run);
}

/** 进程内串行加载快照，避免 Tab 切换时多请求并发把容器打 OOM */
let snapshotLoadGate: Promise<unknown> = Promise.resolve();

const SNAPSHOT_SELECT = {
  deviceSn: true,
  statDate: true,
  cumulativeUsers: true,
  cumulativeTxns: true,
  dailyUsers: true,
  dailyTxns: true,
  sleepDays: true,
  lastTxnDate: true,
} as const;

function enqueueSnapshotLoad<T>(run: () => Promise<T>): Promise<T> {
  const result = snapshotLoadGate.then(() => run());
  snapshotLoadGate = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

async function fetchSnapshotChunk(
  chunk: string[],
  statDateFrom?: Date
): Promise<Map<string, XlvSnapshotRow[]>> {
  const map = new Map<string, XlvSnapshotRow[]>();
  const rows = await db.xlvDeviceSnapshot.findMany({
    where: {
      deviceSn: { in: chunk },
      ...(statDateFrom ? { statDate: { gte: statDateFrom } } : {}),
    },
    select: SNAPSHOT_SELECT,
    orderBy: [{ deviceSn: "asc" }, { statDate: "asc" }],
  });

  for (const row of rows) {
    const list = map.get(row.deviceSn) ?? [];
    list.push(row);
    map.set(row.deviceSn, list);
  }

  for (const [deviceSn, list] of map) {
    map.set(
      deviceSn,
      enrichXlvSnapshotDailyMetrics(dedupeXlvSnapshotsByStatDate(list))
    );
  }
  return map;
}

async function loadXlvSnapshotMapSerial(
  deviceSns: string[],
  opts?: LoadXlvSnapshotMapOpts
) {
  const run = async () => {
    const map = new Map<string, XlvSnapshotRow[]>();

    for (let i = 0; i < deviceSns.length; i += SNAPSHOT_DEVICE_BATCH) {
      const chunk = deviceSns.slice(i, i + SNAPSHOT_DEVICE_BATCH);
      const part = await fetchSnapshotChunk(chunk, opts?.statDateFrom);
      for (const [deviceSn, list] of part) {
        map.set(deviceSn, list);
      }
    }

    return map;
  };

  return enqueueSnapshotLoad(run);
}

export function buildXlvQualificationDetail(
  device: Omit<XlvDeviceQualificationInput, "deviceSn">,
  snapshots: { statDate: Date; cumulativeUsers: number; cumulativeTxns: number }[]
): XlvQualificationDetail {
  return getXlvQualificationDetail(device, snapshots, undefined, true);
}

export function xlvQualificationOf(
  device: Omit<XlvDeviceQualificationInput, "deviceSn">,
  snapshots: { statDate: Date; cumulativeUsers: number; cumulativeTxns: number }[]
): XlvQualificationStatus {
  return assessXlvQualification(device, snapshots, undefined, true);
}

export function attachXlvQualifications<T extends XlvDeviceQualificationInput>(
  devices: T[],
  snapshotMap: Map<
    string,
    { statDate: Date; cumulativeUsers: number; cumulativeTxns: number }[]
  >
) {
  return attachXlvQualificationDetails(devices, snapshotMap);
}

export function attachXlvQualificationDetails<
  T extends XlvDeviceQualificationInput & {
    qualificationStatus?: XlvQualificationStatus;
  },
>(
  devices: T[],
  snapshotMap: Map<
    string,
    { statDate: Date; cumulativeUsers: number; cumulativeTxns: number }[]
  >
) {
  return devices.map((device) => {
    const snapshots = snapshotMap.get(device.deviceSn) ?? [];
    const qualificationDetail = buildXlvQualificationDetail(device, snapshots);
    return {
      ...device,
      qualificationStatus: qualificationDetail.status,
      qualificationDetail,
    };
  });
}
