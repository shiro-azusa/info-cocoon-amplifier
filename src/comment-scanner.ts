// ============================================================
// comment-scanner.ts - 评论扫描器核心（批处理 + 观察器 + 启动）
// ============================================================
import type { BiliReply } from "./types";
import { getConfig, currentContext } from "./config";
import { extractVideoInfo } from "./video-info";
import { getCommentRoot, findCommentElements } from "./dom-utils";
import type { PendingComment } from "./comment-extractor";
import { extractComment } from "./comment-extractor";
import { injectManualBlacklistButton } from "./ui";
import { log } from "./debug";
import { foldEl, hideEl } from "./ui";
import { ruozhiStats, saveStats, notifyStatsUpdate, resetStats } from "./stats";
import { filterReplies } from "./filter";
import { fullPageDiagnostic, inspectShadowRoot } from "./diagnostics";
import { isBlacklistedSync, getCacheSync, commentHash } from "./db";
import { addToBlacklist, syncBlockToBilibili } from "./db";
import {
  enqueueDynamicCheck,
  setDynamicHitHandler,
  checkUserDynamicsNow,
  probeDynamicRouting,
  probeRelation,
  probeCommentPermission,
} from "./dynamic-check";

const TAG = "[ruozhi-filter]";

// ── 内部状态 ──

let pendingBatch: PendingComment[] = [];
let batchTimer: ReturnType<typeof setTimeout> | null = null;
const scannedRpids = new Set<number>();
let isFlushing = false;

// ── 动态关键词检测状态 ──

/** 已判定命中作者检测的作者：mid → 命中说明（内存集合，扫描时同步判定） */
const dynamicHitMids = new Map<number, { label: string }>();

/** 当前页面上见过的评论作者信息，供命中回调写黑名单时使用 */
const commentMetaByMid = new Map<number, { uname: string; message: string }>();

// ── 本地预过滤：跳过明显无需 AI 判断的低价值评论 ──

/** 检测是否为纯@呼朋引伴评论（如 "@张三 @李四"，无实质内容） */
function isAtOnlyComment(message: string): boolean {
  // 匹配B站 @用户名: 允许中日韩文字、假名、韩文、字母数字、下划线、连字符
  const stripped = message
    .replace(
      /@[\u4e00-\u9fff\u3040-\u309f\u30a0-\u30ff\uac00-\ud7af\w\-]+/g,
      "",
    )
    .trim();
  return stripped.length === 0;
}

/** 预过滤：根据配置决定是否跳过（不需要AI判定） */
function skipAI(info: PendingComment): boolean {
  const config = getConfig();
  // 四项预过滤全部关闭时，不做任何跳过
  if (
    !config.prefilterShort &&
    !config.prefilterSymbols &&
    !config.prefilterEnglish &&
    !config.prefilterAtOnly
  ) {
    return false;
  }
  const msg = info.message.trim();
  // 过短（<3个非空白字符），如 "哈" "嗯" "dd"
  if (config.prefilterShort && [...msg].filter((c) => c !== " ").length < 3)
    return true;
  // 纯符号/表情/数字/标点（如 "666"、"2333"、"？？？"、"😂"）
  if (
    config.prefilterSymbols &&
    /^[\s\d\p{P}\p{S}\p{Emoji}，,。.！!？?…~～、]+$/u.test(msg) &&
    msg.length < 15
  )
    return true;
  // 纯英文简单评论（如 "good"、"nice"、"nb"）
  if (config.prefilterEnglish && /^[a-zA-Z\s!~]+$/.test(msg) && msg.length < 8)
    return true;
  // 纯@呼朋引伴（如 "@张三 @李四"），跳过AI并直接折叠
  if (config.prefilterAtOnly && isAtOnlyComment(msg)) return true;
  return false;
}

// ── 扫描 ──

function scanPage(): void {
  const root = getCommentRoot();
  if (!root) {
    log(TAG, "scanPage: 未找到评论区根节点");
    return;
  }

  const items = findCommentElements(root);
  log(
    TAG,
    `scanPage: 找到 ${items.length} 个评论元素, root=${root === document ? "document" : (root as Element).tagName || "shadowRoot"}`,
  );
  if (items.length === 0) return;

  let found = 0;
  items.forEach((el) => {
    // 跳过已被折叠隐藏的评论（防止重复折叠叠加）
    if ((el as HTMLElement).style.display === "none") return;

    const info = extractComment(el);
    if (!info) return;

    // 注入手动拉黑按钮（在 rpid 检查前，切换排序时 DOM 重建也能注入）
    // WeakSet<Element> 仍能防重复注入，不依赖 rpid
    injectManualBlacklistButton(el, info);

    const config = getConfig();

    // ★ 快速路径必须在 scannedRpids 守卫之前：
    // 切换排序/翻页时 DOM 重建，同一条评论的 rpid 不变，
    // 若先检查 scannedRpids 则会跳过黑名单/缓存判定，导致已拉黑的评论不会立刻折叠。

    // ★ 快速路径：同步查内存黑名单，命中即刻折叠，不等 batch
    if (config.enableBlacklist) {
      const blRecord = isBlacklistedSync(info.mid, info.uname);
      if (blRecord) {
        scannedRpids.add(info.rpid);
        found++;
        if (config.foldMode === "none")
          hideEl(info.el, {
            mid: info.mid,
            severity: blRecord.severity,
            uname: info.uname,
          });
        else
          foldEl(
            info.el,
            info,
            {
              reason: `[黑名单] ${blRecord.reason}`,
              severity: blRecord.severity,
            },
            config.foldMode,
          );
        ruozhiStats.totalFiltered++;
        ruozhiStats.totalScanned++;
        ruozhiStats.severityCounts[blRecord.severity] =
          (ruozhiStats.severityCounts[blRecord.severity] ?? 0) + 1;
        return;
      }
    }

    // ★ 动态关键词检测（测试版）
    //   - 命中集合在内存里，判定是同步的，不会拖慢扫描
    //   - 没查过的作者丢进队列，由 dynamic-check 串行限速请求
    if (config.enableDynamicKeyword && info.mid > 0) {
      commentMetaByMid.set(info.mid, {
        uname: info.uname,
        message: info.message,
      });

      const dynHit = dynamicHitMids.get(info.mid);
      if (dynHit) {
        scannedRpids.add(info.rpid);
        found++;
        const reason = `[动态检测] ${dynHit.label}`;
        if (config.foldMode === "none")
          hideEl(info.el, {
            mid: info.mid,
            severity: "high",
            uname: info.uname,
          });
        else
          foldEl(info.el, info, { reason, severity: "high" }, config.foldMode);
        ruozhiStats.totalFiltered++;
        ruozhiStats.totalScanned++;
        ruozhiStats.severityCounts["high"] =
          (ruozhiStats.severityCounts["high"] ?? 0) + 1;
        return;
      }

      enqueueDynamicCheck(info.mid);
    }

    // ★ 快速路径：同步查内存缓存，命中即刻折叠，不等 batch
    if (config.enableAI) {
      const hash = commentHash(info.message, info.mid);
      const cached = getCacheSync(hash);
      if (cached && cached.violation) {
        scannedRpids.add(info.rpid);
        found++;
        if (config.foldMode === "none")
          hideEl(info.el, {
            mid: info.mid,
            severity: cached.severity,
            uname: info.uname,
          });
        else
          foldEl(
            info.el,
            info,
            { reason: `[缓存] ${cached.reason}`, severity: cached.severity },
            config.foldMode,
          );
        ruozhiStats.totalFiltered++;
        ruozhiStats.totalScanned++;
        ruozhiStats.severityCounts[cached.severity] =
          (ruozhiStats.severityCounts[cached.severity] ?? 0) + 1;
        return;
      }
    }

    // ★ 快速路径：纯@呼朋引伴评论，直接折叠，节省AI token
    if (config.prefilterAtOnly && isAtOnlyComment(info.message)) {
      scannedRpids.add(info.rpid);
      found++;
      if (config.foldMode === "none")
        hideEl(info.el, { mid: info.mid, severity: "low", uname: info.uname });
      else
        foldEl(
          info.el,
          info,
          { reason: "[呼朋引伴] 纯@提及，无实质内容", severity: "low" },
          config.foldMode,
        );
      ruozhiStats.totalFiltered++;
      ruozhiStats.totalScanned++;
      ruozhiStats.severityCounts["low"] =
        (ruozhiStats.severityCounts["low"] ?? 0) + 1;
      return;
    }

    // 已经扫描过且未命中黑名单/缓存 → 跳过，避免重复加入 pendingBatch
    if (scannedRpids.has(info.rpid)) return;

    scannedRpids.add(info.rpid);
    found++;
    if (!config.enableAI && !config.enableBlacklist) return;

    // 本地预过滤：跳过明显低价值评论，节省 AI token
    if (config.enableAI && skipAI(info)) return;

    pendingBatch.push(info);
  });

  if (found > 0) {
    // 凑够 15 条立刻发，减少 API 调用次数（System Prompt 重复发送是主要token开销）
    if (pendingBatch.length >= 15) flushBatch();
    else if (!batchTimer) batchTimer = setTimeout(flushBatch, 150);
  }
}

// ── 批量发送 ──

async function flushBatch(): Promise<void> {
  if (batchTimer) {
    clearTimeout(batchTimer);
    batchTimer = null;
  }
  if (pendingBatch.length === 0 || isFlushing) return;
  isFlushing = true;

  const batch = pendingBatch.splice(0);

  log(TAG, `AI judging: ${batch.length} 条评论`);

  const config = getConfig();
  if (!currentContext.videoTitle) extractVideoInfo();

  const replies: BiliReply[] = batch.map((p) => ({
    rpid: p.rpid,
    oid: currentContext.oid,
    mid: p.mid,
    root: 0,
    parent: 0,
    count: 0,
    rcount: 0,
    like: 0,
    ctime: 0,
    content: { message: p.message },
    member: { mid: String(p.mid), uname: p.uname, avatar: "" },
  }));

  try {
    const result = await filterReplies(
      config,
      replies,
      currentContext,
      ruozhiStats,
    );

    ruozhiStats.totalScanned += batch.length;

    if (result.violations.size > 0) {
      log(TAG, ` ${result.violations.size}/${batch.length} 条违规`);
      let cleaned = 0;
      for (const [rpid, v] of result.violations) {
        const p = batch.find((x) => x.rpid === rpid);
        if (!p) continue;
        if (
          config.foldMode === "none"
            ? hideEl(p.el, { mid: p.mid, severity: v.severity, uname: p.uname })
            : foldEl(p.el, p, v, config.foldMode)
        )
          cleaned++;
      }

      // 更新UI
      try {
        notifyStatsUpdate();
      } catch {
        /* */
      }
    } else {
      try {
        notifyStatsUpdate();
      } catch {
        /* */
      }
    }

    // 持久化统计
    saveStats(ruozhiStats);
  } catch (err) {
    console.error(TAG, "AI failure:", err);
  } finally {
    isFlushing = false;
  }
}

// ── 观察器 ──

/** MutationObserver: 监听新评论加载 */
function watchNewComments(): void {
  const root = getCommentRoot();
  if (!root) {
    setTimeout(() => watchNewComments(), 3000);
    return;
  }

  const observer = new MutationObserver(() => {
    if (!batchTimer) {
      batchTimer = setTimeout(() => {
        scanPage();
        batchTimer = null;
      }, 100);
    }
  });

  observer.observe(root as unknown as Node, {
    childList: true,
    subtree: true,
  });
  log(TAG, " MutationObserver 已绑定到评论根节点");

  // 绑定后立即扫描一次（评论可能已存在但 observer 尚未触发）
  scanPage();
}

/** 滚动加载检测 */
function watchScrollLoading(): void {
  let scrollTimer: ReturnType<typeof setTimeout> | null = null;
  window.addEventListener(
    "scroll",
    () => {
      if (scrollTimer) clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        scanPage();
        if (pendingBatch.length >= 15) flushBatch();
      }, 250);
    },
    { passive: true },
  );
}

// ── 启动 ──

/** 启动 DOM 扫描器（入口函数） */
export function startDOMScanner(): void {
  // 初始扫描：500ms/1.5s（原来 4s/8s 太慢，用户早已看到评论）
  setTimeout(() => scanPage(), 500);
  setTimeout(() => scanPage(), 1500);

  // 周期性扫描 (每3秒)
  setInterval(() => {
    scanPage();
    if (pendingBatch.length >= 15) flushBatch();
  }, 3000);

  // 监听DOM变化（提前到 500ms，原来 2s）
  setTimeout(() => watchNewComments(), 500);

  // 监听滚动加载
  watchScrollLoading();

  // 暴露调试接口
  const uw =
    typeof unsafeWindow !== "undefined" ? unsafeWindow : (window as any);
  uw.__ruozhi_diag = () => {
    fullPageDiagnostic();
    scanPage();
  };
  uw.__ruozhi_scan = () => scanPage();
  uw.__ruozhi_flush = () => flushBatch();
  uw.__ruozhi_inspect = () => inspectShadowRoot();
  uw.__ruozhi_reset_stats = () => resetStats();
  // 逐条打印「抽取器当前解出的字段」：验证用户名/正文解析是否正确（尤其是
  // 含间隔号的用户名、带图标+文字的链接文字、是否被静默丢弃）
  uw.__ruozhi_extract = () => {
    const root = getCommentRoot();
    if (!root) {
      console.warn(TAG, "未找到评论区根节点");
      return [];
    }
    const rows = Array.from(findCommentElements(root)).map((el, i) => {
      const info = extractComment(el);
      if (!info) {
        return { i, uname: "(抽取失败)", mid: 0, resolved: false, msgLen: 0, msg: "" };
      }
      return {
        i,
        uname: info.uname,
        mid: info.mid,
        resolved: info.nameResolved,
        msgLen: info.message.length,
        msg: info.message.slice(0, 80),
      };
    });
    console.table(rows);
    return rows;
  };
  // 动态检测：手动查一个 UID（绕过缓存），用于验证接口是否可用
  uw.__ruozhi_dynamic = async (mid: number) => {
    const res = await checkUserDynamicsNow(mid);
    console.table({
      status: res.status,
      error: res.error ?? "",
      count: res.count,
      kind: res.hit?.kind ?? "",
      label: res.hit?.label ?? "",
      excerpt: res.hit?.excerpt ?? "",
    });
    if (res.sample.length) console.log("动态文案样本:", res.sample);
    return res;
  };
  // 动态评论区路由探测：打印 type/oid 与第一条动态的评论抓取结果
  uw.__ruozhi_dynamic_probe = (mid: number) => probeDynamicRouting(mid);
  // 关系探测：确认「是否被对方拉黑」的字段
  uw.__ruozhi_relation_probe = (mid: number) => probeRelation(mid);
  // 评论权限探测：确认「仅关注7天可评论 / 关闭评论」的字段
  uw.__ruozhi_comment_perm_probe = (mid: number) => probeCommentPermission(mid);

  // 命中回调：登记到内存集合，然后立刻重扫（折叠当前页上该作者的评论）
  setDynamicHitHandler(async (hit) => {
    dynamicHitMids.set(hit.mid, { label: hit.label });

    const config = getConfig();
    // 不同来源各自的动作
    const action =
      hit.kind === "keyword"
        ? (config.dynamicHitAction ?? "fold")
        : hit.kind === "blocked_by_user"
          ? (config.blockedByUserAction ?? "fold")
          : (config.commentRestrictionAction ?? "fold");

    if (action !== "fold") {
      const meta = commentMetaByMid.get(hit.mid);
      if (meta && !isBlacklistedSync(hit.mid, meta.uname)) {
        await addToBlacklist({
          mid: hit.mid,
          uname: meta.uname,
          rpid: 0,
          message: hit.excerpt,
          reason: `[动态检测] ${hit.label}`,
          videoTitle: currentContext.videoTitle,
          videoUrl: window.location.href,
          timestamp: Date.now(),
          severity: "block",
          source: "dynamic",
        });
        if (action === "blacklist_sync") {
          syncBlockToBilibili(hit.mid).catch(() => {
            /* 失败已在内部记录 */
          });
        }
      }
    }

    log(
      TAG,
      `作者检测命中: UID ${hit.mid} ${hit.label} 行动=${action}`,
    );
    scanPage();
  });
}
