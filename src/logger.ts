// ============================================================
// logger.ts - 操作日志：记录插件做了什么，方便排查问题
//
// 设计要点：
//   - 环形缓冲，上限 300 条（超出丢弃最旧的）
//   - 内存里实时可见；用 GM 存储持久化，跨刷新保留
//   - 持久化去抖（2 秒），避免每次操作都写一遍
//   - ★ 反序列化时脱敏：apiKey / token / Authorization / secret 等只留前 4 位
// ============================================================

export type LogLevel = "info" | "warn" | "error" | "debug";

export interface LogEntry {
  ts: number;
  level: LogLevel;
  tag: string;
  msg: string;
}

const KEY = "ruozhi-log";
const LIMIT = 300;
const FLUSH_MS = 2000;

let buffer: LogEntry[] = [];
let loaded = false;
let dirty = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function isValid(e: unknown): e is LogEntry {
  if (!e || typeof e !== "object") return false;
  const o = e as Record<string, unknown>;
  return (
    typeof o.ts === "number" &&
    typeof o.level === "string" &&
    typeof o.msg === "string"
  );
}

function load(): void {
  if (loaded) return;
  loaded = true;
  try {
    const raw = GM_getValue(KEY, "");
    if (!raw) return;
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return;
    buffer = (arr as unknown[]).filter(isValid).slice(-LIMIT);
  } catch {
    buffer = [];
  }
}

function scheduleFlush(): void {
  dirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (!dirty) return;
    dirty = false;
    try {
      GM_setValue(KEY, JSON.stringify(buffer.slice(-LIMIT)));
    } catch {
      // 存储不可用时忽略：日志只活在本次会话
    }
  }, FLUSH_MS);
}

/** 追加一条日志 */
export function record(level: LogLevel, tag: string, message: string): void {
  load();
  buffer.push({ ts: Date.now(), level, tag, msg: message.slice(0, 500) });
  if (buffer.length > LIMIT) buffer.splice(0, buffer.length - LIMIT);
  scheduleFlush();
}

/** 取日志，最新的在最前 */
export function getLogs(): LogEntry[] {
  load();
  return buffer.slice().reverse();
}

/** 清空日志 */
export function clearLogs(): void {
  buffer = [];
  dirty = false;
  try {
    GM_setValue(KEY, "[]");
  } catch {
    /* */
  }
}

/** 导出为 JSON 文本（供复制/保存） */
export function exportLogs(): string {
  load();
  return JSON.stringify(buffer.slice().reverse(), null, 2);
}

// ── 序列化 & 脱敏 ──

/** 脱敏字符串里的敏感字段（预序列化过的 JSON 字符串也能覆盖到） */
function redactString(s: string): string {
  return s
    // 形如 "apiKey":"sk-xxx" / Authorization: Bearer xxx
    .replace(
      /(["']?(?:apiKey|api_key|authorization|token|secret|password)["']?\s*[:=]\s*["']?)([^"'",\s}]{4,})/gi,
      (_m, prefix: string, val: string) => prefix + val.slice(0, 4) + "****",
    )
    // Bearer xxx
    .replace(/Bearer\s+[A-Za-z0-9._-]{4,}/gi, "Bearer ****");
}

/**
 * 把 log(...args) 的多个参数拼成一行可读文本。
 * 对象走 JSON.stringify（带脱敏），字符串先做一次脱敏。
 */
export function formatArgs(args: unknown[]): string {
  return args
    .map((a) => {
      if (typeof a === "string") return redactString(a);
      if (a instanceof Error) return redactString(`${a.name}: ${a.message}`);
      try {
        const json = JSON.stringify(a);
        return json === undefined ? String(a) : redactString(json);
      } catch {
        return Object.prototype.toString.call(a);
      }
    })
    .join(" ");
}
