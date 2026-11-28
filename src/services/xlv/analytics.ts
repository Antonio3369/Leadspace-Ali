import { db } from "@/lib/db";
import { parseN7DateRange } from "@/lib/n7-date";
import { xlvCalendarDayRange, xlvStatDateKey } from "@/lib/xlv-stat-date";
import type { SessionUser } from "@/lib/permissions";
import { getXlvMonthWakeUpRate } from "@/services/xlv/daily";
import { withXlvQueryMemory } from "@/services/xlv/xlv-query-memory";
import {
  classifyXlvAlert,
  type XlvAlertKind,
  type XlvDeviceAlertKind,
  XLV_INVENTORY_MANAGER_LABEL,
  XLV_SLEEP_THRESHOLD_DAYS,
  isXlvUnassignedManager,
  type XlvQualificationStatus,
  xlvEffectiveAlertKind,
  xlvStoredQualificationGapLine,
  xlvManagerDisplayName,
  xlvAssessmentStartIso,
} from "@/lib/xlv-rules";
import {
  assertCanViewXlv,
  buildXlvDeviceWhere,
  buildXlvInventoryDeviceWhere,
  buildXlvOperationalDeviceWhere,
  buildXlvRoleWhere,
} from "@/services/xlv/xlv-scope";
import { countXlvQualificationSummary } from "@/services/xlv/recompute-qualification";
import {
  resolveXlvDeviceSortMode,
  xlvDeviceListSqlOrderBy,
} from "@/services/xlv/sort-devices";
import type { XlvRelocationHint } from "@/lib/xlv-relocation";
import { attachXlvRelocations } from "@/services/xlv/relocation";
import { attachXlvInProgressMonthProgress } from "@/services/xlv/assessment";
import { xlvChannelLabel } from "@/lib/xlv-channel";
import { attachXlvChannels } from "@/services/xlv/channel";
import { loadXlvMonthTargetHits } from "@/services/xlv/month-target";

export interface XlvDashboardSummary {
  totalDevices: number;
  deployedCount: number;
  inventoryCount: number;
  singleSilence: number;
  dormant: number;
  active: number;
  qualifiedCount: number;
  inProgressCount: number;
  invalidCount: number;
  latestStatDate: string | null;
}

export interface XlvDashboardPulseSummary {
  dateFrom: string;
  dateTo: string;
  monthExpandCount: number;
  /** 所选日期内装机，按付呗 / 乐刷拆开（与装机卡同一批） */
  monthExpandFubei: number;
  monthExpandLeshua: number;
  /** 所选日期内装机且已达标 */
  monthQualifiedCount: number;
  /** 该区间装机为 0 时为 null；分子分母与装机卡 / 已达标卡同一批 */
  monthQualifyRate: number | null;
  /** 所选日期内装机且已达标，按付呗 / 乐刷拆开 */
  monthHitLabel: string;
  monthHitFubei: number;
  monthHitLeshua: number;
  singleSilence: number;
  dormant: number;
  wakeUpRate: number;
}

export interface XlvDeviceListItem {
  deviceSn: string;
  merchantName: string | null;
  activationMerchantName: string | null;
  operatorName: string;
  managerName: string;
  companyName: string | null;
  cumulativeUsers: number;
  cumulativeTxns: number;
  sleepDays: number;
  lastTxnDate: string | null;
  firstTxnDate: string | null;
  alertKind: XlvDeviceAlertKind;
  qualificationStatus?: XlvQualificationStatus;
  qualificationGapLine?: string;
  /** 考核中：当月用户/笔数；已达标设备不展示 */
  monthProgressLine?: string;
  relocation?: XlvRelocationHint | null;
  /** 库存账渠道：付呗 / 乐刷 */
  channel?: string | null;
}

export interface XlvManagerStat {
  managerName: string;
  total: number;
  singleSilence: number;
  dormant: number;
}

export const XLV_DASHBOARD_PAGE_SIZE = 20;

function isoDate(d: Date | null | undefined) {
  return d ? xlvStatDateKey(d) || null : null;
}

type XlvListDeviceRow = {
  deviceSn: string;
  merchantName: string | null;
  activationMerchantName: string | null;
  operatorName: string;
  managerName: string;
  companyName: string | null;
  cumulativeUsers: number;
  cumulativeTxns: number;
  sleepDays: number;
  lastTxnDate: Date | null;
  firstTxnDate: Date | null;
  relocatedAt: Date | null;
  statDate: Date | null;
  qualificationStatus: XlvQualificationStatus;
};

const LIST_DEVICE_SELECT = {
  deviceSn: true,
  merchantName: true,
  activationMerchantName: true,
  operatorName: true,
  managerName: true,
  companyName: true,
  cumulativeUsers: true,
  cumulativeTxns: true,
  sleepDays: true,
  lastTxnDate: true,
  firstTxnDate: true,
  relocatedAt: true,
  statDate: true,
  qualificationStatus: true,
} as const;

function buildXlvDeviceListItems(rows: XlvListDeviceRow[]): XlvDeviceListItem[] {
  return rows.map((row) => ({
    deviceSn: row.deviceSn,
    merchantName: row.merchantName,
    activationMerchantName: row.activationMerchantName,
    operatorName: row.operatorName,
    managerName: row.managerName,
    companyName: row.companyName,
    cumulativeUsers: row.cumulativeUsers,
    cumulativeTxns: row.cumulativeTxns,
    sleepDays: row.sleepDays,
    lastTxnDate: isoDate(row.lastTxnDate),
    firstTxnDate: xlvAssessmentStartIso(row),
    alertKind: xlvEffectiveAlertKind(row),
    qualificationStatus: row.qualificationStatus,
    qualificationGapLine: xlvStoredQualificationGapLine(row),
    relocation: null,
  }));
}

/** @deprecated 请用 getXlvDashboardSummary + getXlvDashboardDevicesPage */
export async function getXlvDashboardPageData(
  user: SessionUser,
  opts: XlvDashboardListOpts & { limit?: number }
): Promise<{
  summary: XlvDashboardSummary;
  list: { total: number; devices: XlvDeviceListItem[] };
}> {
  const [summary, list] = await Promise.all([
    getXlvDashboardSummary(user),
    getXlvDashboardDevicesPage(user, {
      ...opts,
      offset: 0,
      limit: opts.limit ?? XLV_DASHBOARD_PAGE_SIZE,
    }),
  ]);
  return {
    summary,
    list: { total: list.total, devices: list.devices },
  };
}

export async function getXlvDashboardSummary(
  user: SessionUser
): Promise<XlvDashboardSummary> {
  const fast = await getXlvDashboardSummaryFast(user);
  const qual = await getXlvDashboardQualSummary(user);
  return { ...fast, ...qual };
}

/** 顶部卡片：沉睡/单笔等用 SQL 计数，毫秒级 */
export async function getXlvDashboardSummaryFast(
  user: SessionUser
): Promise<XlvDashboardSummary> {
  assertCanViewXlv(user);
  const baseWhere = buildXlvRoleWhere(user);

  const [totalDevices, inventoryCount, singleSilence, dormantAll, latest] =
    await Promise.all([
      db.xlvDeviceRecord.count({ where: baseWhere }),
      db.xlvDeviceRecord.count({
        where: { AND: [baseWhere, buildXlvInventoryDeviceWhere()] },
      }),
      db.xlvDeviceRecord.count({
        where: {
          AND: [
            baseWhere,
            buildXlvOperationalDeviceWhere(),
            {
              cumulativeTxns: 1,
              sleepDays: { gte: XLV_SLEEP_THRESHOLD_DAYS },
            },
          ],
        },
      }),
      db.xlvDeviceRecord.count({
        where: {
          AND: [
            baseWhere,
            buildXlvOperationalDeviceWhere(),
            { sleepDays: { gte: XLV_SLEEP_THRESHOLD_DAYS } },
            { NOT: { cumulativeTxns: 1 } },
            { NOT: { qualificationStatus: "qualified" } },
          ],
        },
      }),
      db.xlvDeviceRecord.findFirst({
        where: baseWhere,
        orderBy: { statDate: "desc" },
        select: { statDate: true },
      }),
    ]);

  const dormant = dormantAll;

  return {
    totalDevices,
    deployedCount: totalDevices - inventoryCount,
    inventoryCount,
    singleSilence,
    dormant,
    active: 0,
    qualifiedCount: 0,
    inProgressCount: 0,
    invalidCount: 0,
    latestStatDate: isoDate(latest?.statDate),
  };
}

/** 达标/无效/活跃：需快照，单独延迟加载 */
export async function getXlvDashboardQualSummary(
  user: SessionUser
): Promise<
  Pick<
    XlvDashboardSummary,
    "active" | "qualifiedCount" | "inProgressCount" | "invalidCount"
  >
> {
  return countXlvQualificationSummary(user);
}

/** 设备页顶部六宫格：一眼看清拓展、达标率、沉睡与唤醒 */
export async function getXlvDashboardPulseSummary(
  user: SessionUser,
  opts?: { dateFrom?: string | null; dateTo?: string | null }
): Promise<XlvDashboardPulseSummary> {
  return withXlvQueryMemory("dashboard-pulse", () =>
    loadXlvDashboardPulseSummary(user, opts)
  );
}

async function loadXlvDashboardPulseSummary(
  user: SessionUser,
  opts?: { dateFrom?: string | null; dateTo?: string | null }
): Promise<XlvDashboardPulseSummary> {
  const { dateFrom, dateTo } = parseN7DateRange(opts ?? {});
  if (!dateFrom || !dateTo) {
    throw new Error("请选择有效日期范围");
  }
  const { from, to } = xlvCalendarDayRange(dateFrom, dateTo);
  const roleWhere = buildXlvRoleWhere(user);
  const operationalWhere = {
    AND: [roleWhere, buildXlvOperationalDeviceWhere()],
  };
  const expandWhere = {
    AND: [operationalWhere, { firstTxnDate: { gte: from, lte: to } }],
  };

  const [fast, expandCount, expandByChannel, periodQualified, wakeUpRate, monthHits] =
    await Promise.all([
      getXlvDashboardSummaryFast(user),
      db.xlvDeviceRecord.count({ where: expandWhere }),
      db.xlvDeviceRecord.groupBy({
        by: ["channel"],
        where: expandWhere,
        _count: { _all: true },
      }),
      db.xlvDeviceRecord.count({
        where: { AND: [expandWhere, { qualificationStatus: "qualified" }] },
      }),
      getXlvMonthWakeUpRate(user, { dateFrom, dateTo }),
      loadXlvMonthTargetHits(user, { dateFrom, dateTo }),
    ]);
  let monthExpandFubei = 0;
  let monthExpandLeshua = 0;
  for (const row of expandByChannel) {
    const label = xlvChannelLabel(row.channel);
    if (label === "付呗") monthExpandFubei += row._count._all;
    else if (label === "乐刷") monthExpandLeshua += row._count._all;
  }

  const monthQualifyRate =
    expandCount > 0
      ? Math.round((periodQualified / expandCount) * 1000) / 10
      : null;

  return {
    dateFrom,
    dateTo,
    monthExpandCount: expandCount,
    monthExpandFubei,
    monthExpandLeshua,
    monthQualifiedCount: periodQualified,
    monthQualifyRate,
    monthHitLabel: monthHits.label,
    monthHitFubei: monthHits.fubei,
    monthHitLeshua: monthHits.leshua,
    singleSilence: fast.singleSilence,
    dormant: fast.dormant,
    wakeUpRate,
  };
}

type XlvDashboardListOpts = {
  alert?: XlvAlertKind;
  managerName?: string | null;
  operatorName?: string | null;
  search?: string | null;
  qualificationStatus?: XlvQualificationStatus | null;
  expandFrom?: Date | null;
  expandTo?: Date | null;
  /** 限定为这些 SN；空数组表示没有命中 */
  deviceSns?: string[];
  /** 装机卡下的渠道：付呗 / 乐刷 */
  channel?: "付呗" | "乐刷" | null;
};

/** 看板设备列表（分页）：仅拉当前页，不走重查询队列（避免被「今日待办」全量扫描堵住） */
export async function getXlvDashboardDevicesPage(
  user: SessionUser,
  opts: XlvDashboardListOpts & {
    offset?: number;
    limit?: number;
  }
): Promise<{
  total: number;
  devices: XlvDeviceListItem[];
  hasMore: boolean;
}> {
  return withXlvQueryMemory("dashboard-devices", () =>
    loadXlvDashboardDevicesPage(user, opts)
  );
}

async function loadXlvDashboardDevicesPage(
  user: SessionUser,
  opts: XlvDashboardListOpts & {
    offset?: number;
    limit?: number;
  }
): Promise<{
  total: number;
  devices: XlvDeviceListItem[];
  hasMore: boolean;
}> {
  assertCanViewXlv(user);
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = opts.limit ?? XLV_DASHBOARD_PAGE_SIZE;
  const scopedWhere = buildXlvDeviceWhere(user, {
    alert: opts.alert,
    managerName: opts.managerName,
    operatorName: opts.operatorName,
    search: opts.search,
    qualificationStatus: opts.qualificationStatus,
    expandFrom: opts.expandFrom,
    expandTo: opts.expandTo,
  });
  const listWhere = {
    AND: [
      scopedWhere,
      ...(opts.deviceSns ? [{ deviceSn: { in: opts.deviceSns } }] : []),
      ...(opts.channel ? [{ channel: opts.channel }] : []),
    ],
  };

  const sortMode = resolveXlvDeviceSortMode({
    alert: opts.alert,
    qualificationStatus: opts.qualificationStatus,
    search: opts.search,
  });

  const [total, pageRows] = await Promise.all([
    db.xlvDeviceRecord.count({ where: listWhere }),
    db.xlvDeviceRecord.findMany({
      where: listWhere,
      orderBy: xlvDeviceListSqlOrderBy(sortMode),
      skip: offset,
      take: limit,
      select: LIST_DEVICE_SELECT,
    }),
  ]);

  let devices = buildXlvDeviceListItems(pageRows);
  await attachXlvRelocations(devices);
  await attachXlvChannels(devices);
  await attachXlvInProgressMonthProgress(devices);
  if (opts.qualificationStatus) {
    devices = devices.filter(
      (d) => d.qualificationStatus === opts.qualificationStatus
    );
  }

  return {
    total,
    devices,
    hasMore: offset + pageRows.length < total,
  };
}

export async function getXlvDeviceList(
  user: SessionUser,
  opts: XlvDashboardListOpts & { limit?: number }
): Promise<{ total: number; devices: XlvDeviceListItem[] }> {
  const page = await getXlvDashboardDevicesPage(user, {
    ...opts,
    offset: 0,
    limit: opts.limit,
  });
  return { total: page.total, devices: page.devices };
}

export async function getXlvManagerStats(
  user: SessionUser
): Promise<XlvManagerStat[]> {
  assertCanViewXlv(user);
  if (user.role === "SALES") return [];

  const where = buildXlvRoleWhere(user);
  const rows = await db.xlvDeviceRecord.findMany({
    where,
    select: {
      managerName: true,
      sleepDays: true,
      cumulativeTxns: true,
    },
  });

  const map = new Map<string, XlvManagerStat>();
  for (const row of rows) {
    const key = xlvManagerDisplayName(row.managerName);
    const stat = map.get(key) ?? {
      managerName: key,
      total: 0,
      singleSilence: 0,
      dormant: 0,
    };
    stat.total++;
    const kind = classifyXlvAlert(row);
    if (kind === "single_silence") stat.singleSilence++;
    else if (kind === "dormant") stat.dormant++;
    map.set(key, stat);
  }

  return [...map.values()].sort(
    (a, b) => b.singleSilence + b.dormant - (a.singleSilence + a.dormant)
  );
}

export async function getXlvFilterOptions(
  user: SessionUser,
  opts?: { managerName?: string | null }
) {
  assertCanViewXlv(user);
  const where = buildXlvRoleWhere(user);
  const managerFilter = opts?.managerName?.trim();

  const [managerGroups, operatorGroups] = await Promise.all([
    db.xlvDeviceRecord.groupBy({
      by: ["managerName", "managerUserId"],
      where,
      _count: { _all: true },
    }),
    db.xlvDeviceRecord.groupBy({
      by: ["operatorName"],
      where: managerFilter
        ? { AND: [where, { managerName: managerFilter }] }
        : where,
      _count: { _all: true },
    }),
  ]);

  const managers = [
    ...new Set(
      managerGroups.map((r) =>
        isXlvUnassignedManager(r) ? XLV_INVENTORY_MANAGER_LABEL : r.managerName
      )
    ),
  ]
    .filter(Boolean)
    .sort((a, b) => {
      if (a === XLV_INVENTORY_MANAGER_LABEL) return 1;
      if (b === XLV_INVENTORY_MANAGER_LABEL) return -1;
      return a.localeCompare(b, "zh-CN");
    });

  const operators = [
    ...new Set(operatorGroups.map((r) => r.operatorName).filter(Boolean)),
  ].sort();

  return { managers, operators };
}
