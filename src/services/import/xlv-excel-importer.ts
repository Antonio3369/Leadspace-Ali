import { randomBytes } from "crypto";
import fs from "fs";
import { db } from "@/lib/db";
import {
  type ParsedXlvAssignmentRow,
  type ParsedXlvRawRow,
  type ParsedXlvRosterRow,
} from "@/services/import/xlv-excel-parser";
import { parseXlvExcelBufferInChild } from "@/services/import/xlv-excel-parse-subprocess";
import {
  isXlvManagerSelfSale,
  isXlvPlaceholderName,
  xlvRosterPairKey,
} from "@/lib/xlv-rules";
import { enrichXlvSnapshotDailyMetrics } from "@/services/xlv/snapshot-daily";
import { normalizeXlvStatDate, xlvStatDateKey } from "@/lib/xlv-stat-date";
import {
  XLV_ROSTER_NEXT_STEP,
  type XlvImportFormat,
  type XlvImportSummary,
} from "@/services/import/xlv-import-summary";
import {
  buildXlvRosterIndex,
  buildXlvRosterPairSet,
  loadXlvRosterEntries,
  resolveXlvManagerFromRoster,
} from "@/services/xlv/roster";
import { provisionXlvAccountsFromRoster } from "@/services/xlv/member-accounts";
import { stampXlvDeviceChannel } from "@/services/xlv/channel";
import {
  xlvChannelFromFileName,
  type XlvChannelLabel,
} from "@/lib/xlv-channel";
import {
  bulkUpdateDevicesFromRaw,
  bulkUpsertAssignmentDevices,
  upsertSnapshotsBulk,
  type AssignmentDeviceWrite,
  type SnapshotWrite,
  type XlvImportProgress,
} from "@/services/import/xlv-raw-bulk";
import {
  buildUserLookupIndexes,
  findManagerInIndexes,
  findUserInIndexes,
} from "@/services/org/user-matcher";
import { reopenXlvFollowUpsAfterSnapshot } from "@/services/xlv/follow-up";
import { recomputeXlvQualificationForDevices } from "@/services/xlv/recompute-qualification";
import { syncInventoryFromSnAttribution } from "@/services/xlv/inventory/service";
import {
  checkImportMemoryOrAbort,
  logImportMemoryRss,
  maybeGc,
  reclaimImportMemory,
  rssMb,
  XlvImportAbortedError,
  yieldImportTick,
} from "@/services/import/xlv-import-memory";
import { invalidateXlvBoardCache } from "@/services/xlv/board-cache";

function createId() {
  return `c${randomBytes(12).toString("hex")}`;
}

export interface XlvImportResult {
  importLogId?: string;
  format: XlvImportFormat;
  totalRows: number;
  importedRows: number;
  snapshotRows: number;
  createdDevices: number;
  updatedDevices: number;
  skippedRows: number;
  sheetName?: string;
  status: "SUCCESS" | "PARTIAL" | "FAILED";
  errors: string[];
  summary?: XlvImportSummary;
}

function pickLatestRawBySn(rows: ParsedXlvRawRow[]) {
  const map = new Map<string, ParsedXlvRawRow>();
  for (const row of rows) {
    const prev = map.get(row.deviceSn);
    if (!prev || row.statDate.getTime() > prev.statDate.getTime()) {
      map.set(row.deviceSn, row);
    }
  }
  return map;
}

function uniqueSnapshots(rows: ParsedXlvRawRow[]): SnapshotWrite[] {
  const seen = new Map<string, SnapshotWrite>();
  for (const row of rows) {
    const statDate = normalizeXlvStatDate(row.statDate);
    const key = `${row.deviceSn}::${xlvStatDateKey(statDate)}`;
    const next: SnapshotWrite = {
      deviceSn: row.deviceSn,
      statDate,
      cumulativeUsers: row.cumulativeUsers,
      cumulativeTxns: row.cumulativeTxns,
      cumulativeAmount: row.cumulativeAmount,
      lastTxnDate: row.lastTxnDate,
      sleepDays: row.sleepDays,
      isActivated: row.isActivated,
      firstTxnDate: row.firstTxnDate,
      dailyUsers: row.dailyUsers,
      dailyTxns: row.dailyTxns,
      dailyAmount: row.dailyAmount,
      importBatchId: "",
    };
    const existing = seen.get(key);
    if (
      !existing ||
      next.cumulativeTxns > existing.cumulativeTxns ||
      (next.cumulativeTxns === existing.cumulativeTxns &&
        next.cumulativeUsers > existing.cumulativeUsers)
    ) {
      seen.set(key, next);
    }
  }
  return [...seen.values()];
}

function statDateRangeFromRows(rows: ParsedXlvRawRow[]) {
  const keys = rows
    .map((row) => xlvStatDateKey(row.statDate))
    .filter(Boolean)
    .sort();
  if (keys.length === 0) return undefined;
  return { min: keys[0]!, max: keys[keys.length - 1]! };
}

function statDateRangeFromSnapshots(snapshots: SnapshotWrite[]) {
  const keys = snapshots
    .map((row) => xlvStatDateKey(row.statDate))
    .filter(Boolean)
    .sort();
  if (keys.length === 0) return undefined;
  return { min: keys[0]!, max: keys[keys.length - 1]! };
}

async function importRawRows(
  rows: ParsedXlvRawRow[],
  importBatchId: string,
  onProgress?: XlvImportProgress,
  channel?: XlvChannelLabel | null
) {
  checkImportMemoryOrAbort();
  await onProgress?.(18, `整理 ${rows.length.toLocaleString()} 行数据…`);

  const dedupedSnapshots = uniqueSnapshots(rows);
  const snapshotRowCount = dedupedSnapshots.length;
  const fileDuplicateRowsCollapsed = Math.max(
    0,
    rows.length - dedupedSnapshots.length
  );

  const latestBySn = pickLatestRawBySn(rows);
  rows.length = 0;
  maybeGc();

  const statDateRange = statDateRangeFromSnapshots(dedupedSnapshots);

  await onProgress?.(
    19,
    `去重后 ${snapshotRowCount.toLocaleString()} 条快照，按设备分批写入…`
  );

  const byDevice = new Map<string, SnapshotWrite[]>();
  for (const snap of dedupedSnapshots) {
    const list = byDevice.get(snap.deviceSn) ?? [];
    list.push(snap);
    byDevice.set(snap.deviceSn, list);
  }
  dedupedSnapshots.length = 0;
  maybeGc();

  for (const list of byDevice.values()) {
    list.sort((a, b) => a.statDate.getTime() - b.statDate.getTime());
  }

  const allSns = new Set([...byDevice.keys(), ...latestBySn.keys()]);

  await onProgress?.(20, `确保设备记录 ${allSns.size.toLocaleString()} 台…`);
  const CREATE_CHUNK = 500;
  const snsList = [...allSns];
  for (let i = 0; i < snsList.length; i += CREATE_CHUNK) {
    await db.xlvDeviceRecord.createMany({
      data: snsList.slice(i, i + CREATE_CHUNK).map((deviceSn) => ({
        id: createId(),
        deviceSn,
      })),
      skipDuplicates: true,
    });
    if (i > 0 && i % (CREATE_CHUNK * 4) === 0) {
      checkImportMemoryOrAbort();
      await yieldImportTick();
    }
  }

  const deviceSns = [...byDevice.keys()].sort();
  const snapshotStats = {
    created: 0,
    updated: 0,
    duplicatesRemoved: 0,
  };
  let writeBatch: SnapshotWrite[] = [];

  const flushWriteBatch = async () => {
    if (writeBatch.length === 0) return;
    checkImportMemoryOrAbort();
    logImportMemoryRss("raw-write-batch-start");
    const stats = await upsertSnapshotsBulk(
      writeBatch,
      importBatchId,
      onProgress,
      async () => {
        checkImportMemoryOrAbort();
        maybeGc();
        await yieldImportTick();
      }
    );
    snapshotStats.created += stats.created;
    snapshotStats.updated += stats.updated;
    snapshotStats.duplicatesRemoved += stats.duplicatesRemoved;
    writeBatch = [];
    maybeGc();
    logImportMemoryRss("raw-write-batch-done");
    await yieldImportTick();
  };

  for (let i = 0; i < deviceSns.length; i++) {
    const deviceSn = deviceSns[i]!;
    const deviceSnaps = byDevice.get(deviceSn) ?? [];
    const enriched = enrichXlvSnapshotDailyMetrics(
      deviceSnaps.map((snap) => ({ ...snap, importBatchId }))
    );
    writeBatch.push(...enriched);

    byDevice.delete(deviceSn);
    deviceSnaps.length = 0;

    if (writeBatch.length >= 500) {
      await flushWriteBatch();
    }

    if (i > 0 && i % 20 === 0) {
      checkImportMemoryOrAbort();
    }

    if (i > 0 && i % 80 === 0) {
      const pct = 20 + Math.round((i / deviceSns.length) * 55);
      await onProgress?.(
        pct,
        `写入快照 ${i.toLocaleString()} / ${deviceSns.length.toLocaleString()} 台…`
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  await flushWriteBatch();

  checkImportMemoryOrAbort();
  logImportMemoryRss("post-snapshot-start");
  const { createdDevices, updatedDevices } = await bulkUpdateDevicesFromRaw(
    latestBySn,
    importBatchId,
    onProgress
  );
  latestBySn.clear();
  maybeGc();

  await onProgress?.(88, "更新考核状态…");
  await recomputeXlvQualificationForDevices([...allSns], {
    importPhase: true,
    onProgress: async (done, total) => {
      const pct = 88 + Math.round((done / Math.max(total, 1)) * 10);
      await onProgress?.(
        pct,
        `考核状态 ${done.toLocaleString()} / ${total.toLocaleString()} 台…`
      );
    },
  });
  await reopenXlvFollowUpsAfterSnapshot([...allSns], { importPhase: true });

  if (channel) {
    await onProgress?.(99, `写入渠道「${channel}」…`);
    await stampXlvDeviceChannel([...allSns], channel, { importPhase: true });
  }

  return {
    snapshotRows: snapshotRowCount,
    createdDevices,
    updatedDevices,
    snapshotStats,
    fileDuplicateRowsCollapsed,
    uniqueDevices: allSns.size,
    statDateRange,
  };
}

async function writeRosterRow(row: ParsedXlvRosterRow) {
  const existing = await db.xlvTeamRoster.findFirst({
    where: {
      operatorName: row.operatorName,
      managerName: row.managerName,
    },
    select: { id: true },
  });

  if (existing) {
    await db.xlvTeamRoster.update({
      where: { id: existing.id },
      data: { companyName: row.companyName },
    });
    return "updated" as const;
  }

  await db.xlvTeamRoster.create({
    data: {
      id: createId(),
      operatorName: row.operatorName,
      managerName: row.managerName,
      companyName: row.companyName,
    },
  });
  return "created" as const;
}

async function importRosterRows(rows: ParsedXlvRosterRow[], _importBatchId: string) {
  let created = 0;
  let updated = 0;
  const seenOperators = new Set<string>();
  const uploadedPairs = new Set<string>();

  for (const row of rows) {
    seenOperators.add(row.operatorName);
    uploadedPairs.add(`${row.managerName.trim()}::${row.operatorName.trim()}`);
    const outcome = await writeRosterRow(row);
    if (outcome === "created") created += 1;
    else updated += 1;
  }

  // 同一作业员若历史上有多条经理挂靠（如 境/镜 混用），以本次上传为准，删掉未出现在文件中的旧行
  if (seenOperators.size > 0) {
    const stale = await db.xlvTeamRoster.findMany({
      where: { operatorName: { in: [...seenOperators] } },
      select: { id: true, operatorName: true, managerName: true },
    });
    const staleIds = stale
      .filter(
        (row) =>
          !uploadedPairs.has(`${row.managerName.trim()}::${row.operatorName.trim()}`)
      )
      .map((row) => row.id);
    if (staleIds.length > 0) {
      await db.xlvTeamRoster.deleteMany({ where: { id: { in: staleIds } } });
    }
  }

  const accountStats = await provisionXlvAccountsFromRoster(rows);

  return {
    snapshotRows: 0,
    createdDevices: 0,
    updatedDevices: 0,
    rosterRowsWritten: rows.length,
    rosterCreated: created,
    rosterUpdated: updated,
    uniqueOperators: seenOperators.size,
    accountsCreated: accountStats.created,
    accountsUpdated: accountStats.updated,
    devicesBackfilledFromRoster: 0,
    managersInferredFromRoster: 0,
    unmatchedManagers: [] as string[],
    unmatchedOperators: [] as string[],
    uniqueDevices: 0,
  };
}

async function importAssignmentRows(
  rows: ParsedXlvAssignmentRow[],
  importBatchId: string,
  uploadedById: string,
  onProgress?: XlvImportProgress
) {
  let managersInferredFromRoster = 0;
  const unmatchedOperators = new Set<string>();
  const rosterEntries = await loadXlvRosterEntries();
  const rosterByOperator = buildXlvRosterIndex(rosterEntries);
  const rosterPairs = buildXlvRosterPairSet(rosterEntries);
  const indexes = await buildUserLookupIndexes();

  const lastBySn = new Map<string, ParsedXlvAssignmentRow>();
  for (const row of rows) lastBySn.set(row.deviceSn, row);
  const uniqueRows = [...lastBySn.values()];
  const uniqueSns = uniqueRows.map((r) => r.deviceSn);

  console.info(
    `[xlv-import] assignment start rows=${rows.length} unique=${uniqueRows.length} rssMb=${rssMb()}`
  );
  await onProgress?.(
    22,
    `准备写入 SN 归属 ${uniqueRows.length.toLocaleString()} 台…`
  );

  const CHUNK = 400;
  const LOOKUP_CHUNK = 1000;
  let createdDevices = 0;
  let updatedDevices = 0;
  let inventorySynced = 0;
  const createdSns: string[] = [];
  const relocatedSns: string[] = [];

  for (let offset = 0; offset < uniqueRows.length; offset += CHUNK) {
    const slice = uniqueRows.slice(offset, offset + CHUNK);
    const sliceSns = slice.map((r) => r.deviceSn);
    const pct = 22 + Math.round((offset / Math.max(uniqueRows.length, 1)) * 62);
    await onProgress?.(
      Math.min(pct, 84),
      `写入 SN 归属 ${Math.min(offset + slice.length, uniqueRows.length).toLocaleString()} / ${uniqueRows.length.toLocaleString()}…`
    );

    const existingBySn = new Map<
      string,
      {
        deviceSn: string;
        statDate: Date | null;
        cumulativeUsers: number;
        cumulativeTxns: number;
        cumulativeAmount: number;
        lastTxnDate: Date | null;
        sleepDays: number;
        isActivated: boolean;
        firstTxnDate: Date | null;
        merchantName: string | null;
        relocatedAt: Date | null;
      }
    >();
    for (let i = 0; i < sliceSns.length; i += LOOKUP_CHUNK) {
      const found = await db.xlvDeviceRecord.findMany({
        where: { deviceSn: { in: sliceSns.slice(i, i + LOOKUP_CHUNK) } },
        select: {
          deviceSn: true,
          statDate: true,
          cumulativeUsers: true,
          cumulativeTxns: true,
          cumulativeAmount: true,
          lastTxnDate: true,
          sleepDays: true,
          isActivated: true,
          firstTxnDate: true,
          merchantName: true,
          relocatedAt: true,
        },
      });
      for (const row of found) existingBySn.set(row.deviceSn, row);
    }

    const creates: AssignmentDeviceWrite[] = [];
    const updates: AssignmentDeviceWrite[] = [];
    const inventoryRows: {
      deviceSn: string;
      managerName: string;
      operatorName: string;
      storeName?: string | null;
      relocatedAt?: Date | null;
    }[] = [];

    for (const row of slice) {
      let managerName = row.managerName.trim();
      let companyName = row.companyName;

      if (!managerName && row.operatorName.trim()) {
        const resolved = resolveXlvManagerFromRoster(
          rosterByOperator,
          row.operatorName,
          null
        );
        if (resolved && !resolved.ambiguous && resolved.managerName) {
          managerName = resolved.managerName;
          companyName = companyName ?? resolved.companyName;
          managersInferredFromRoster += 1;
        }
      }

      const operatorName = row.operatorName.trim();
      if (
        rosterPairs.size > 0 &&
        operatorName &&
        !isXlvPlaceholderName(operatorName) &&
        !isXlvManagerSelfSale({ operatorName, managerName })
      ) {
        if (!rosterPairs.has(xlvRosterPairKey(managerName, operatorName))) {
          unmatchedOperators.add(operatorName);
        }
      }

      const existing = existingBySn.get(row.deviceSn);
      const salesUser = findUserInIndexes(indexes, operatorName);
      const managerUser = findManagerInIndexes(indexes, managerName);
      const nextMerchant = row.merchantName?.trim() || "";
      const prevMerchant = existing?.merchantName?.trim() || "";
      const merchantMoved =
        Boolean(prevMerchant && nextMerchant) &&
        prevMerchant.replace(/\s+/g, "") !== nextMerchant.replace(/\s+/g, "");
      const relocatedAt = merchantMoved
        ? normalizeXlvStatDate(row.statDate ?? new Date())
        : existing?.relocatedAt ?? null;

      const write: AssignmentDeviceWrite = {
        id: createId(),
        deviceSn: row.deviceSn,
        operatorName: row.operatorName,
        managerName,
        companyName,
        merchantName: row.merchantName,
        salesUserId: salesUser?.id ?? null,
        managerUserId: managerUser?.id ?? null,
        statDate: row.statDate ?? existing?.statDate ?? null,
        cumulativeUsers: existing?.cumulativeUsers || row.cumulativeUsers || 0,
        cumulativeTxns: existing?.cumulativeTxns || row.cumulativeTxns || 0,
        cumulativeAmount:
          existing?.cumulativeAmount || row.cumulativeAmount || 0,
        lastTxnDate: row.lastTxnDate ?? existing?.lastTxnDate ?? null,
        sleepDays: row.sleepDays || existing?.sleepDays || 0,
        isActivated: row.isActivated,
        firstTxnDate: row.firstTxnDate ?? existing?.firstTxnDate ?? null,
        relocatedAt,
        importBatchId,
      };

      if (existing) updates.push(write);
      else {
        creates.push(write);
        createdSns.push(row.deviceSn);
      }
      if (merchantMoved) relocatedSns.push(row.deviceSn);

      if (managerName && !isXlvPlaceholderName(operatorName)) {
        inventoryRows.push({
          deviceSn: row.deviceSn,
          managerName,
          operatorName,
          storeName: row.merchantName,
          relocatedAt,
        });
      }
    }

    await bulkUpsertAssignmentDevices(creates, updates);
    createdDevices += creates.length;
    updatedDevices += updates.length;

    await onProgress?.(
      Math.min(pct + 2, 86),
      `同步库存 ${Math.min(offset + slice.length, uniqueRows.length).toLocaleString()} / ${uniqueRows.length.toLocaleString()}…`
    );
    const inventorySync = await syncInventoryFromSnAttribution(
      inventoryRows,
      uploadedById
    );
    inventorySynced += inventorySync.synced;
    await yieldImportTick();
  }

  const recomputeSns = [...new Set([...createdSns, ...relocatedSns])];
  if (recomputeSns.length > 0) {
    await onProgress?.(
      90,
      `重算考核 ${recomputeSns.length.toLocaleString()} 台（新建/换商户）…`
    );
    await recomputeXlvQualificationForDevices(recomputeSns, {
      onProgress: async (done, total) => {
        const pct = 90 + Math.round((done / Math.max(total, 1)) * 8);
        await onProgress?.(
          Math.min(pct, 98),
          `重算考核 ${done.toLocaleString()} / ${total.toLocaleString()}…`
        );
      },
    });
  } else {
    await onProgress?.(92, "归属写入完成（无需全量重算考核）");
  }

  console.info(
    `[xlv-import] assignment done created=${createdDevices} updated=${updatedDevices} rssMb=${rssMb()}`
  );

  return {
    snapshotRows: 0,
    createdDevices,
    updatedDevices,
    inventorySynced,
    rosterRowsWritten: 0,
    rosterCreated: 0,
    rosterUpdated: 0,
    uniqueOperators: 0,
    devicesBackfilledFromRoster: 0,
    managersInferredFromRoster,
    unmatchedManagers: [] as string[],
    unmatchedOperators: [...unmatchedOperators].sort(),
    uniqueDevices: uniqueSns.length,
  };
}

export async function importXlvExcelFile(
  buffer: Buffer,
  fileName: string,
  uploadedById: string,
  opts?: { onProgress?: XlvImportProgress }
): Promise<XlvImportResult> {
  return importXlvExcelBuffer(buffer, fileName, uploadedById, opts);
}

export async function importXlvExcelFileFromPath(
  filePath: string,
  fileName: string,
  uploadedById: string,
  opts?: { onProgress?: XlvImportProgress }
): Promise<XlvImportResult> {
  checkImportMemoryOrAbort();
  let buffer: Buffer | null = fs.readFileSync(filePath);
  try {
    checkImportMemoryOrAbort();
    const parsed = await parseXlvExcelInChildWithBuffer(buffer, fileName);
    buffer = null;
    maybeGc();
    return await importParsedXlvExcel(parsed, fileName, uploadedById, opts);
  } finally {
    buffer = null;
    await reclaimImportMemory("import-from-path-done");
  }
}

async function parseXlvExcelInChildWithBuffer(
  buffer: Buffer,
  fileName: string
) {
  const parsed = await parseXlvExcelBufferInChild(buffer, fileName);
  logImportMemoryRss("parse-child-done");
  return parsed;
}

async function importXlvExcelBuffer(
  buffer: Buffer,
  fileName: string,
  uploadedById: string,
  opts?: { onProgress?: XlvImportProgress }
): Promise<XlvImportResult> {
  const onProgress = opts?.onProgress;
  try {
    checkImportMemoryOrAbort();
    await onProgress?.(16, "正在解析 Excel…");
    const parsed = await parseXlvExcelInChildWithBuffer(buffer, fileName);
    maybeGc();
    return await importParsedXlvExcel(parsed, fileName, uploadedById, opts);
  } finally {
    await reclaimImportMemory("import-buffer-done");
  }
}

async function importParsedXlvExcel(
  parsed: Awaited<ReturnType<typeof parseXlvExcelBufferInChild>>,
  fileName: string,
  uploadedById: string,
  opts?: { onProgress?: XlvImportProgress }
): Promise<XlvImportResult> {
  const onProgress = opts?.onProgress;
  await onProgress?.(18, `解析完成 ${parsed.rows.length.toLocaleString()} 行…`);
  logImportMemoryRss("parse-parent-received");
  try {
    checkImportMemoryOrAbort();
  } catch (err) {
    parsed.rows.length = 0;
    invalidateXlvBoardCache();
    await reclaimImportMemory("parse-parent-abort");
    throw err;
  }
  if (parsed.errors.length && parsed.rows.length === 0) {
    return {
      format: parsed.format,
      totalRows: 0,
      importedRows: 0,
      snapshotRows: 0,
      createdDevices: 0,
      updatedDevices: 0,
      skippedRows: 0,
      sheetName: parsed.sheetName,
      status: "FAILED",
      errors: parsed.errors,
    };
  }

  const importLog = await db.importLog.create({
    data: {
      fileName,
      uploadedById,
      status: "PROCESSING",
      totalRows: parsed.rows.length,
    },
  });

  const totalParsedRows = parsed.rows.length;
  const rawRows = parsed.rows.filter((r) => r.format === "raw") as ParsedXlvRawRow[];
  const rosterRows = parsed.rows.filter((r) => r.format === "roster") as ParsedXlvRosterRow[];
  const assignmentRows = parsed.rows.filter(
    (r) => r.format === "assignment"
  ) as ParsedXlvAssignmentRow[];

  let snapshotRows = 0;
  let createdDevices = 0;
  let updatedDevices = 0;
  let importSummary: Partial<XlvImportSummary> = {};

  try {
  if (parsed.format === "raw") {
    parsed.rows.length = 0;
    maybeGc();
    try {
      const result = await importRawRows(
        rawRows,
        importLog.id,
        onProgress,
        xlvChannelFromFileName(fileName)
      );
      snapshotRows = result.snapshotRows;
      createdDevices = result.createdDevices;
      updatedDevices = result.updatedDevices;
      importSummary = {
        statDateRange: result.statDateRange,
        uniqueDevices: result.uniqueDevices,
        snapshotsWritten: result.snapshotRows,
        snapshotsCreated: result.snapshotStats.created,
        snapshotsUpdated: result.snapshotStats.updated,
        duplicateSnapshotsRemoved: result.snapshotStats.duplicatesRemoved,
        fileDuplicateRowsCollapsed: result.fileDuplicateRowsCollapsed,
        rosterRowsWritten: 0,
        rosterCreated: 0,
        rosterUpdated: 0,
        uniqueOperators: 0,
        devicesBackfilledFromRoster: 0,
        managersInferredFromRoster: 0,
        unmatchedManagers: [],
        unmatchedOperators: [],
      };
    } catch (err) {
      const failMsg =
        err instanceof XlvImportAbortedError
          ? err.message
          : err instanceof Error
            ? err.message
            : "导入失败，请重新上传。";
      await db.importLog
        .update({
          where: { id: importLog.id },
          data: {
            status: "FAILED",
            completedAt: new Date(),
          },
        })
        .catch(() => undefined);
      rawRows.length = 0;
      invalidateXlvBoardCache();
      await reclaimImportMemory("import-raw-abort");
      throw err instanceof XlvImportAbortedError
        ? err
        : new Error(failMsg);
    } finally {
      rawRows.length = 0;
    }
  } else if (parsed.format === "roster") {
    const result = await importRosterRows(rosterRows, importLog.id);
    importSummary = {
      uniqueDevices: 0,
      snapshotsWritten: 0,
      snapshotsCreated: 0,
      snapshotsUpdated: 0,
      duplicateSnapshotsRemoved: 0,
      fileDuplicateRowsCollapsed: 0,
      rosterRowsWritten: result.rosterRowsWritten,
      rosterCreated: result.rosterCreated,
      rosterUpdated: result.rosterUpdated,
      uniqueOperators: result.uniqueOperators,
      accountsCreated: result.accountsCreated,
      accountsUpdated: result.accountsUpdated,
      devicesBackfilledFromRoster: result.devicesBackfilledFromRoster,
      managersInferredFromRoster: 0,
      unmatchedManagers: result.unmatchedManagers,
      unmatchedOperators: result.unmatchedOperators,
    };
  } else {
    await onProgress?.(20, `解析完成，写入 SN 归属 ${assignmentRows.length.toLocaleString()} 行…`);
    const result = await importAssignmentRows(
      assignmentRows,
      importLog.id,
      uploadedById,
      onProgress
    );
    createdDevices = result.createdDevices;
    updatedDevices = result.updatedDevices;
    snapshotRows = result.snapshotRows;
    importSummary = {
      uniqueDevices: result.uniqueDevices,
      snapshotsWritten: result.snapshotRows,
      snapshotsCreated: 0,
      snapshotsUpdated: 0,
      duplicateSnapshotsRemoved: 0,
      fileDuplicateRowsCollapsed: 0,
      rosterRowsWritten: 0,
      rosterCreated: 0,
      rosterUpdated: 0,
      uniqueOperators: 0,
      devicesBackfilledFromRoster: 0,
      managersInferredFromRoster: result.managersInferredFromRoster,
      unmatchedManagers: result.unmatchedManagers,
      unmatchedOperators: result.unmatchedOperators,
    };
  }

  const importedRows =
    parsed.format === "roster"
      ? importSummary.rosterRowsWritten ?? 0
      : createdDevices + updatedDevices;
  const status =
    parsed.errors.length > 0 ? "PARTIAL" : ("SUCCESS" as const);

  const summary: XlvImportSummary = {
    format: parsed.format,
    sheetName: parsed.sheetName,
    columns: parsed.meta?.columns ?? [],
    rawRowsInFile: totalParsedRows,
    uniqueDevices: importSummary.uniqueDevices ?? 0,
    statDateRange: importSummary.statDateRange,
    snapshotsWritten: importSummary.snapshotsWritten ?? 0,
    snapshotsCreated: importSummary.snapshotsCreated ?? 0,
    snapshotsUpdated: importSummary.snapshotsUpdated ?? 0,
    fileDuplicateRowsCollapsed: importSummary.fileDuplicateRowsCollapsed ?? 0,
    duplicateSnapshotsRemoved: importSummary.duplicateSnapshotsRemoved ?? 0,
    devicesCreated: createdDevices,
    devicesUpdated: updatedDevices,
    rosterRowsWritten: importSummary.rosterRowsWritten ?? 0,
    rosterCreated: importSummary.rosterCreated ?? 0,
    rosterUpdated: importSummary.rosterUpdated ?? 0,
    uniqueOperators: importSummary.uniqueOperators ?? 0,
    accountsCreated: importSummary.accountsCreated ?? 0,
    accountsUpdated: importSummary.accountsUpdated ?? 0,
    devicesBackfilledFromRoster: importSummary.devicesBackfilledFromRoster ?? 0,
    managersInferredFromRoster: importSummary.managersInferredFromRoster ?? 0,
    unmatchedManagers: importSummary.unmatchedManagers ?? [],
    unmatchedOperators: importSummary.unmatchedOperators ?? [],
    warnings: parsed.errors,
    nextStep:
      parsed.format === "roster" && status === "SUCCESS"
        ? XLV_ROSTER_NEXT_STEP
        : undefined,
  };

  await db.importLog.update({
    where: { id: importLog.id },
    data: {
      status: status === "SUCCESS" ? "SUCCESS" : "PARTIAL",
      importedRows,
      completedAt: new Date(),
    },
  });

  maybeGc();

  return {
    importLogId: importLog.id,
    format: parsed.format,
    totalRows: totalParsedRows,
    importedRows,
    snapshotRows,
    createdDevices,
    updatedDevices,
    skippedRows: totalParsedRows - importedRows,
    sheetName: parsed.sheetName,
    status,
    errors: parsed.errors,
    summary,
  };
  } finally {
    parsed.rows.length = 0;
    rawRows.length = 0;
    rosterRows.length = 0;
    assignmentRows.length = 0;
    await reclaimImportMemory("import-parsed-done");
  }
}
