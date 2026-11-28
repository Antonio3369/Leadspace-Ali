/**
 * 看板/设备查询后的内存回收。
 * 查询峰值过去后清掉短时缓存并建议 GC，避免工作集长期钉在 1GB+。
 */
import {
  maybeGc,
  rssMb,
  yieldImportTick,
} from "@/services/import/xlv-import-memory";
import { invalidateXlvBoardCache } from "@/services/xlv/board-cache";

/** 超过该 RSS 就主动清缓存并 GC（低于导入中止线，给后续导入留余量） */
export const XLV_QUERY_RECLAIM_RSS_MB = 600;

export function shouldReclaimXlvQueryMemory(rssMbValue: number = rssMb()) {
  return rssMbValue >= XLV_QUERY_RECLAIM_RSS_MB;
}

export async function releaseXlvQueryMemory(stage: string): Promise<number> {
  invalidateXlvBoardCache();
  maybeGc();
  await yieldImportTick();
  maybeGc();
  const used = rssMb();
  console.info(`[xlv-query] mem rssMb=${used} stage=${stage}`);
  return used;
}

export async function withXlvQueryMemory<T>(
  stage: string,
  fn: () => Promise<T>
): Promise<T> {
  try {
    return await fn();
  } finally {
    if (shouldReclaimXlvQueryMemory()) {
      await releaseXlvQueryMemory(`${stage}-reclaim`);
    }
  }
}
