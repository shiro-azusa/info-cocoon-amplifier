// ============================================================
// logger.ts - 操作日志（仅开发者模式）
//
// 设计边界：
//   - 开关由 devMode 驱动：关闭时不记录、不读写存储、不占内存
//   - 用 sessionStorage 而不是 GM 存储：只活到浏览器会话结束，
//     关掉标签页/浏览器即清空，不跨会话留下痕迹
//   - 环形缓冲，上限 300 条（超出丢弃最旧的）
//   - 写入去抖 1 秒，避免每次操作都序列化一遍
//   - ★ 落盘前脱敏：apiKey / token / Authorization / secret 只留前 4 位
// ============================================================

export type LogLevel = "info" | "warn" | "error" | "debug";

export interface LogEntry {
  ts: number;
  level: LogLevel;
  tag: string;
  msg: string;
}

const STORAGE_KEY = "ruozhi-log";
const LIMIT = 300;
const FLUSH_MS = 1000;

let enabled = false;
let buffer: LogEntry[] = [];
let loaded = false;
let dirty = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function storage(): Storage | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

/**
 * 开启/关闭日志。
 * ★ 关闭时立刻清空：日志只属于「开发者模式开启期间」这一次会话。
 */
export function setLogEnabled(v: boolean): void {
  if (v === enabled) return;
  enabled = v;
  if (!v) {
    buffer = [];
    dirty = false;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    try {
      storage()?.removeItem(STORAGE_KEY);
    } catch {
      /* */
    }
  }
}

export function isLogEnabled(): boolean {
  return enabled;
}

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
    const raw = storage()?.getItem(STORAGE_KEY);
    if (!raw) return;
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return;
    buffer = (arr as unknown[]).filter(isValid).slice(-LIMIT);
  } catch {
    buffer = [];
  }
}

function flush(): void {
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify(buffer.slice(-LIMIT)));
  } catch {
    // 存储不可用（隐私模式等）时日志只活在内存里
  }
}

function scheduleFlush(): void {
  dirty = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    if (!dirty) return;
    dirty = false;
    flush();
  }, FLUSH_MS);
}

/** 追加一条日志（未开启开发者模式时直接丢弃） */
export function record(level: LogLevel, tag: string, message: string): void {
  if (!enabled) return;
  load();
  buffer.push({ ts: Date.now(), level, tag, msg: message.slice(0, 500) });
  if (buffer.length > LIMIT) buffer.splice(0, buffer.length - LIMIT);
  scheduleFlush();
}

/** 取日志，最新的在最前 */
export function getLogs(): LogEntry[] {
  if (!enabled) return [];
  load();
  return buffer.slice().reverse();
}

/** 清空日志 */
export function clearLogs(): void {
  buffer = [];
  dirty = false;
  try {
    storage()?.removeItem(STORAGE_KEY);
  } catch {
    /* */
  }
}

/** 导出为 JSON 文本（供复制/保存） */
export function exportLogs(): string {
  return JSON.stringify(getLogs(), null, 2);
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
