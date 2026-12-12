// ============================================================
// db.ts - IndexedDB 封装: 黑名单 & LRU缓存
// 性能关键: 启动时将数据加载到内存 Map，查询 O(1) 瞬间完成
// ============================================================
import { openDB, type IDBPDatabase } from "idb";
import type { BlacklistRecord, CacheEntry, AIVerdict } from "./types";
import { getConfig } from "./config";
import { log, warn } from "./debug";
import { record as recordLog } from "./logger";
import { strHash } from "./dom-utils";
import { UNKNOWN_UNAME } from "./comment-extractor";

// ── 同步拉黑去重 ──

/**
 * 已同步到 B站的 UID 集合。
 *
 * 为什么需要：同一个人可能在不同视频、或同一视频的多条评论下反复被判违规，
 * 没有去重就会对同一个 UID 反复调 x/relation/modify —— 既浪费关系链接口
 * 的频率配额，也会把「重复拉黑」的错误码刷进控制台。
 *
 * 用 GM 存储而不是 IndexedDB，是为了不引入数据库版本迁移：这份数据只是
 * 「别重复请求」的缓存，丢了最多多同步一次，不承担业务语义。
 */
const SYNCED_MIDS_KEY = "ruozhi-synced-mids";
const SYNCED_MIDS_LIMIT = 3000;

let syncedMids: Set<number> | null = null;

function loadSyncedMids(): Set<number> {
  if (syncedMids) return syncedMids;
  const set = new Set<number>();
  syncedMids = set;
  try {
    const raw = GM_getValue(SYNCED_MIDS_KEY, "");
    if (raw) {
      const arr: unknown = JSON.parse(raw);
      if (Array.isArray(arr)) {
        for (const v of arr) {
          const n = typeof v === "number" ? v : parseInt(String(v), 10);
          if (Number.isFinite(n) && n > 0) set.add(n);
        }
      }
    }
  } catch {
    // 存储损坏就从空集合开始，不影响主流程
  }
  return set;
}

function persistSyncedMids(): void {
  try {
    const arr = Array.from(loadSyncedMids());
    // 超过上限时丢弃最早的（Set 保持插入顺序）
    const trimmed =
      arr.length > SYNCED_MIDS_LIMIT
        ? arr.slice(arr.length - SYNCED_MIDS_LIMIT)
        : arr;
    GM_setValue(SYNCED_MIDS_KEY, JSON.stringify(trimmed));
  } catch {
    // GM 存储不可用时忽略：最坏情况只是多同步一次
  }
}

/** 该 UID 是否已经同步拉黑过 */
export function isSyncedToBilibili(mid: number): boolean {
  return mid > 0 && loadSyncedMids().has(mid);
}

function markSyncedToBilibili(mid: number): void {
  if (mid <= 0) return;
  const set = loadSyncedMids();
  if (set.has(mid)) return;
  set.add(mid);
  persistSyncedMids();
}

function unmarkSyncedToBilibili(mid: number): void {
  if (mid <= 0) return;
  const set = loadSyncedMids();
  if (!set.delete(mid)) return;
  persistSyncedMids();
}

/**
 * 同步拉黑到 B 站账号黑名单
 * @param mid 目标用户 UID
 * @returns true=已同步（含「本来就同步过」），false=失败或被跳过
 */
export async function syncBlockToBilibili(mid: number): Promise<boolean> {
  if (!mid || mid <= 0) return false;

  // 去重：同一个 UID 只请求一次
  if (isSyncedToBilibili(mid)) {
    log("[ruozhi-filter]", `UID ${mid} 已同步过，跳过重复请求`);
    return true;
  }

  const csrfMatch = document.cookie.match(/(?:^|;\s*)bili_jct=([^;]+)/);
  if (!csrfMatch) {
    console.warn("[ruozhi-filter] 未找到 bili_jct，可能未登录 B 站，跳过同步拉黑");
    return false;
  }
  const csrf = csrfMatch[1];

  const body = `fid=${mid}&act=5&re_src=11&csrf=${csrf}`;

  return new Promise<boolean>((resolve) => {
    GM_xmlhttpRequest({
      url: "https://api.bilibili.com/x/relation/modify",
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Origin": "https://space.bilibili.com",
        "Referer": "https://space.bilibili.com",
      },
      data: body,
      onload: (res) => {
        try {
          const json = JSON.parse(res.responseText);
          if (json.code === 0) {
            markSyncedToBilibili(mid);
            console.log(`[ruozhi-filter] 已同步拉黑 UID ${mid} 到 B 站`);
            recordLog("info", "[ruozhi-filter]", `同步拉黑到 B 站: UID ${mid}`);
            resolve(true);
            return;
          }
          console.warn(`[ruozhi-filter] 同步拉黑失败: ${json.code} ${json.message}`);
        } catch {
          console.warn("[ruozhi-filter] 同步拉黑响应解析失败");
        }
        resolve(false);
      },
      onerror: () => {
        console.warn("[ruozhi-filter] 同步拉黑请求出错");
        resolve(false);
      },
    });
  });
}

/**
 * 同步解除 B站账号黑名单中的拉黑
 * @param mid 目标用户 UID
 */
export async function syncUnblockFromBilibili(mid: number): Promise<void> {
  if (!mid || mid <= 0) return;

  const csrfMatch = document.cookie.match(/(?:^|;\s*)bili_jct=([^;]+)/);
  if (!csrfMatch) {
    console.warn("[ruozhi-filter] 未找到 bili_jct，可能未登录 B 站，跳过同步解除");
    return;
  }
  const csrf = csrfMatch[1];

  const body = `fid=${mid}&act=6&re_src=11&csrf=${csrf}`;

  return new Promise((resolve) => {
    GM_xmlhttpRequest({
      url: "https://api.bilibili.com/x/relation/modify",
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Origin": "https://space.bilibili.com",
        "Referer": "https://space.bilibili.com",
      },
      data: body,
      onload: (res) => {
        try {
          const json = JSON.parse(res.responseText);
          if (json.code === 0) {
            // 解除成功后清掉去重标记，之后再判违规仍可重新同步
            unmarkSyncedToBilibili(mid);
            console.log(`[ruozhi-filter] 已同步解除 B站拉黑 UID ${mid}`);
            recordLog("info", "[ruozhi-filter]", `同步解除 B站拉黑: UID ${mid}`);
          } else {
            console.warn(`[ruozhi-filter] 同步解除失败: ${json.code} ${json.message}`);
          }
        } catch {
          console.warn("[ruozhi-filter] 同步解除响应解析失败");
        }
        resolve();
      },
      onerror: () => {
        console.warn("[ruozhi-filter] 同步解除请求出错");
        resolve();
      },
    });
  });
}

/**
 * 根据配置判断是否应该把某条拉黑记录同步到 B站
 * @param severity 评论严重度
 * @param source   "manual"=用户手动, "auto"=AI 自动
 */
export function shouldSyncToBilibili(
  severity: AIVerdict["severity"],
  source: "auto" | "manual",
): boolean {
  try {
    const config = getConfig();
    const mode = config.syncBlockMode ?? "off";

    if (mode === "off") return false;

    if (source === "manual") return true;

    if (mode === "manual") return false;
    if (mode === "strict") return severity !== "none";
    const list = config.syncBlockSeverities ?? ["high", "block"];
    return list.includes(severity);
  } catch {
    return false;
  }
}

/** 根据配置判断是否应该同步解除 B站的拉黑 */
export function shouldSyncUnblock(): boolean {
    try {
        const config = getConfig();
        return config.syncUnblock === true;
    } catch {
        return false;
    }
}
const DB_NAME = "ruozhi-filter-db";
const DB_VERSION = 4;

/**
 * 用户名是否是「没解析出来」的占位名。
 *
 * ★ 占位名没有身份含义。黑名单原本的设计是「mid 优先，缺失时退回
 *   strHash(用户名)」——一旦占位名参与哈希，所有名字解析失败的评论
 *   都会算出同一个键，挤进同一条记录，然后互相命中、批量折叠。
 */
function isPlaceholderUname(uname: string): boolean {
  return uname.trim() === UNKNOWN_UNAME;
}

let dbPromise: Promise<IDBPDatabase> | null = null;

// ── 内存缓存（查询瞬间完成，无需 await）──

/** 黑名单内存索引: mid → record */
const blByMid = new Map<number, BlacklistRecord>();
/** 黑名单内存索引: username hash → record */
const blByUid = new Map<number, BlacklistRecord>();
/** 评论缓存内存索引: hash → entry (最多保留 3000 条) */
const cacheByHash = new Map<string, CacheEntry>();
/** 内存缓存是否已初始化 */
let memoryCacheReady = false;

function getDB(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) {
          if (!db.objectStoreNames.contains("blacklist")) {
            const bl = db.createObjectStore("blacklist", { keyPath: "mid" });
            bl.createIndex("timestamp", "timestamp");
            bl.createIndex("severity", "severity");
          }
        }
        if (oldVersion < 2) {
          // v2: 改用 username hash 作为key，先删旧表重建
          if (db.objectStoreNames.contains("blacklist")) {
            db.deleteObjectStore("blacklist");
          }
          const bl = db.createObjectStore("blacklist", {
            keyPath: "uid",
          });
          bl.createIndex("timestamp", "timestamp");
          bl.createIndex("severity", "severity");
        }
        if (oldVersion < 3) {
          // v3: 添加 source 字段 (manual/auto)，旧数据默认为 auto
          // 新字段自动兼容，无需重建store
        }
        if (oldVersion < 4) {
          // v4: 改回 mid 作为主键 (username hash 不稳定，用户可改名)
          if (db.objectStoreNames.contains("blacklist")) {
            db.deleteObjectStore("blacklist");
          }
          const bl = db.createObjectStore("blacklist", { keyPath: "mid" });
          bl.createIndex("timestamp", "timestamp");
          bl.createIndex("severity", "severity");
          bl.createIndex("uid", "uid");
        }
        if (!db.objectStoreNames.contains("cache")) {
          const c = db.createObjectStore("cache", { keyPath: "hash" });
          c.createIndex("timestamp", "timestamp");
        }
      },
    });
  }
  return dbPromise;
}

// ---------- 工具 ----------

/** 根据用户名生成黑名单key */
export function blacklistKey(uname: string): number {
  return strHash(uname.trim());
}

/** 生成评论hash (基于内容和uid) */
export function commentHash(message: string, mid: number): string {
  const input = `${mid}:${message.trim().slice(0, 200)}`;
  return strHash(input).toString(16);
}

// ---------- 黑名单操作 ----------

/** 同步查询黑名单（内存命中，O(1)，无需 await） */
export function isBlacklistedSync(
  mid: number,
  uname: string,
): BlacklistRecord | null {
  if (mid > 0) {
    const record = blByMid.get(mid);
    if (record) return record;
  }
  // ★ 占位名没有身份含义，不能拿它去查名字哈希：
  //   否则任何一条历史脏记录都会让所有「名字没解析出来」的评论被折叠。
  if (isPlaceholderUname(uname)) return null;
  const uid = blacklistKey(uname);
  return blByUid.get(uid) ?? null;
}

/** 同步查询缓存（内存命中，O(1)，无需 await） */
export function getCacheSync(hash: string): CacheEntry | null {
  return cacheByHash.get(hash) ?? null;
}

/** 查询用户是否在黑名单中 (key = mid, fallback to username hash) */
export async function isBlacklisted(
  mid: number,
  uname: string,
): Promise<BlacklistRecord | null> {
  // 优先查内存
  const mem = isBlacklistedSync(mid, uname);
  if (mem) return mem;

  const db = await getDB();
  // 优先用 mid（B站UID唯一且稳定）
  if (mid > 0) {
    const record = await db.get("blacklist", mid);
    if (record) return record;
  }
  // ★ 同 isBlacklistedSync：占位名不参与名字哈希查询
  if (isPlaceholderUname(uname)) return null;
  // fallback: username hash (mid为0时)
  return (
    (await db.getFromIndex("blacklist", "uid", blacklistKey(uname))) ?? null
  );
}

/** 将用户加入黑名单 (key = mid, fallback to username hash) */
export async function addToBlacklist(record: BlacklistRecord): Promise<void> {
  const placeholder = isPlaceholderUname(record.uname);

  // ★ 名字没解析出来 + 没有 mid = 没有可靠身份，写进去只能得到一条会误伤
  //   所有人的脏记录。宁可不写：这条评论本身仍会按正文 hash 折叠。
  if (placeholder && record.mid <= 0) {
    warn(
      "[ruozhi-filter]",
      "拒绝写入黑名单：用户名未解析且无 mid（会与其他用户碰撞）",
    );
    return;
  }

  const db = await getDB();
  // 占位名不进 uid 索引，避免后续按名字误匹配
  const uid = placeholder ? 0 : blacklistKey(record.uname);
  // B站新UI的Shadow DOM不总是暴露data-mid，此时用username hash做key
  const key = record.mid > 0 ? record.mid : uid;
  const entry = { ...record, mid: key, uid };
  await db.put("blacklist", entry);
  recordLog(
    "info",
    "[ruozhi-filter]",
    `加入黑名单: ${record.uname} (mid=${record.mid}) ${record.reason}`,
  );
  // 同步更新内存
  if (memoryCacheReady) {
    blByMid.set(key, entry);
    if (uid > 0) blByUid.set(uid, entry);
  }
}

/** 获取所有黑名单记录 */
export async function getAllBlacklist(): Promise<BlacklistRecord[]> {
  const db = await getDB();
  return db.getAll("blacklist");
}

/** 从黑名单移除 (by mid) */
export async function removeFromBlacklist(mid: number): Promise<void> {
  const db = await getDB();
  // 同步删除内存
  const record = blByMid.get(mid);
  if (record) {
    blByMid.delete(mid);
    if (record.uid) blByUid.delete(record.uid);
  }
  await db.delete("blacklist", mid);
  recordLog("info", "[ruozhi-filter]", `移除黑名单: mid=${mid}`);
}

/** 获取黑名单总数 */
export async function getBlacklistCount(): Promise<number> {
  const db = await getDB();
  return db.count("blacklist");
}

/** 清空黑名单 */
export async function clearBlacklist(): Promise<void> {
  const db = await getDB();
  blByMid.clear();
  blByUid.clear();
  await db.clear("blacklist");
}

// ---------- LRU 缓存操作 ----------

/** 查询缓存 */
export async function getCache(hash: string): Promise<CacheEntry | null> {
  // 优先查内存
  const mem = cacheByHash.get(hash);
  if (mem) {
    if (Date.now() - mem.timestamp > 24 * 60 * 60 * 1000) {
      cacheByHash.delete(hash);
      return null;
    }
    return mem;
  }

  const db = await getDB();
  const entry = await db.get("cache", hash);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > 24 * 60 * 60 * 1000) {
    await db.delete("cache", hash);
    return null;
  }
  return entry;
}

/** 写入缓存 */
export async function setCache(entry: CacheEntry): Promise<void> {
  const db = await getDB();
  await db.put("cache", entry);
  // 同步更新内存（LRU: 超过上限时删除最旧的）
  if (memoryCacheReady) {
    cacheByHash.set(entry.hash, entry);
    if (cacheByHash.size > 3000) {
      const oldest = [...cacheByHash.entries()].sort(
        (a, b) => a[1].timestamp - b[1].timestamp,
      )[0];
      if (oldest) cacheByHash.delete(oldest[0]);
    }
  }
}

/** 删除单条评论缓存（同时清除内存和 IndexedDB） */
export async function deleteCommentFromCache(hash: string): Promise<void> {
  cacheByHash.delete(hash);
  const db = await getDB();
  await db.delete("cache", hash);
}

/** 清空缓存 */
export async function clearCache(): Promise<void> {
  const db = await getDB();
  cacheByHash.clear();
  await db.clear("cache");
}

/** 清理过期缓存 (保留最近5000条) */
export async function pruneCache(): Promise<void> {
  const db = await getDB();
  // 同时清理内存
  const now = Date.now();
  const expiry = 24 * 60 * 60 * 1000;
  for (const [hash, entry] of cacheByHash) {
    if (now - entry.timestamp > expiry) cacheByHash.delete(hash);
  }
  // 截断到 3000
  if (cacheByHash.size > 3000) {
    const sorted = [...cacheByHash.entries()].sort(
      (a, b) => b[1].timestamp - a[1].timestamp,
    );
    cacheByHash.clear();
    for (const [hash, entry] of sorted.slice(0, 3000)) {
      cacheByHash.set(hash, entry);
    }
  }

  const all = await db.getAll("cache");
  all.sort((a, b) => b.timestamp - a.timestamp);
  const keep = all.slice(0, 5000);
  const keepHashes = new Set(keep.map((e) => e.hash));
  const toDelete = all.filter((e) => !keepHashes.has(e.hash));
  const tx = db.transaction("cache", "readwrite");
  for (const entry of toDelete) {
    await tx.store.delete(entry.hash);
  }
  await tx.done;
}

// ── 内存缓存初始化 ──

/** 初始化内存缓存：从 IndexedDB 加载所有黑名单和缓存到内存 */
export async function initMemoryCache(): Promise<void> {
  if (memoryCacheReady) return;
  try {
    const db = await getDB();
    const allBL = await db.getAll("blacklist");
    for (const record of allBL) {
      blByMid.set(record.mid, record);
      if (record.uid) blByUid.set(record.uid, record);
    }

    const allCache = await db.getAll("cache");
    const now = Date.now();
    const expiry = 24 * 60 * 60 * 1000;
    allCache.sort((a, b) => b.timestamp - a.timestamp);
    for (const entry of allCache.slice(0, 3000)) {
      if (now - entry.timestamp <= expiry) {
        cacheByHash.set(entry.hash, entry);
      }
    }

    memoryCacheReady = true;
    log(
      "[ruozhi-filter]",
      `Memory cache ready: 黑名单=${blByMid.size}条, 缓存=${cacheByHash.size}条`,
    );
  } catch (err) {
    console.error("[ruozhi-filter]", "Memory cache init failed:", err);
    // 失败不阻塞，走 IndexedDB 降级路径
  }
}
