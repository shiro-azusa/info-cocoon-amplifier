// ============================================================
// dynamic-check.ts - [测试版] 评论作者的空间动态关键词检测
//
// ★ 为什么单独一个模块：
//   它要发网络请求、要限速、要缓存，不能塞进评论扫描的同步循环里。
//   扫描器只做两件事：查内存里的「命中集合」、把没查过的 mid 排队。
//
// ★ 接口（2026-12）：
//   1) api.vc.bilibili.com/dynamic_svr/v1/dynamic_svr/space_history
//      老接口，历史上一度不需要 WBI 签名
//   2) api.bilibili.com/x/polymer/web-dynamic/v1/feed/space
//      新接口，无登录态时必须 WBI 签名，否则返回 412 / -352
//   用户脚本跑在登录态下（GM_xmlhttpRequest 会带 .bilibili.com 的 Cookie），
//   所以先试老接口、失败再试新接口；两个都失败就把返回码抛给上层，
//   由调试入口 __ruozhi_dynamic(mid) 打印出来，便于定位是否需要补 WBI。
//
// ★ 风控约束（这些不是可选项）：
//   - 串行请求，间隔 RATE_MS
//   - 同一个 UID 24 小时内只查一次（成功/干净都会缓存）
//   - 失败不缓存，下一轮扫描会重试
// ============================================================
import { getConfig } from "./config";
import { log, warn } from "./debug";
import { gmFetch } from "./gm-fetch";

const TAG = "[ruozhi-filter/dynamic]";

/** 每个用户检查最近多少条动态 */
const CHECK_LIMIT = 10;

/** 两次请求之间的最小间隔（毫秒），避免触发风控 */
const RATE_MS = 600;

/** 检查结果缓存 */
const CACHE_KEY = "ruozhi-dynamic-cache";
const CACHE_TTL = 24 * 60 * 60 * 1000;
const CACHE_LIMIT = 2000;

export interface DynamicHit {
  mid: number;
  keyword: string;
  /** 命中的动态原文片段（用作黑名单理由） */
  excerpt: string;
}

export interface DynamicCheckResult {
  status: "hit" | "clean" | "failed";
  hit?: DynamicHit;
  /** status=failed 时的原因 */
  error?: string;
  /** 实际拿到的文案条数（诊断用） */
  count: number;
  /** 前几条文案（诊断用） */
  sample: string[];
}

type HitHandler = (hit: DynamicHit) => void | Promise<void>;

let hitHandler: HitHandler | null = null;

/** 注册「命中」回调（由 comment-scanner 注入，避免循环依赖） */
export function setDynamicHitHandler(h: HitHandler): void {
  hitHandler = h;
}

// ── 缓存 ──

interface CacheEntry {
  ts: number;
  status: "hit" | "clean";
  keyword?: string;
  excerpt?: string;
}

let cache: Map<number, CacheEntry> | null = null;

function loadCache(): Map<number, CacheEntry> {
  if (cache) return cache;
  const map = new Map<number, CacheEntry>();
  cache = map;
  try {
    const raw = GM_getValue(CACHE_KEY, "");
    if (!raw) return map;
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return map;
    for (const item of arr) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const mid = Number(item[0]);
      const entry = item[1] as CacheEntry;
      if (Number.isFinite(mid) && mid > 0 && entry && typeof entry.ts === "number") {
        map.set(mid, entry);
      }
    }
  } catch {
    // 缓存损坏就从空开始，不影响主流程
  }
  return map;
}

function persistCache(): void {
  try {
    const map = loadCache();
    const now = Date.now();
    for (const [mid, e] of map) {
      if (now - e.ts > CACHE_TTL) map.delete(mid);
    }
    let entries = Array.from(map.entries());
    if (entries.length > CACHE_LIMIT) {
      entries = entries
        .sort((a, b) => a[1].ts - b[1].ts)
        .slice(entries.length - CACHE_LIMIT);
      cache = new Map(entries);
    }
    GM_setValue(CACHE_KEY, JSON.stringify(entries));
  } catch {
    // GM 存储不可用时忽略：最坏情况是多查一次
  }
}

function readCache(mid: number): CacheEntry | null {
  const map = loadCache();
  const entry = map.get(mid);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL) {
    map.delete(mid);
    return null;
  }
  return entry;
}

function writeCache(mid: number, entry: CacheEntry): void {
  loadCache().set(mid, entry);
  persistCache();
}

// ── 统计（UI 展示用） ──

const stats = { checked: 0, hits: 0, failed: 0 };

export function getDynamicCheckStats(): {
  checked: number;
  hits: number;
  failed: number;
  cached: number;
} {
  return { ...stats, cached: loadCache().size };
}

// ── 队列（串行 + 限速） ──

const queue: number[] = [];
const queued = new Set<number>();
let pumping = false;

/**
 * 每个页面最多检查多少个新作者。
 * 一进评论区就有 20 个新作者，如果全查就是 20 次请求 —— 风控风险太高。
 * 额度按 URL 重置：换视频/翻页会重新获得额度。
 */
const SESSION_LIMIT = 10;
let sessionUrl = "";
let sessionCount = 0;

function takeSessionSlot(): boolean {
  const url = location.href;
  if (url !== sessionUrl) {
    sessionUrl = url;
    sessionCount = 0;
  }
  if (sessionCount >= SESSION_LIMIT) return false;
  sessionCount++;
  return true;
}

/** 当前页已用掉的检查额度（诊断用） */
export function getDynamicSessionUsage(): { used: number; limit: number } {
  return { used: sessionCount, limit: SESSION_LIMIT };
}

/** 排队检查一个用户（重复调用会自动去重） */
export function enqueueDynamicCheck(mid: number): void {
  if (!mid || mid <= 0) return;

  const cfg = getConfig();
  if (!cfg.enableDynamicKeyword) return;
  const keywords = (cfg.dynamicKeywords ?? []).filter((k) => k && k.trim());
  if (keywords.length === 0) return;

  if (queued.has(mid)) return;
  // 已经查过（命中或干净）就不必再排队
  if (readCache(mid)) return;

  if (!takeSessionSlot()) {
    log(TAG, `本页检查额度已用完（${SESSION_LIMIT}），跳过 UID ${mid}`);
    return;
  }

  queued.add(mid);
  queue.push(mid);
  void pump();
}

async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length > 0) {
      const mid = queue.shift() as number;
      queued.delete(mid);
      try {
        const result = await checkUserDynamics(mid, false);
        if (result.status === "hit" && result.hit && hitHandler) {
          await hitHandler(result.hit);
        }
      } catch (e) {
        warn(TAG, `检查 UID ${mid} 失败:`, e);
      }
      await sleep(RATE_MS);
    }
  } finally {
    pumping = false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ── 核心：检查单个用户 ──

/**
 * 检查一个用户的动态是否命中关键词。
 * @param force true = 忽略缓存（调试入口用）
 */
export async function checkUserDynamics(
  mid: number,
  force = false,
): Promise<DynamicCheckResult> {
  if (!mid || mid <= 0) {
    return { status: "failed", error: "无效的 UID", count: 0, sample: [] };
  }

  if (!force) {
    const cached = readCache(mid);
    if (cached) {
      stats.checked++;
      if (cached.status === "hit" && cached.keyword) {
        stats.hits++;
        return {
          status: "hit",
          hit: { mid, keyword: cached.keyword, excerpt: cached.excerpt ?? "" },
          count: 0,
          sample: [],
        };
      }
      return { status: "clean", count: 0, sample: [] };
    }
  }

  let texts: string[];
  try {
    texts = await fetchDynamicTexts(mid);
  } catch (e) {
    stats.failed++;
    return {
      status: "failed",
      error: e instanceof Error ? e.message : String(e),
      count: 0,
      sample: [],
    };
  }

  stats.checked++;

  const cfg = getConfig();
  const keywords = (cfg.dynamicKeywords ?? []).filter((k) => k && k.trim());
  const matched = matchKeywords(texts, keywords);

  if (matched) {
    stats.hits++;
    writeCache(mid, {
      ts: Date.now(),
      status: "hit",
      keyword: matched.keyword,
      excerpt: matched.excerpt,
    });
    return {
      status: "hit",
      hit: { mid, keyword: matched.keyword, excerpt: matched.excerpt },
      count: texts.length,
      sample: texts.slice(0, 3),
    };
  }

  writeCache(mid, { ts: Date.now(), status: "clean" });
  return { status: "clean", count: texts.length, sample: texts.slice(0, 3) };
}

/** 调试入口：强制查一次，不走缓存 */
export async function checkUserDynamicsNow(
  mid: number,
): Promise<DynamicCheckResult> {
  try {
    return await checkUserDynamics(mid, true);
  } catch (e) {
    stats.failed++;
    return {
      status: "failed",
      error: e instanceof Error ? e.message : String(e),
      count: 0,
      sample: [],
    };
  }
}

// ── 取动态文案 ──

async function fetchDynamicTexts(mid: number): Promise<string[]> {
  const errors: string[] = [];
  const referer = `https://space.bilibili.com/${mid}/dynamic`;

  // ① 老接口
  try {
    const url =
      `https://api.vc.bilibili.com/dynamic_svr/v1/dynamic_svr/space_history` +
      `?host_uid=${mid}&offset_dynamic_id=0&need_top=1`;
    const res = await gmFetch(url, { headers: { Referer: referer } });
    const json: any = await res.json();
    if (json?.code === 0 && Array.isArray(json?.data?.cards)) {
      const texts = json.data.cards
        .slice(0, CHECK_LIMIT)
        .flatMap((card: any) => extractLegacyCard(card));
      log(TAG, `老接口 OK: UID ${mid}, ${json.data.cards.length} 张卡, ${texts.length} 条文案`);
      return texts;
    }
    errors.push(`old code=${json?.code ?? "?"} ${json?.message ?? ""}`);
  } catch (e) {
    errors.push(`old ${e instanceof Error ? e.message : String(e)}`);
  }

  // ② 新接口
  try {
    const url =
      `https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space` +
      `?host_mid=${mid}&timezone_offset=-480`;
    const res = await gmFetch(url, { headers: { Referer: referer } });
    const json: any = await res.json();
    if (json?.code === 0 && Array.isArray(json?.data?.items)) {
      const texts = json.data.items
        .slice(0, CHECK_LIMIT)
        .flatMap((item: any) => extractPolymerItem(item));
      log(TAG, `新接口 OK: UID ${mid}, ${json.data.items.length} 条动态, ${texts.length} 条文案`);
      return texts;
    }
    errors.push(`new code=${json?.code ?? "?"} ${json?.message ?? ""}`);
  } catch (e) {
    errors.push(`new ${e instanceof Error ? e.message : String(e)}`);
  }

  throw new Error(errors.join(" | "));
}

/** 老接口：cards[].card 是一段 JSON 字符串 */
function extractLegacyCard(card: any): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === "string" && v.trim()) out.push(v.trim());
  };

  let item: any = null;
  try {
    item =
      typeof card?.card === "string" ? JSON.parse(card.card) : card?.card;
  } catch {
    // 解析失败就把原始串当文案（至少不会漏掉文字内容）
    push(card?.card);
    return out;
  }
  if (!item) return out;

  push(item.content); // 文字动态 / 转发附言
  push(item.title); // 视频投稿 / 专栏
  push(item.description); // 视频简介
  push(item.summary); // 专栏摘要
  if (item.orig) {
    push(item.orig.content);
    push(item.orig.title);
    push(item.orig.description);
  }
  return out;
}

/** 新接口：items[].modules.module_dynamic */
function extractPolymerItem(item: any): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === "string" && v.trim()) out.push(v.trim());
  };

  const collect = (modules: any) => {
    const md = modules?.module_dynamic;
    if (!md) return;
    push(md.desc?.text);
    push(md.topic?.name);
    const major = md.major;
    if (major?.archive) {
      push(major.archive.title);
      push(major.archive.desc);
    }
    if (major?.opus) {
      push(major.opus.title);
      push(major.opus.summary?.text);
    }
    if (major?.article) {
      push(major.article.title);
      push(major.article.desc);
    }
  };

  collect(item?.modules);
  if (item?.orig?.modules) collect(item.orig.modules);
  return out;
}

// ── 匹配 ──

function matchKeywords(
  texts: string[],
  keywords: string[],
): { keyword: string; excerpt: string } | null {
  for (const text of texts) {
    for (const raw of keywords) {
      const kw = raw.trim();
      if (!kw) continue;
      const idx = text.indexOf(kw);
      if (idx < 0) continue;
      const start = Math.max(0, idx - 30);
      const end = Math.min(text.length, idx + kw.length + 30);
      const excerpt = text.slice(start, end).replace(/\s+/g, " ").trim();
      return { keyword: kw, excerpt };
    }
  }
  return null;
}
