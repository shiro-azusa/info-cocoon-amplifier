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

/** 每个动态取前几条评论 */
const COMMENT_COUNT = 2;

/** 检查几条动态的评论区（1 动态列表 + N 评论 = 1+N 请求/作者） */
const COMMENT_DYNAMIC_LIMIT = 3;

/** 检查结果缓存 */
const CACHE_KEY = "ruozhi-dynamic-cache";
const CACHE_TTL = 24 * 60 * 60 * 1000;
const CACHE_LIMIT = 2000;

/** 命中来源 */
export type AuthorHitKind =
  | "keyword"
  | "blocked_by_user"
  | "comment_restriction";

export interface DynamicHit {
  mid: number;
  kind: AuthorHitKind;
  /** kind=keyword 时是命中的词，其它为空 */
  keyword?: string;
  /** 可直接用于折叠条 / 黑名单理由的说明 */
  label: string;
  /** 命中内容片段 */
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
  kind?: AuthorHitKind;
  label?: string;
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
 * 检查评论区时每个作者要多发 N 次请求，所以额度进一步收紧。
 * 额度按 URL 重置：换视频/翻页会重新获得额度。
 */
function sessionLimit(): number {
  return getConfig().dynamicCheckComments ? 3 : 10;
}
let sessionUrl = "";
let sessionCount = 0;

function takeSessionSlot(): boolean {
  const url = location.href;
  if (url !== sessionUrl) {
    sessionUrl = url;
    sessionCount = 0;
  }
  const limit = sessionLimit();
  if (sessionCount >= limit) return false;
  sessionCount++;
  return true;
}

/** 当前页已用掉的检查额度（诊断用） */
export function getDynamicSessionUsage(): { used: number; limit: number } {
  return { used: sessionCount, limit: sessionLimit() };
}

/** 排队检查一个用户（重复调用会自动去重） */
export function enqueueDynamicCheck(mid: number): void {
  if (!mid || mid <= 0) return;

  const cfg = getConfig();
  const textKeywords = (cfg.dynamicKeywords ?? []).filter((k) => k && k.trim());
  const commentKeywords = (cfg.dynamicCommentKeywords ?? [])
    .filter((k) => k && k.trim());
  // 评论区关键词为空时回退到正文关键词，保持老用户行为不变
  const effCommentKeywords =
    commentKeywords.length > 0 ? commentKeywords : textKeywords;

  const hasText = cfg.enableDynamicKeyword && textKeywords.length > 0;
  const hasComment =
    cfg.dynamicCheckComments && effCommentKeywords.length > 0;
  // ★ 解耦：正文、评论区、被拉黑、评论权限各自独立，任一启用就排队
  const hasBlocked = cfg.checkBlockedByUser === true;
  const hasRestriction = cfg.checkCommentRestriction === true;
  if (!hasText && !hasComment && !hasBlocked && !hasRestriction) return;

  if (queued.has(mid)) return;
  // 已经查过（命中或干净）就不必再排队
  if (readCache(mid)) return;

  if (!takeSessionSlot()) {
    log(TAG, `本页检查额度已用完（${sessionLimit()}），跳过 UID ${mid}`);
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
      if (cached.status === "hit") {
        stats.hits++;
        return {
          status: "hit",
          hit: {
            mid,
            kind: cached.kind ?? "keyword",
            keyword: cached.kind === "keyword" ? cached.label : undefined,
            label: cached.label ?? "命中关键词",
            excerpt: cached.excerpt ?? "",
          },
          count: 0,
          sample: [],
        };
      }
      return { status: "clean", count: 0, sample: [] };
    }
  }

  const cfg = getConfig();
  const textKeywords = (cfg.dynamicKeywords ?? []).filter((k) => k && k.trim());
  const commentKeywords = (cfg.dynamicCommentKeywords ?? [])
    .filter((k) => k && k.trim());
  // 评论区关键词为空时回退到正文关键词，保持老行为
  const effCommentKeywords =
    commentKeywords.length > 0 ? commentKeywords : textKeywords;

  // 只有真需要动态列表时才拉：纯「被拉黑」检查不需要动态
  const needItems =
    (cfg.enableDynamicKeyword && textKeywords.length > 0) ||
    (cfg.dynamicCheckComments && effCommentKeywords.length > 0) ||
    cfg.checkCommentRestriction;

  let items: DynamicItem[] = [];
  let fetchError: string | null = null;
  if (needItems) {
    try {
      // 检查评论区时优先用新接口：它带 basic.comment_type / comment_id_str，
      // 能给出更可靠的评论区路由；正文匹配仍走老接口优先。
      items = await fetchDynamics(mid, cfg.dynamicCheckComments === true);
    } catch (e) {
      fetchError = e instanceof Error ? e.message : String(e);
    }
  }

  stats.checked++;

  const allTexts = items.flatMap((it) => it.texts);
  let hit: DynamicHit | null = null;

  // ① 动态正文关键词
  if (cfg.enableDynamicKeyword && textKeywords.length > 0) {
    const m = matchKeywords(allTexts, textKeywords);
    if (m) {
      hit = {
        mid,
        kind: "keyword",
        keyword: m.keyword,
        label: `命中「${m.keyword}」`,
        excerpt: m.excerpt,
      };
    }
  }

  // ② 动态评论区关键词（独立开关；正文未命中才继续，省请求）
  if (!hit && cfg.dynamicCheckComments && effCommentKeywords.length > 0) {
    for (const item of items.slice(0, COMMENT_DYNAMIC_LIMIT)) {
      let commentTexts: string[];
      try {
        commentTexts = await fetchDynamicComments(item);
      } catch (e) {
        warn(TAG, `取动态评论失败 dynamicId=${item.dynamicId}:`, e);
        continue;
      }
      if (commentTexts.length === 0) continue;
      const m = matchKeywords(commentTexts, effCommentKeywords);
      if (m) {
        hit = {
          mid,
          kind: "keyword",
          keyword: m.keyword,
          label: `评论区命中「${m.keyword}」`,
          excerpt: m.excerpt,
        };
        break;
      }
      await sleep(400);
    }
  }

  // ③ 对方是否拉黑了你（1 次请求，不依赖动态列表）
  if (!hit && cfg.checkBlockedByUser) {
    try {
      if (await isBlockedByUser(mid)) {
        hit = {
          mid,
          kind: "blocked_by_user",
          label: "对方已拉黑你",
          excerpt: "be_relation.attribute=128",
        };
      }
    } catch (e) {
      warn(TAG, `关系检查失败 UID ${mid}:`, e);
    }
  }

  // ④ 对方是否限制/关闭了评论区（取最近一条动态的 reply config）
  if (!hit && cfg.checkCommentRestriction && items.length > 0) {
    try {
      if (await isCommentRestricted(items[0])) {
        hit = {
          mid,
          kind: "comment_restriction",
          label: "对方限制了评论区",
          excerpt: `动态 ${items[0].dynamicId} config.read_only=true`,
        };
      }
    } catch (e) {
      warn(TAG, `评论权限检查失败 UID ${mid}:`, e);
    }
  }

  if (hit) {
    stats.hits++;
    writeCache(mid, {
      ts: Date.now(),
      status: "hit",
      kind: hit.kind,
      label: hit.label,
      excerpt: hit.excerpt,
    });
    return { status: "hit", hit, count: allTexts.length, sample: allTexts.slice(0, 3) };
  }

  // 动态列表拉取失败且没有其它检测可用 → 算失败，不写缓存（下次重试）
  if (fetchError && items.length === 0) {
    stats.failed++;
    return { status: "failed", error: fetchError, count: 0, sample: [] };
  }

  writeCache(mid, { ts: Date.now(), status: "clean" });
  return { status: "clean", count: allTexts.length, sample: allTexts.slice(0, 3) };
}

/**
 * 对方是否拉黑了你。
 * ★ x/space/acc/relation 返回 relation（自己→对方）与 be_relation（对方→自己），
 *   be_relation.attribute 的 128 位 = 对方拉黑了你。
 */
async function isBlockedByUser(mid: number): Promise<boolean> {
  const url = `https://api.bilibili.com/x/space/acc/relation?mid=${mid}`;
  const res = await gmFetch(url, {
    headers: { Referer: `https://space.bilibili.com/${mid}` },
  });
  const json: any = await res.json();
  if (json?.code !== 0) return false;
  const attr = json?.data?.be_relation?.attribute;
  return typeof attr === "number" && (attr & 128) !== 0;
}

/**
 * 对方是否限制/关闭了评论区。
 * 读 x/v2/reply 的 data.config.read_only：true = 只读（关闭评论或仅特定人能评论）。
 */
async function isCommentRestricted(item: DynamicItem): Promise<boolean> {
  const attempts: Array<{ type: string; oid: string }> = [];
  if (item.commentType && item.commentOid) {
    attempts.push({ type: item.commentType, oid: item.commentOid });
  }
  if (item.dynamicId) {
    attempts.push({ type: "11", oid: item.dynamicId });
    attempts.push({ type: "17", oid: item.dynamicId });
  }

  const tried = new Set<string>();
  for (const { type, oid } of attempts) {
    const key = `${type}:${oid}`;
    if (tried.has(key) || !oid) continue;
    tried.add(key);
    const url =
      `https://api.bilibili.com/x/v2/reply?type=${type}&oid=${oid}&pn=1&ps=1`;
    try {
      const res = await gmFetch(url, {
        headers: { Referer: "https://t.bilibili.com/" },
      });
      const json: any = await res.json();
      if (json?.code === 0 && json?.data?.config) {
        return json.data.config.read_only === true;
      }
    } catch {
      // 换下一个组合
    }
  }
  return false;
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

/**
 * 调试入口：打印动态列表的评论区路由字段 + 第一条动态的评论抓取结果。
 * 用于确认 B 站评论区的 type/oid 该怎么取。
 */
export async function probeDynamicRouting(mid: number): Promise<void> {
  const items = await fetchDynamics(mid, true);
  console.group(`[ruozhi-filter/dynamic] UID ${mid} 路由探测`);
  items.slice(0, COMMENT_DYNAMIC_LIMIT).forEach((it, i) => {
    console.log(
      `#${i} dynamicId=${it.dynamicId} commentType=${it.commentType || "(空)"} commentOid=${it.commentOid} texts=${it.texts.length}`,
    );
  });
  if (items.length > 0) {
    const comments = await fetchDynamicComments(items[0]);
    console.log(`#0 评论抓取结果（${comments.length} 条）:`, comments);
  }
  console.groupEnd();
}

// ── 新检测探针（字段尚未确定，先摸清接口） ──

/**
 * 调试入口：探测「是否被对方拉黑」。
 * ★ x/space/acc/relation 返回 relation（自己→对方）与 be_relation（对方→自己），
 *   be_relation.attribute 的 128 位 = 对方拉黑了你。
 */
export async function probeRelation(mid: number): Promise<void> {
  console.group(`[ruozhi-filter] UID ${mid} 关系探测`);
  const referer = `https://space.bilibili.com/${mid}`;

  const dump = async (label: string, url: string) => {
    try {
      const res = await gmFetch(url, { headers: { Referer: referer } });
      const json: any = await res.json();
      console.log(label, JSON.stringify(json).slice(0, 1600));
    } catch (e) {
      console.warn(label, "失败:", e);
    }
  };

  await dump(
    "x/space/acc/relation",
    `https://api.bilibili.com/x/space/acc/relation?mid=${mid}`,
  );
  await dump(
    "x/relation/stat",
    `https://api.bilibili.com/x/relation/stat?vmid=${mid}`,
  );
  console.groupEnd();
}

/**
 * 调试入口：探测「评论权限」（仅关注7天可评论 / 关闭评论区 / 仅UP关注可评论）。
 * 取该用户最新一条动态，打印 x/v2/reply 的原始响应，从里面对照权限字段。
 */
export async function probeCommentPermission(mid: number): Promise<void> {
  console.group(`[ruozhi-filter] UID ${mid} 评论权限探测`);
  const referer = "https://t.bilibili.com/";

  let items: DynamicItem[];
  try {
    items = await fetchDynamics(mid, true);
  } catch (e) {
    console.warn("拉取动态失败:", e);
    console.groupEnd();
    return;
  }
  if (items.length === 0) {
    console.log("该用户没有动态");
    console.groupEnd();
    return;
  }

  const first = items[0];
  const attempts: Array<{ type: string; oid: string }> = [];
  if (first.commentType && first.commentOid) {
    attempts.push({ type: first.commentType, oid: first.commentOid });
  }
  if (first.dynamicId) {
    attempts.push({ type: "11", oid: first.dynamicId });
    attempts.push({ type: "17", oid: first.dynamicId });
  }

  for (const { type, oid } of attempts) {
    const url =
      `https://api.bilibili.com/x/v2/reply?type=${type}&oid=${oid}&pn=1&ps=1`;
    try {
      const res = await gmFetch(url, { headers: { Referer: referer } });
      const json: any = await res.json();
      console.log(`type=${type} oid=${oid}`, JSON.stringify(json).slice(0, 1600));
    } catch (e) {
      console.warn(`type=${type} oid=${oid} 失败:`, e);
    }
  }
  console.groupEnd();
}

// ── 取动态（含评论区路由信息） ──

interface DynamicItem {
  /** 动态 id */
  dynamicId: string;
  /** 评论区 type（11=图文, 17=转发/纯文字, 1=视频…），可能为空 */
  commentType: string;
  /** 评论区 oid（basic.comment_id_str 或动态 id），可能为空 */
  commentOid: string;
  texts: string[];
}

/** 拉取动态列表；preferPolymer 时优先用新接口（带评论区路由 basic 字段） */
async function fetchDynamics(mid: number, preferPolymer = false): Promise<DynamicItem[]> {
  const errors: string[] = [];
  const referer = `https://space.bilibili.com/${mid}/dynamic`;

  const tryLegacy = async (): Promise<DynamicItem[] | null> => {
    try {
      const url =
        `https://api.vc.bilibili.com/dynamic_svr/v1/dynamic_svr/space_history` +
        `?host_uid=${mid}&offset_dynamic_id=0&need_top=1`;
      const res = await gmFetch(url, { headers: { Referer: referer } });
      const json: any = await res.json();
      if (json?.code === 0 && Array.isArray(json?.data?.cards)) {
        const items = json.data.cards
          .slice(0, CHECK_LIMIT)
          .map((card: any) => legacyCardToItem(card));
        log(TAG, `老接口 OK: UID ${mid}, ${items.length} 条动态`);
        return items;
      }
      errors.push(`old code=${json?.code ?? "?"} ${json?.message ?? ""}`);
    } catch (e) {
      errors.push(`old ${e instanceof Error ? e.message : String(e)}`);
    }
    return null;
  };

  const tryPolymer = async (): Promise<DynamicItem[] | null> => {
    try {
      const url =
        `https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space` +
        `?host_mid=${mid}&timezone_offset=-480`;
      const res = await gmFetch(url, { headers: { Referer: referer } });
      const json: any = await res.json();
      if (json?.code === 0 && Array.isArray(json?.data?.items)) {
        const items = json.data.items
          .slice(0, CHECK_LIMIT)
          .map((item: any) => polymerItemToItem(item));
        log(TAG, `新接口 OK: UID ${mid}, ${items.length} 条动态`);
        return items;
      }
      errors.push(`new code=${json?.code ?? "?"} ${json?.message ?? ""}`);
    } catch (e) {
      errors.push(`new ${e instanceof Error ? e.message : String(e)}`);
    }
    return null;
  };

  if (preferPolymer) {
    return (
      (await tryPolymer()) ??
      (await tryLegacy()) ??
      (() => {
        throw new Error(errors.join(" | "));
      })()
    );
  }
  return (
    (await tryLegacy()) ??
    (await tryPolymer()) ??
    (() => {
      throw new Error(errors.join(" | "));
    })()
  );
}

/** 老接口：cards[].card 是一段 JSON 字符串，路由信息在 cards[].desc */
function legacyCardToItem(card: any): DynamicItem {
  const desc = card?.desc ?? {};
  const dynamicId = String(
    desc.dynamic_id_str ?? desc.dynamic_id ?? desc.rid ?? "",
  );
  return {
    dynamicId,
    commentType: "", // 老接口没有可靠的评论区 type，交给评论请求里的回退组合
    commentOid: dynamicId,
    texts: extractLegacyCardTexts(card),
  };
}

function extractLegacyCardTexts(card: any): string[] {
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

/** 新接口：items[] */
function polymerItemToItem(item: any): DynamicItem {
  const dynamicId = String(item?.id_str ?? "");
  const basic = item?.basic ?? {};
  return {
    dynamicId,
    commentType: String(basic?.comment_type ?? ""),
    commentOid: String(basic?.comment_id_str ?? dynamicId),
    texts: extractPolymerItemTexts(item),
  };
}

/** 新接口：items[].modules.module_dynamic */
function extractPolymerItemTexts(item: any): string[] {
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

// ── 取动态评论 ──

/**
 * 拉取一条动态的前 COMMENT_COUNT 条评论。
 *
 * ★ B 站动态评论区的路由很乱：图文用 comment_id_str + type=11，转发/纯文字
 *   用动态 id + type=17。这里按「自带路由优先，回退常见组合」逐个尝试，
 *   最多 3 次，避免刷屏风控。
 */
async function fetchDynamicComments(item: DynamicItem): Promise<string[]> {
  const referer = "https://t.bilibili.com/";
  const attempts: Array<{ type: string; oid: string }> = [];

  if (item.commentType && item.commentOid) {
    attempts.push({ type: item.commentType, oid: item.commentOid });
  }
  if (item.dynamicId) {
    attempts.push({ type: "11", oid: item.dynamicId });
    attempts.push({ type: "17", oid: item.dynamicId });
  }

  const tried = new Set<string>();
  for (const { type, oid } of attempts) {
    const key = `${type}:${oid}`;
    if (tried.has(key) || !oid) continue;
    tried.add(key);

    const url =
      `https://api.bilibili.com/x/v2/reply` +
      `?type=${type}&oid=${oid}&pn=1&ps=${COMMENT_COUNT}&sort=0`;
    try {
      const res = await gmFetch(url, { headers: { Referer: referer } });
      const json: any = await res.json();
      const texts = extractReplyTexts(json);
      if (json?.code === 0 && texts.length > 0) {
        log(TAG, `评论接口 OK: type=${type} oid=${oid} ${texts.length} 条`);
        return texts;
      }
    } catch (e) {
      warn(TAG, `评论请求失败 type=${type} oid=${oid}:`, e);
    }
  }
  return [];
}

function extractReplyTexts(json: any): string[] {
  const out: string[] = [];
  const replies = json?.data?.replies;
  if (!Array.isArray(replies)) return out;
  for (const r of replies) {
    const msg = r?.content?.message;
    if (typeof msg === "string" && msg.trim()) out.push(msg.trim());
  }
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
