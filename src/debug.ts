// ============================================================
// debug.ts - 开发者模式日志门控 + 操作日志记录
// ============================================================
import { record, formatArgs, setLogEnabled } from "./logger";

let _devMode = false;

export function setDevMode(v: boolean): void {
  _devMode = v;
  // 操作日志跟随开发者模式：关掉时清空并停止记录
  setLogEnabled(v);
}

export function isDev(): boolean {
  return _devMode;
}

// 开发者模式关闭时不进入操作日志的噪声/敏感消息（控制台同样不输出）
const LOG_DROP: RegExp[] = [
  /scanPage: 找到/, // 每 3 秒一次的心跳
  /请求体:/, // 含 apiKey
  /System Prompt/, // 太长
  /DeepSeek 用量/, // 噪音
  /DeepSeek 返回内容:/, // 全文太长
  /画像更新 原始响应/, // 全文太长
];

function shouldRecord(msg: string): boolean {
  if (msg.length > 400) return false;
  return !LOG_DROP.some((re) => re.test(msg));
}

/** 开发模式下才在控制台输出的日志（同时记入操作日志） */
export function log(tag: string, ...args: unknown[]): void {
  if (_devMode) console.log(tag, ...args);
  const msg = formatArgs(args);
  if (shouldRecord(msg)) record("debug", tag, msg);
}

/** 警告：控制台与操作日志都按 devMode 门控 */
export function warn(tag: string, ...args: unknown[]): void {
  if (_devMode) console.warn(tag, ...args);
  const msg = formatArgs(args);
  if (shouldRecord(msg)) record("warn", tag, msg);
}

/** 错误：控制台总是输出，操作日志仍按 devMode 门控 */
export function error(tag: string, ...args: unknown[]): void {
  console.error(tag, ...args);
  const msg = formatArgs(args);
  if (shouldRecord(msg)) record("error", tag, msg);
}
