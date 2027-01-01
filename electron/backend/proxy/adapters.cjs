/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-10-21
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 反代网关 · 渠道适配器（IR 内核 + 协议事实基线）
// 进线 OpenAI body → 归一 → 渠道改写 → 上游 fetch → SSE 事件流转换 → 统一 OpenAI 输出
// 三渠道（trae / workbuddy / workbuddy_ai）差异收敛为「配置（rules/headers.json）+ 改写函数」，
// WorkBuddy CN 与国际版共享适配器核心，配置层隔离、代码零复制
"use strict";
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const rules = require("./rules.cjs");
const store = require("./store.cjs");
const util = require("./util.cjs");
const raccoonAuth = require("./raccoonAuth.cjs");
const desensitize = require("./desensitize.cjs");
const config = require("../config.cjs");
const platform = require("./platform/index.cjs");
// 出网统一入口：网关向上游的每一次请求都从这里出去，出口策略（直连 / 固定 / 轮询）
// 由「网络代理」页决定。没有可用出口时它原样转给全局 fetch，与改造前逐字节一致。
const netproxy = require("./netproxy.cjs");

function proxyConfig() {
  try {
    return (config.loadConfig && config.loadConfig().proxy) || {};
  } catch {
    return {};
  }
}

/** 渠道启闭（「上游启闭」弹窗）：配置里显式 false = 关闭，其余（缺省/非布尔）= 启用。
 *  cfg 已在调用方就绪时直接传入，避免循环内重复读盘 */
function channelOn(channel, cfg) {
  const c = cfg || proxyConfig();
  const v = (c.channelEnabled || {})[channel];
  return v !== false;
}

const FIRST_BYTE_MS = 30000; // 首 token 30s 超时判失败。实测成功请求 TTFT P99≈8.7s、最大 20.2s，
// 10s 会误杀慢模型/thinking 首包（上游无首字节总超时，读空闲容忍 300s，这里取全覆盖+余量的折中）
const FIRST_BYTE_MAX_MS = 180000; // 首字节预算封顶（超长 prompt 的 prefill 可能上百秒）
const FIRST_BYTE_PER_10K_MS = 1000; // 每 1 万输入 token 追加的预算
const STREAM_IDLE_MS = 300000; // 流中读超时 300s

/** 从配置读取超时值（0/缺省/非法 → 内置默认；保证可运行时调整且不被脏配置打穿）。
 *  弱网宽容模式（proxy.weakNetworkMode）：网络环境差时把四段超时统一放大，
 *  让一次网络抖动不至于把正常生成掐断（倍数固定 4×，不额外增加配置项）。 */
const WEAK_NET_TIMEOUT_SCALE = 4;
const WEAK_NET_TIMEOUT_KEYS = new Set(["firstByteBaseMs", "firstByteMaxMs", "streamIdleMs", "httpJsonTimeoutMs"]);

function timeoutMs(key, fallback) {
  const c = proxyConfig() || {};
  const n = Number(c[key]);
  const base = Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
  return c.weakNetworkMode === true && WEAK_NET_TIMEOUT_KEYS.has(key)
    ? Math.round(base * WEAK_NET_TIMEOUT_SCALE)
    : base;
}

/** 估算输入规模（按序列化字符数折算 token，中英混排约 3 字符/token；宁高勿低，避免误杀超大 prompt） */
function estimateInputTokens(payload) {
  return Math.ceil(String(payload == null ? "" : payload).length / 3);
}

/**
 * 按 prompt 规模算首字节预算：基准 30s + 每 1 万输入 token 追加 1s，封顶 180s。
 * 固定 30s 打不过超大 prompt：实测 54 万 token 的蒸馏请求，同一批 prompt 在 WorkBuddy CN 渠道
 * 首字节就要 35–38s，于是每次都被判"首字节超时"，连续 3 次即把账号熔断 30 分钟。
 * 小请求仍是 30s 起步，不放松对真正卡死上游的判定。
 */
function firstByteBudgetMs(payload) {
  const base = timeoutMs("firstByteBaseMs", FIRST_BYTE_MS);
  const cap = timeoutMs("firstByteMaxMs", FIRST_BYTE_MAX_MS);
  const extra = Math.floor(estimateInputTokens(payload) / 10000) * FIRST_BYTE_PER_10K_MS;
  return Math.min(base + extra, cap);
}

// ===== HTTP 基础 =====

/** 流式请求：首字节超时内必须拿到响应头并开始产出，否则 abort 判失败（可故障转移）
 *  opts.firstByteMs 由调用方按 prompt 规模给定（缺省 FIRST_BYTE_MS） */
async function fetchStream(url, opts) {
  const { firstByteMs, ...rest } = opts || {};
  const budgetMs = Math.max(1000, Number(firstByteMs) || timeoutMs("firstByteBaseMs", FIRST_BYTE_MS));
  const ctrl = new AbortController();
  // 到点置位：调用方据此区分「网关首字节预算掐断」与「上游自己断流」——两者都表现为
  // body 读失败，只有这个标志能把截断如实归因并给出可执行文案（issue #107 的根因即在
  // 调用方既没解除计时器、又无法分辨这次失败是超时还是断流）
  let budgetFired = false;
  const timer = setTimeout(() => { budgetFired = true; ctrl.abort(); }, budgetMs);
  let resp;
  try {
    // redirect 默认 follow，但**必须允许调用方覆盖**：Qoder 的请求头带签名且签名覆盖
    // path+query，301 重定向后签名必然失效（实测 gateway http→301 https 真实存在），
    // 故它传 redirect:"error" 要明确报错而非跟随。原先写死 "follow" 会吃掉该参数。
    // 统一出口兜底：header 值必须是 ByteString，中文机器名/设备名会让 fetch 在发请求前抛错。
    // 只在值含非 Latin-1 时改写，ASCII 请求逐字节不变（issue #148）。
    resp = await netproxy.fetchThrough(url, { redirect: "follow", ...rest, headers: util.byteSafeHeaders(rest.headers), signal: ctrl.signal });
  } catch (e) {
    clearTimeout(timer);
    const timedOut = !!(e && e.name === "AbortError");
    // 走了出口就把它带进文案：代理不通与上游不通在日志里必须能一眼分开（netproxy 挂上来的标记）
    const via = e && e.netproxy ? `（出口：${e.netproxy.name}）` : "";
    throw Object.assign(
      new Error(timedOut ? `上游首字节超时（${Math.round(budgetMs / 1000)}s）` : `网络错误：${e.message}${via}`),
      {
        network: true,
        // 首字节超时是"这次请求太大 / 上游这一刻慢"，不是账号故障：分类器据此**不计入熔断**、
        // 也不落账号冷却，否则一次慢请求就能把整条渠道冻结半小时（实测事故根因）
        firstByteTimeout: timedOut,
        // 原始错误：>2MiB 边缘重置判定要看底层的 ECONNRESET/EPIPE/EOF 等错误码
        cause: e,
        netCode: String((e && e.cause && e.cause.code) || (e && e.code) || ""),
        netproxy: e && e.netproxy,
      }
    );
  }
  if (!resp.ok) {
    clearTimeout(timer);
    const text = await resp.text().catch(() => "");
    const err = Object.assign(new Error(`上游 HTTP ${resp.status}：${text.slice(0, 200)}`), {
      status: resp.status,
      body: text,
      // 上游明示的限流等待（Retry-After 三头族，P1-2），分类器据此对齐墙钟
      retryAfterMs: util.parseRetryAfterHeaders(resp.headers),
    });
    throw err;
  }
  return { resp, cancelTimer: () => clearTimeout(timer), budgetFired: () => budgetFired };
}

/** 普通 JSON 请求（额度查询 / token 刷新），默认 60s 总超时（上游 120s 口径的折中：含冷启动排队）；
 *  超时值可经 proxy.httpJsonTimeoutMs 配置（0/缺省回退 60s 内置默认） */
async function httpJson(url, opts) {
  const ctrl = new AbortController();
  const budget = Number(opts && opts.timeoutMs) > 0 ? Math.min(Number(opts.timeoutMs), timeoutMs("httpJsonTimeoutMs", 60000)) : timeoutMs("httpJsonTimeoutMs", 60000);
  const timer = setTimeout(() => ctrl.abort(), budget);
  try {
    // 同 fetchStream：header 值统一转 ByteString（仅非 Latin-1 项变化）
    const resp = await netproxy.fetchThrough(url, { ...opts, headers: util.byteSafeHeaders(opts && opts.headers), signal: ctrl.signal });
    const text = await resp.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* 非 JSON 响应留原文 */ }
    return { status: resp.status, ok: resp.ok, data, text };
  } finally {
    clearTimeout(timer);
  }
}

/** 逐块读 SSE：web stream 异步迭代 + 空闲判死（默认 300s，可经 proxy.streamIdleMs 配置）；
 *  客户端断连后继续消费至 EOF（保 usage 完整） */
async function pumpSse(resp, onEvent) {
  const scanner = new util.SseScanner(onEvent);
  const decoder = new TextDecoder();
  const reader = resp.body.getReader();
  const idleMs = timeoutMs("streamIdleMs", STREAM_IDLE_MS);
  // 单个 idle 定时器循环重置：原来每读一个 chunk 就新挂一个定时器且旧的不清，
  // 长流（几千 chunk）会同时挂几千个待触发定时器，高并发时随流量线性膨胀
  let idleTimer = null;
  const armIdle = () =>
    new Promise((_, rej) => {
      idleTimer = setTimeout(() => rej(Object.assign(new Error(`流中读超时（${Math.round(idleMs / 1000)}s）`), { idleTimeout: true })), idleMs);
    });
  try {
    for (;;) {
      const read = await Promise.race([reader.read(), armIdle()]);
      clearTimeout(idleTimer);
      idleTimer = null;
      if (read.done) break;
      scanner.feed(decoder.decode(read.value, { stream: true }));
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    try { reader.cancel().catch(() => {}); } catch { /* 正常完成或已取消无需处理 */ }
  }
  scanner.feed(decoder.decode());
  scanner.flush();
}

/** 账号级稳定指纹：device_id（自然分布 15 位数字，首位非零，消除连续补零假特征）/ machine_id（64 hex），同账号多次请求保持一致 */
function deviceIds(account) {
  const seed = String((account && (account.id || account.uid)) || "anon");
  const h = crypto.createHash("sha256").update(`agenthub:device:${seed}`).digest();
  let digits = String((h[0] % 9) + 1); // 首位保证 1~9
  let zeroCount = 0;
  for (let i = 1; i < 15; i++) {
    let d = h[i] % 10;
    if (d === 0) {
      zeroCount++;
      if (zeroCount >= 3) {
        d = (h[i] % 9) + 1; // 连续 0 达到 2 个以上时强制扰动为 1~9，根除连续 0 聚集
        zeroCount = 0;
      }
    } else {
      zeroCount = 0;
    }
    digits += String(d);
  }
  const machineId = crypto.createHash("sha256").update(`agenthub:machine:${seed}`).digest("hex");
  return { deviceId: digits, machineId };
}

/** 权威目录（rules/catalog.json）：渠道 → Map(模型id小写 → 条目{id,name,rate,capabilities,contextLength,...}) */
function catalogMap(channel) {
  const cat = rules.get("catalog.json") || {};
  const sec = cat[channel] || {};
  const map = new Map();
  for (const m of Array.isArray(sec.models) ? sec.models : []) {
    if (m && m.id) map.set(String(m.id).toLowerCase(), m);
  }
  return map;
}

/**
 * 通用模态嗅探：在"结构未知"的上游模型条目里找是否支持图片输入。
 * 用于字段名未逆向清楚/上游改版的渠道（如 Trae）：按 key 名（vision/image/multimodal/modalit）
 * 递归找布尔或数组信号。**找不到时返回 undefined**（=未声明，绝不写成 false——false 会主动禁止客户端附图）。
 */
const IMG_KEY_RE = /^(supports?|has|is|accepts?)(vision|image|multimodal)|(^|_)(vision|image|multimodal|modalit)|modalit/i;
/** 排噪声：与"生成/尺寸/字节数"相关的键不代表"能读图输入"（如 image_gen / imagePixelBudget / text-to-image） */
const IMG_KEY_DENY = /image_?(gen|generation|size|pixel|max|budget|bytes|count|edit)|text_?to_?image|imagePixel|imageMax/i;
const isImgKey = (k) => IMG_KEY_RE.test(k) && !IMG_KEY_DENY.test(k);
function sniffImages(item) {
  let found; // true 最强；false 仅在没有任何 true 信号时采用；undefined = 无信号
  const visit = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 4) return;
    if (Array.isArray(node)) { for (const v of node) visit(v, depth + 1); return; }
    for (const [k, v] of Object.entries(node)) {
      if (!isImgKey(k)) { if (v && typeof v === "object") visit(v, depth + 1); continue; }
      if (typeof v === "boolean") { if (v) found = true; else if (found === undefined) found = false; }
      else if (Array.isArray(v)) { if (v.some((x) => /image|vision/i.test(String(x)))) found = true; }
      else if (typeof v === "string") { if (/^(image|vision|multimodal)$/i.test(v)) found = true; }
      else if (v && typeof v === "object") visit(v, depth + 1);
    }
  };
  visit(item, 0);
  return found;
}

/** 由嗅探结果构造能力对象（未声明时不写 images 键） */
function capsWithImages(img, base) {
  const caps = { ...(base || {}) };
  if (img !== undefined) caps.images = img;
  return caps;
}

/**
 * 把上游给的 token 上限归一成非负整数：非法/缺失一律返回 0（=未知）。
 * 模型上限类字段**绝不给编造的默认值**——下游客户端会拿它比对用量，
 * 假值会把正常回答误判成上下文溢出（详见 trae.fetchModels 的注释）。
 */
function tokenLimit(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Trae 目录条目的上下文/输出上限（字段结构实证自 2026-10-03 抓取的 get_detail_param 原始响应）：
 *
 *   {
 *     context_window_tokens: { dev: 200000, max: 268000 },   // 上下文窗口，**按环境分档的字典**
 *     model_detail_list: [
 *       { model_name: "xxx__dev", prompt_max_tokens: 168000, max_tokens: 32000 },
 *       { model_name: "xxx__max", prompt_max_tokens: 240000, max_tokens: 32000 },
 *     ],
 *   }
 *
 * 要点：① 窗口是字典而非标量（43 个模型里 10 个有 dev/max 两档，个别为空）；
 * ② 输出上限在 model_detail_list 里，且**每个档位一个条目**（取 [0] 会取错档）；
 * ③ prompt_max_tokens 恒等于「上下文窗口 − max_tokens」（给输出预留），故窗口直接取
 *    context_window_tokens，输出取 max_tokens，两者语义不重叠。
 * 多档位时取最大值，与合并视图「取各来源最大声明」的口径一致，避免少报。
 */
function traeLimits(it) {
  const o = it && typeof it === "object" ? it : {};
  let contextLength = 0;
  const cw = o.context_window_tokens;
  if (cw && typeof cw === "object" && !Array.isArray(cw)) {
    for (const v of Object.values(cw)) contextLength = Math.max(contextLength, tokenLimit(v));
  } else {
    contextLength = tokenLimit(cw);
  }
  let maxOutputTokens = 0;
  if (Array.isArray(o.model_detail_list)) {
    for (const det of o.model_detail_list) maxOutputTokens = Math.max(maxOutputTokens, tokenLimit(det && det.max_tokens));
  }
  return { contextLength, maxOutputTokens };
}

/**
 * 能力合并：images 采用 **OR** 语义（任一来源声明支持即支持），undefined 不覆盖已有值；
 * 其余能力沿用后者覆盖。用于修掉"某渠道的 false 把共享模型名的 true 顶掉"的问题
 * （glm-5.3-flash 曾因 zcode 的 false 在合并视图里被当成纯文本，实际它支持图片）。
 */
function mergeCapabilities(base, add) {
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(add || {})) {
    if (v === undefined) continue;
    if (k === "images") { if (v === true || out[k] === undefined) out[k] = v; continue; }
    out[k] = v;
  }
  return out;
}

/** 目录 id 并集去重（大小写不敏感）：catalog 优先，旧文件兜底不丢 */
function unionIds(catalogIds, legacyIds) {
  const out = [];
  for (const id of [...catalogIds, ...legacyIds]) {
    const s = String(id);
    if (s && !out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  return out;
}

function parseJson(s) {
  try { return JSON.parse(s); } catch { return null; }
}

/** 按 key 深度优先找数组（util.dig 只取标量，包列表这类结构要单独挖） */
function findList(node, key, depth) {
  if (!node || typeof node !== "object" || (depth || 0) > 5) return null;
  if (Array.isArray(node)) {
    for (const v of node) {
      const hit = findList(v, key, (depth || 0) + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (Array.isArray(node[key])) return node[key];
  for (const v of Object.values(node)) {
    const hit = findList(v, key, (depth || 0) + 1);
    if (hit) return hit;
  }
  return null;
}

/** 渠道上游候选域：accountOrigins 优先，其次 creditsUrl / exchangeUrl 的 origin */
function candidateOrigins(c, extra) {
  const out = [];
  for (const o of Array.isArray(c.accountOrigins) ? c.accountOrigins : []) {
    const s = String(o || "").replace(/\/+$/, "");
    if (s && !out.includes(s)) out.push(s);
  }
  for (const u of [c.creditsUrl, c.exchangeUrl, extra]) {
    try {
      const o = new URL(String(u)).origin;
      if (!out.includes(o)) out.push(o);
    } catch { /* 配置缺项跳过 */ }
  }
  return out;
}

// ===== Trae SOLO CN =====

/** 订阅包取余量：CN 档位优先级 100(CNExpress) > 6 > 5 > 4 > 1 > 9 > 8 > 0，命中即用 */
const TRAE_PACK_PRIORITY = [100, 6, 5, 4, 1, 9, 8, 0];

function pickEntitlementPack(packs) {
  const shaped = packs.map((p) => ({
    productType: Number(util.dig(p, /^product_type$/i)) || 0,
    credits: Number(util.dig(p, /remain|balance|left|available|total_credit|credits|quota/i)) || 0,
    expiresAt: util.toMs(util.dig(p, /end_time|expire|deadline|valid_until/i)),
  }));
  for (const want of TRAE_PACK_PRIORITY) {
    const hit = shaped.find((s) => s.productType === want);
    if (hit) return hit;
  }
  // 档位都不认识（上游加了新套餐）：退化成余量最大的那个包
  return shaped.reduce((a, b) => (b.credits > a.credits ? b : a), { productType: 0, credits: 0, expiresAt: 0 });
}

/** Trae 逐包 + 账号级折叠：user_entitlement_pack_list → 到期日历的包行（纯函数，自测直接喂合成样本）。
 *  返回 { packages, credits, expiresAt }；调用点只看 packages.length 决定要不要用这份结果。
 *  两条 -1 的分工与 pool.deriveAccountCredits 同口径：remaining=-1 才是「额度不限」，
 *  total=-1 只是「上游不给这一包的面值」，混了会把整号派生成无限并绕开 cost-first。 */
function traeCredits(packs) {
  const packages = [];
  for (const p of Array.isArray(packs) ? packs : []) {
    // 上游 trae 的三条过滤：隐藏包、已取消(status=3)、兑换码包(product_type=3)。
    // 只在 entitlement_base_info 这一层**直接读**（字段就在那），且只在结构存在时生效——
    // 老响应没这层嵌套时照常出包，不做全域 dig（那会误吃到别的 status）。
    const base = p && typeof p.entitlement_base_info === "object" && p.entitlement_base_info ? p.entitlement_base_info : null;
    if (base) {
      if (base.is_hide === true) continue;
      if (Number(base.status) === 3) continue;
      if (Number(base.product_type) === 3) continue;
    }
    const limit = Number(util.dig(p, /^credits_limit$/i));
    if (!Number.isFinite(limit) || limit === 0) continue; // 无该字段 / 面值为 0 = 这份包不属于该号
    const used = Number(util.dig(p, /^credits_amount$/i)) || 0;
    // limit < 0 是上游「不限量」哨兵。旧判据 `limit <= 0 continue` 把这种包**整条丢掉**
    // ⇒ 日历少一行、连带丢掉它的到期。翻成本仓形状：total/remaining 各落 -1（分工见函数头）。
    const unlimited = limit < 0;
    packages.push({
      code: String(util.dig(p, /^entitlement_pack_id$|^pack_id$|^id$/i) || `pack${packages.length}`).slice(0, 128),
      name: String(util.dig(p, /^display_desc$|^name$|^pack_name$/i) || "资源包").slice(0, 128),
      total: unlimited ? -1 : limit,
      used,
      remaining: unlimited ? -1 : Math.max(limit - used, 0),
      // 与 lobster / qoder 那两族同口径走 normalizeExpiryMs（纯日期串补当天末尾、远未来脏值当长期
      // 有效），不再用裸 toMs——不限量包最可能带的就是哨兵型到期，不归一会在日历排出一行「还剩几万年」。
      expiresAt: util.normalizeExpiryMs(util.dig(p, /end_time|expire|deadline|valid_until/i)),
    });
  }
  // 账号级折叠：任一包 remaining=-1 ⇒ 整号「不限」（与 pool.deriveAccountCredits 同判据），
  // 且此后不再累加——把 -1 当欠款加进和里会得到 59 这种「既不是数也不是哨兵」的值。
  // ⚠ 这里不按到期过滤（沿用本渠道既有口径）；落库那份由 credits.cjs 用
  // pool.deriveAccountCredits 覆盖成「Σ 未过期包剩余」。两处口径不同是有意的，
  // 但同一批包在没有过期包时必须给同一个数——闸里钉着这条。
  let credits = 0;
  let expiresAt = 0;
  for (const p of packages) {
    if (p.remaining === -1) credits = -1;
    else if (credits !== -1) credits += p.remaining;
    if (p.expiresAt > Date.now() && (!expiresAt || p.expiresAt < expiresAt)) expiresAt = p.expiresAt;
  }
  return { credits, expiresAt, packages };
}

/** zcode（JWT 侧）逐包：balances 一条 = 一个套餐额度（纯函数，自测直接喂合成样本）。
 *  plan 的名字在 plans 里，按 plan_id join 过来，否则日历每行只能显示一串 id。
 *  ⚠ remaining 一律夹成 >=0：上游欠额时给的是负数，而 store 的入库归一只把 **< -1** 夹成 0、
 *  原样保留 -1（-1 是「额度不限」哨兵）。不夹的话一个欠额到 -1 的包会把整个账号的余额
 *  派生成无限，并绕开 cost-first 路由——这个坑在 lobster 那侧已经踩过一次。 */
function zcodeCreditPackages(balances, plans) {
  const planName = {};
  for (const pl of Array.isArray(plans) ? plans : []) {
    const pid = String((pl && (pl.plan_id || pl.planId)) || "");
    if (pid) planName[pid] = String((pl && pl.name) || pid);
  }
  return (Array.isArray(balances) ? balances : []).map((b, idx) => {
    if (!b || typeof b !== "object") return null;
    const total = Number(b.total_units);
    const used = Number(b.used_units);
    const raw = b.remaining_units != null ? Number(b.remaining_units)
      : (b.available_units != null ? Number(b.available_units) : NaN);
    const pid = String(b.plan_id || b.planId || b.entitlement_id || "");
    const remaining = Number.isFinite(raw) ? raw
      // 缺 remaining 时退回 total-used：与本渠道账号级 credits 同口径，少一个字段不至于把整包读成 0
      : (Number.isFinite(total) && Number.isFinite(used) ? total - used : 0);
    return {
      code: (pid || `pack${idx}`).slice(0, 128),
      name: String(b.show_name || b.name || planName[pid] || pid || "套餐额度").slice(0, 128),
      total: Number.isFinite(total) ? total : 0,
      used: Number.isFinite(used) ? used : 0,
      remaining: Math.max(0, remaining),
      expiresAt: util.toMs(b.expires_at ?? b.expiresAt),
    };
  }).filter(Boolean);
}

const trae = {
  id: "trae",

  cfg() {
    return rules.get("headers.json").trae;
  },

  /** 模型显示名 → (config_name, model_name)；映射表外置热加载。
   *  宽松归一化匹配（上游 normalizeModelName）：下划线↔横线、大小写不敏感，
   *  客户端传 deepseek_v4_pro / DeepSeek-V4-Pro 之类变体也能命中映射；未命中原样透传（上游接受裸 config_name） */
  mapModel(model) {
    const map = rules.get("model_map.json") || {};
    let hit = map[model];
    if (!hit) {
      const norm = (s) => String(s).toLowerCase().replace(/_/g, "-");
      const want = norm(model);
      for (const k of Object.keys(map)) {
        if (norm(k) === want) { hit = map[k]; break; }
      }
    }
    if (Array.isArray(hit) && hit.length >= 2) return { configName: String(hit[0]), modelName: String(hit[1]) };
    return { configName: model, modelName: model };
  },

  models() {
    const catalog = [...catalogMap("trae").values()].map((m) => String(m.id));
    return unionIds(catalog, Object.keys(rules.get("model_map.json") || {}));
  },

  /** 拉取官方模型目录：get_detail_param（实测：config_info_list[].config_name + display_config.display_name），
   *  镜像域优先（与对话出口同域），失败回退官方域 */
  async fetchModels(account, secrets) {
    const c = this.cfg();
    const body = JSON.stringify({
      function: "solo_work_lite",
      config_names: null,
      need_prompt: false,
      current_config_info: null,
      poly_prompt: true,
    });
    let lastErr = "";
    for (const url of [c.modelsUrl, c.mirrorModelsUrl].filter(Boolean)) {
      const headers = { ...this.headers(account, secrets), referer: url };
      const r = await httpJson(url, { method: "POST", headers, body })
        .catch((e) => ({ ok: false, status: 0, message: String((e && e.message) || e) }));
      if (!r.ok || !r.data) {
        lastErr = r.status === 401 ? "账号登录态失效（401），请重新登录" : `HTTP ${r.status || 0} ${r.message || ""}`.trim();
        continue;
      }
      const list = findList(r.data, "config_info_list", 0) || [];
      const models = [];
      for (const it of list) {
        const id = it && (it.config_name || it.configName);
        if (typeof id !== "string" || !id) continue;
        // 目录里混着三类「不是模型」的条目（对 38 条实测目录校准）：
        //   ① is_invisible_to_user = true  → 内部 subagent / 实验通道
        //      （browser_use_subagent / file_search_agent / sagitta / aquila …）
        //   ② display_config.display_name 为空 → 租户自定义模型的**占位模板**
        //      （custom_model_* / summary …），能出现在表里但不可选
        //   ③ config_switch = false → 已下线开关
        // 三者的判据一律「缺省 = 可见」（字段缺失/非 false 都放行）：上游删字段时若把整张表
        // 滤空，用户看到的是「上游没模型了」，而真相是本机判空判错了——这是最坏的失效方式。
        // 只做布尔严格判定（=== true / === false），不做真值转换，避免 "false" 字符串误杀。
        if (it.is_invisible_to_user === true || it.isInvisibleToUser === true) continue;
        const disp = it.display_config || {};
        const dispName = disp.display_name ?? disp.displayName ?? disp.name ?? "";
        if (!String(dispName).trim()) continue;
        if (it.config_switch === false || it.configSwitch === false) continue;
        const name = dispName;
        if (!models.some((m) => m.id === id)) {
          // 上限取自官方目录条目，字段结构实证自 2026-10-03 抓取的原始响应（详见 traeLimits 注释）。
          // 取不到写 0（=未知，与 workbuddy 系列静态兜底一致）。**原先无条件写 131072 是凭空捏造**：
          // 下游客户端（如 DSH 的 pi-ai）会拿它比对用量 —— isContextOverflow 的
          // 「stop 且 usage.input + cacheRead > contextWindow」分支 —— 把 30 万 token 的正常回答
          // 误判成 CONTEXT_WINDOW_EXCEEDED，整个 turn 失败（且溢出恢复的摘要请求同样超限，二次失败）。
          models.push({
            id,
            name: String(name),
            rate: null,
            capabilities: capsWithImages(sniffImages(it)),
            ...traeLimits(it),
          });
        }
      }
      if (models.length) return { ok: true, models };
      lastErr = "官方目录解析为空（接口可能已变更）";
    }
    return { ok: false, message: lastErr || "目录拉取失败" };
  },

  /** 完整请求头指纹（逐字段对齐实测抓包，缺任何一项都可能被上游风控识别为非官方客户端） */
  headers(account, secrets) {
    const c = this.cfg();
    const { deviceId, machineId } = deviceIds(account);
    const tid = util.traceId(); // "00-<hex32>-<hex32>-01"
    const h = {
      "content-type": "application/json",
      "accept": "*/*",
      "accept-language": "zh-CN,zh;q=0.9",
      "user-agent": c.userAgent,
      "authorization": `Cloud-IDE-JWT ${secrets.token}`,
      "x-ide-token": secrets.token,
      "x-cloudide-token": secrets.token,
      "x-app-id": c.appId,
      "x-app-version": "default",
      "x-app-version-code": c.ideVersionCode,
      "x-ide-version": c.ideVersion,
      "x-ide-version-code": c.ideVersionCode,
      "x-ide-version-type": "stable",
      "x-device-type": "windows",
      "x-device-brand": c.deviceBrand || "CREFG-XX",
      "x-device-cpu": "Intel",
      "x-device-id": deviceId,
      "x-machine-id": machineId,
      "x-os-version": c.osVersion || "Windows 11 Home China",
      "request-traffic-type": "prod",
      "package-type": "stable_cn",
      "x-lgw-req-sdk-type": "3",
      "x-lscbd-aid": "787976",
      "x-lscbd-platform": "windows",
      "x-ss-dp": "787976",
      "app-version": c.ideVersion,
      "x-custom-trace-id": tid.slice(3, 19),
      "x-flow-traceparent": `04-${tid.slice(3, 35)}-${crypto.randomBytes(16).toString("hex")}-01`,
      "x-tt-trace-id": tid,
      "x-request-id": `req_${crypto.randomUUID().replace(/-/g, "")}`,
      // referer 在 chat() 里按实际请求 URL 覆盖（同源伪装）
    };
    // X-Uid 官方客户端恒带（SOLOHeaders 实证），缺了是风控识别点
    if (account && account.uid) h["x-uid"] = String(account.uid);
    return h;
  },

  /** function 字段按模型分发（实测：部分模型仅在
   *  solo_agent 下可用）；映射表外置 rules/function_map.json，未命中默认 solo_work_lite */
  functionForModel(model) {
    const map = rules.get("function_map.json") || {};
    const direct = map[String(model)];
    if (direct) return String(direct);
    const norm = (s) => String(s).toLowerCase().replace(/_/g, "-");
    const want = norm(model);
    for (const k of Object.keys(map)) {
      if (norm(k) === want) return String(map[k]);
    }
    return "solo_work_lite";
  },

  /** OpenAI body → llm_utils_chat 改写（对齐上游 prepare_llm_chat_body） */
  rewriteBody(model, body, account) {
    const c = this.cfg();
    const { configName } = this.mapModel(model);
    const { deviceId, machineId } = deviceIds(account);
    const out = { ...body };
    // 消息内容数组化：content string → [{type:text,text:...}]
    out.messages = (body.messages || []).map((m) => {
      const msg = { ...m };
      if (typeof msg.content === "string") msg.content = [{ type: "text", text: msg.content }];
      // assistant tool_calls：function → function_call，空 name 条目剔除
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
        msg.tool_calls = msg.tool_calls
          .filter((tc) => tc && tc.function && tc.function.name)
          .map((tc) => ({
            id: tc.id,
            type: "function",
            function_call: { name: tc.function.name, arguments: typeof tc.function.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function.arguments || {}) },
          }));
        if (!msg.tool_calls.length) delete msg.tool_calls;
      }
      return msg;
    });
    // tools[].function.parameters object → JSON string
    if (Array.isArray(out.tools)) {
      out.tools = out.tools.map((t) => {
        if (t && t.function && t.function.parameters && typeof t.function.parameters === "object") {
          return { ...t, function: { ...t.function, parameters: JSON.stringify(t.function.parameters) } };
        }
        return t;
      });
    }
    // tool_choice 归一化（对齐上游）："none"（字符串或对象）→ 删 tool_choice 并同时删除 tools/functions；
    // {type:function} → name 字符串；{type:auto/required} → 字符串
    const tc = out.tool_choice;
    const tcType = typeof tc === "string" ? tc : tc && typeof tc === "object" ? tc.type : "";
    if (tcType === "none") {
      delete out.tools;
      delete out.functions;
      delete out.tool_choice;
    } else if (tc && typeof tc === "object") {
      out.tool_choice = (tc.function && tc.function.name) || tcType || "auto";
    }
    // 必填注入字段
    out.config_name = configName;
    // model 与 config_name 同值（实测形态：上游认这两个键同值）。
    // model_map 第二列（__dev 内部名）保留备用：若上游报 "the model is unknown"，
    // 切换 TraeWorkAssistant 形态——把本行改为 out.model_name = modelName 并删掉 out.model
    out.model = configName;
    out.stream = true; // 强制流式，非流式本地聚合
    out.function = this.functionForModel(model);
    out.max_tokens = Number(body.max_tokens ?? body.max_completion_tokens) > 0 ? Number(body.max_tokens ?? body.max_completion_tokens) : 4096;
    out.conversation_id = util.uuid();
    out.user_id = account.uid || "";
    out.session_id = util.uuid();
    out.device_id = deviceId;
    out.machine_id = machineId;
    out.project_id = util.uuid();
    out.workspace_id = "e04cdd";
    out.prompt_max_tokens = Number(body.prompt_max_tokens ?? body.context_length) > 0 ? Number(body.prompt_max_tokens ?? body.context_length) : 168000;
    out.mode = "FunctionCall";
    out.ide_version = c.ideVersion;
    out.ide_version_code = c.ideVersionCode;
    out.app_id = c.appId;
    out.package_type = "stable_cn";
    return out;
  },

  /**
   * 对话主流程：emit 结构化事件（delta/usage/finish/error），返回上游级结果供换号决策
   * 官方域优先，网络层失败回退社区镜像域（镜像兜底）
   */
  async chat({ account, secrets, model, body, emit }) {
    const c = this.cfg();
    const payload = JSON.stringify(this.rewriteBody(model, body, account));
    const base = this.headers(account, secrets);
    let lastErr = null;
    for (const url of [c.chatUrl, c.mirrorChatUrl]) {
      if (!url) continue;
      try {
        // referer 与请求 URL 同源（实测：伪装成同源请求，恒为 <host>/api/agent/v3/llm_utils_chat）
        return await this.chatOnce(url, { ...base, referer: url }, payload, model, emit);
      } catch (e) {
        lastErr = e;
        // 网络错误直接换镜像；404（TLB 整域下线/路径失效）也换——官方域随时可能停 agent 服务
        if (!e.network && !(e && e.status === 404)) throw e;
      }
    }
    throw lastErr || new Error("上游不可达");
  },

  async chatOnce(url, headers, payload, model, emit) {
    const { resp, cancelTimer } = await fetchStream(url, { method: "POST", headers, body: payload, firstByteMs: firstByteBudgetMs(payload) });
    let settled = false;
    let produced = false; // 是否产出过「客户端可消费」的内容（正文/思考/工具调用），见下方空流判定
    let sawError = false; // 上游是否已发出 error 事件（有具体错误码→交由分类器处理，不当空流）
    const result = { status: 200, planLimit: false };
    const seenToolIndex = new Set(); // 流式 tool_calls：每个 index 只在首片带 name（OpenAI 官方形态，issue #82）
    try {
      await pumpSse(resp, (event, raw) => {
        if (!settled) {
          settled = true;
          cancelTimer(); // 首个 SSE 事件到达 = 首字节达标
        }
        const data = parseJson(raw);
        if (!data) return;
        const ev = event || data.event || data.type || "";
        if (ev === "output" || ev === "thought") {
          const delta = {};
          if (typeof data.response === "string") delta.content = data.response;
          else if (typeof data.content === "string") delta.content = data.content;
          if (typeof data.reasoning_content === "string") delta.reasoning_content = data.reasoning_content;
          // 工具调用差量：function_call → function，剥 namespace / partial_arguments；
          // name 键首片保留、后续分片删除（键缺失比空串安全：覆盖型客户端 ?? 对空串会误清工具名）
          if (Array.isArray(data.tool_calls)) {
            delta.tool_calls = data.tool_calls.map((tc, i) => {
              const fc = tc.function_call || tc.function || {};
              const idx = tc.index != null ? tc.index : i;
              const fn = { arguments: fc.arguments || "" };
              if (!seenToolIndex.has(String(idx))) {
                seenToolIndex.add(String(idx));
                fn.name = fc.name || "";
              }
              return { index: idx, id: tc.id, type: "function", function: fn };
            });
          }
          if (Object.keys(delta).length) {
            if (util.hasConsumableDelta(delta)) produced = true;
            emit({ type: "delta", delta });
          }
        } else if (ev === "token_usage") {
          // usage 透传完整对象（实测：含 reasoning_tokens / credit 等扩展字段），缺总数本地补
          const usage = {
            prompt_tokens: Number(data.prompt_tokens ?? data.prompt ?? 0) || 0,
            completion_tokens: Number(data.completion_tokens ?? data.completion ?? 0) || 0,
            total_tokens: Number(data.total_tokens ?? data.total ?? 0) || 0,
          };
          for (const [k, v] of Object.entries(data)) {
            if (typeof v === "number" && !(k in usage)) usage[k] = v;
          }
          if (!usage.total_tokens) usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
          emit({ type: "usage", usage });
        } else if (ev === "done" || ev === "turn_completion") {
          emit({ type: "finish", reason: data.finish_reason || data.finishReason || "stop" });
        } else if (ev === "error") {
          // code:1005 = 积分不足 PlanLimit；4008 = 限流；4001 = 模型在当前 function 通道不可用（不罚号）
          sawError = true;
          const code = Number(data.code) || 0;
          if (code === 1005) result.planLimit = true;
          // 状态映射对齐 trae 的实测表 [4008→429, 4001→404, 20101→502]：
          // 4001 是「模型在 solo_work_lite 通道不存在」，不是服务端故障——报 502 会让客户端
          // 以为上游挂了并触发无意义重试；报 404 才符合语义（该模型在此渠道不存在），
          // 且与通用分类器的 not_found 短冷却/终态口径一致。20101 等其余业务码仍按 502。
          // 输入过大（prompt is too long 族）优先于 code：上游明写「4001 配
          // 'prompt is too long' 仍归过大」，那是请求问题而不是通道问题，故排在最前（1005 除外，
          // 它是额度耗尽、语义与请求长度无关）。判错会顺着换号链个罚整池账号。
          const msgText = String(data.message || data.msg || "");
          const status = code === 1005 ? 402
            : util.isInputTooLargeMsg(msgText) ? 413
            : code === 4008 ? 429
            : code === 4001 ? 404
            : 502;
          emit({ type: "error", status, code, message: msgText || `上游错误 ${code}` });
        }
        // metadata / timing_cost / extra_info 忽略
      });
    } finally {
      cancelTimer();
    }
    // 空流判定（与 zcode 同构，issue #73 同类问题）：两种形态都算失败——
    //   ① 上游接受请求（HTTP 200）却一个 SSE 事件都没发（settled=false）；
    //   ② 有事件但没产出任何「客户端可消费」的内容（produced=false，如只有
    //      metadata/timing/usage 帧，或空占位帧）。
    // 此前这两种情况都照样 return result（status:200/planLimit:false），于是 server.cjs 记为
    // 200 成功（0 token）、applyCool 从不调用、账号不冷却且 serverFails 不递增，号池一直死磕该号。
    // 抛错后归入 classifyUpstream 的 server 类（502），noteServerError 连续 3 次熔断才真正生效。
    // status:502 且无 network 标记 → chat() 的 catch 直接上抛，不会去试镜像 URL（不产生双倍失败）。
    // 判据用 util.hasConsumableDelta（与 server.cjs 的 sentDelta 同源），空名空参占位帧不算产出。
    // ⚠ 必须让位于「上游已明确报错」：
    //   · planLimit：额度耗尽（1005/402/欠费文案）→ server.cjs 走 coolAccount("credit") → exhausted
    //     到次日 04:00，比「服务端异常」更强，不能被空流判定抢先降级成 30 分钟冷却；
    //   · sawError：上游已给出具体错误事件（如 4001 模型配置为空、4008 限流）→ 必须交由
    //     classifyUpstream 按其 code 分类（4001 属 model_config **不罚号**）。若被空流判定抢先
    //     抛 502，这些「有 error 事件但无正文」的响应会被误归为 server 类而罚号——
    //     实测会污染后续 server 熔断用例的计数（proxy-smoke 10.4b 场景）。
    if (!result.planLimit && !sawError && (!settled || !produced)) {
      throw Object.assign(new Error(settled
        ? "上游返回了事件但没有任何可用内容（空响应，通常为余额耗尽/账号被限）"
        : "上游接受了请求但未返回任何事件（空流，通常为余额耗尽/账号被限）"), {
        status: 502,
        emptyStream: true,
      });
    }
    return result;
  },

  /**
   * 额度查询：CN 现行口径是 v2 pay 接口（v1 兜底），空体请求（实测）；
   * 余额 = 全部订阅包 (credits_limit - usage.credits_amount) 求和（老实现只取单一档位包，口径错）。
   * 实测关键：pay/ug 域对部分账号（scope=marscode 等）整体拒绝，HTTP 401 + code 1001，
   * 但同一 token 在 GetUserInfo/对话域完全正常 —— 这是「积分服务不开放」，不是凭证失效，
   * 返回 unavailable 而不是 authError，避免把好号打成 relogin
   */
  async queryCredits(account, secrets) {
    const c = this.cfg();
    const { deviceId } = deviceIds(account);
    const headers = { ...this.headers(account, secrets), "x-user-region": "CN", "x-device-id": deviceId };
    const body = "{}";
    let lastErr = "";
    for (const base of candidateOrigins(c)) {
      for (const path of ["/trae/api/v2/pay/ide_user_ent_usage", "/trae/api/v1/pay/ide_user_ent_usage"]) {
        const r = await httpJson(base + path, { method: "POST", headers, body }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
        const code = Number((r.data && r.data.code) || 0);
        if ((r.status === 401 || r.status === 403) && code === 1001) {
          return { credits: 0, unavailable: true, message: "积分服务未对该账号开放（官方接口 code 1001）" };
        }
        if (r.status === 401) return { authError: true };
        if (!r.ok || !r.data) {
          lastErr = `HTTP ${r.status}${r.message ? ` ${r.message}` : ""}`;
          continue;
        }
        const packs = findList(r.data, "user_entitlement_pack_list") || [];
        if (packs.length) {
          const t = traeCredits(packs);
          // 守卫从 `credits > 0` 换成 `packages.length`：不限量账号的 credits 是 -1，沿用旧守卫
          // 会掉进下面「退回旧档位口径」，把刚解析出来的包整个扔掉——正是本条要修的那个丢失。
          if (t.packages.length) return t;
          // 三条过滤把全部包都滤掉 / 新版字段缺失时，退回旧档位口径（单一包 remain）
          const best = pickEntitlementPack(packs);
          if (best.credits > 0) return { credits: best.credits, expiresAt: best.expiresAt };
          return { credits: 0, expiresAt: t.expiresAt };
        }
        lastErr = "上游未返回订阅包";
      }
    }
    throw new Error(`额度查询失败：${lastErr || "上游无可用响应"}`);
  },

  /** 签到状态：GET+did（cockpit 现行）为主，POST+Cloud-IDE-JWT 兜底；code 1001 = 签到服务对该账号不开放 */
  async checkinStatus(account, secrets) {
    const c = this.cfg();
    const { deviceId } = deviceIds(account);
    const base = c.checkinBase || "https://api.trae.cn";
    const tries = [
      {
        url: `${base}/trae/api/v2/ug/checkin_credits/status?did=${encodeURIComponent(deviceId)}`,
        method: "GET",
        headers: {
          authorization: `Bearer ${secrets.token}`,
          origin: "https://www.trae.cn",
          referer: "https://www.trae.cn/",
          "x-app-type": "trae",
          "x-device-id": deviceId,
          "x-user-region": "CN",
        },
      },
      {
        url: `${base}/trae/api/v2/ug/checkin_credits/status`,
        method: "POST",
        headers: { authorization: `Cloud-IDE-JWT ${secrets.token}`, "x-user-region": "CN", "x-device-id": deviceId },
      },
    ];
    let lastMsg = "";
    for (const t of tries) {
      const opts = { method: t.method, headers: { "content-type": "application/json", accept: "application/json", ...t.headers } };
      if (t.method === "POST") opts.body = "{}";
      const r = await httpJson(t.url, opts).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
      const code = Number((r.data && r.data.code) ?? 0);
      const msg = String((r.data && r.data.message) || r.message || "");
      if (code === 1001) return { ok: true, unavailable: true, checkedIn: false, message: "签到服务未对该账号开放（官方接口 code 1001）" };
      if (code !== 0 && code !== 200) {
        lastMsg = msg || `HTTP ${r.status}`;
        continue;
      }
      if (!r.ok || !r.data) {
        lastMsg = `HTTP ${r.status}`;
        continue;
      }
      return {
        ok: true,
        checkedIn: !!(r.data.checked_in ?? r.data.checkedIn),
        enable: !!(r.data.enable),
        credits: Number((r.data.credits ?? r.data.total_credits) || 0),
        consecutiveDays: Number((r.data.consecutive_days ?? r.data.consecutiveDays) || 0),
        creditsEarnedToday: Number((r.data.credits_earned_today ?? r.data.creditsEarnedToday) || 0),
        checkinDate: String(r.data.checkin_date ?? r.data.checkinDate ?? ""),
        message: r.data.checked_in ? `今日已签到 · 共 ${r.data.credits ?? 0} 积分` : "今日未签到",
      };
    }
    return { ok: false, message: lastMsg || "查询签到状态失败" };
  },

  /** 签到领取：code 1001 = 服务不开放；「已签到」文案 = 幂等成功 */
  async checkin(account, secrets) {
    const c = this.cfg();
    const { deviceId } = deviceIds(account);
    const base = c.checkinBase || "https://api.trae.cn";
    const r = await httpJson(`${base}/trae/api/v2/ug/checkin_credits/claim`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Cloud-IDE-JWT ${secrets.token}`,
        "x-user-region": "CN",
        "x-device-id": deviceId,
        origin: "https://www.trae.cn",
        referer: "https://www.trae.cn/",
        "x-app-type": "trae",
      },
      body: "{}",
    }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    const code = Number((r.data && r.data.code) ?? 0);
    const msg = String((r.data && r.data.message) || r.message || "");
    if (code === 1001) return { ok: true, unavailable: true, message: "签到服务未对该账号开放（官方接口 code 1001）" };
    if (code !== 0 && code !== 200) {
      const already = /已签到|已经签到|already/i.test(msg);
      return { ok: already, already, message: msg || `签到失败 HTTP ${r.status}` };
    }
    if (!r.ok || !r.data) return { ok: false, message: msg || `签到失败 HTTP ${r.status}` };
    // 领取后回查状态拿积分明细
    const st = await this.checkinStatus(account, secrets);
    return { ok: true, already: false, message: (r.data.message || "签到成功"), status: st.ok ? st : null };
  },

  /**
   * Token 刷新：ExchangeToken（对齐上游：ClientID + RefreshToken + ClientSecret "-"，x-cloudide-token 空串）。
   * 上游多域时依次尝试，避免某个域被墙/维护就整条链路失效；
   * extraOrigins（OAuth 回调 loginHost 的 origin）排最前——官方回调会指定换令牌的域
   */
  async refreshToken(account, secrets, extraOrigins) {
    const c = this.cfg();
    if (!secrets.refreshToken) return { ok: false, message: "无 refreshToken，请重新登录或粘贴" };
    const headers = { "content-type": "application/json", "user-agent": c.userAgent, "x-cloudide-token": "" };
    const body = JSON.stringify({ ClientID: c.clientId, RefreshToken: secrets.refreshToken, ClientSecret: "-", UserID: "" });
    const bases = candidateOrigins(c);
    const candidates = [
      ...(Array.isArray(extraOrigins) ? extraOrigins.filter((x) => x && !bases.includes(x)) : []),
      ...bases,
    ];
    let lastErr = "";
    for (const base of candidates) {
      const r = await httpJson(`${base}/cloudide/api/v3/trae/oauth/ExchangeToken`, { method: "POST", headers, body }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
      // 响应嵌套 Result.Token / Result.RefreshToken（实测），兼容扁平字段
      const d = (r.data && (r.data.Result || r.data.result || r.data.data || r.data)) || null;
      const rawToken = d && (d.Token || d.access_token || d.accessToken);
      if (r.ok && rawToken) {
        const token = String(rawToken).replace(/^Cloud-IDE-JWT\s+/i, "");
        const newRefresh = d.RefreshToken || d.refresh_token || d.refreshToken;
        return {
          ok: true,
          token,
          refreshToken: newRefresh ? String(newRefresh) : secrets.refreshToken,
        };
      }
      const errMsg = r.data && (r.data.ResponseMetadata && r.data.ResponseMetadata.Error && r.data.ResponseMetadata.Error.Message);
      lastErr = errMsg || (r.data && (r.data.message || r.data.msg)) || r.message || `刷新失败 HTTP ${r.status}`;
    }
    return { ok: false, message: lastErr };
  },

  /** 用户信息（OAuth 回调后补全 uid/昵称） */
  async userInfo(token) {
    const c = this.cfg();
    const r = await httpJson(c.userInfoUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "authorization": `Cloud-IDE-JWT ${token}`, "user-agent": c.userAgent },
      body: "{}",
    });
    const d = r.data && (r.data.data || r.data);
    if (r.ok && d) {
      return {
        uid: String(d.id || d.user_id || d.uid || util.jwtDecode(token).uid || ""),
        name: String(d.name || d.nickname || d.user_name || ""),
      };
    }
    const dec = util.jwtDecode(token);
    return { uid: dec.uid, name: "" };
  },
};

// ===== WorkBuddy CN / AI 双实例（共享适配器核心） =====

/**
 * ===== WorkBuddy 积分包代码表（官方桌面端 5.9.x account.js 的 Fs / Is）=====
 * 依据 yreidev/workbuddy2api-panel 的 internal/upstream/resources.go（解包安装包逐函数比对）。
 * 用途：官方积分查询走**三个接口**，逐包列表必须按这些代码查询（不查就返回不全）。
 * buddyOneVip 是 5.9 起才有的；5.8.3/5.8.4 没有。
 */
const WB_PAID_PACKAGE_CODES = [
  "TCACA_code_002_AkiJS3ZHF5", // proMon
  "TCACA_code_005_maRGyrHhw1", // proMonPlus
  "TCACA_code_003_FAnt7lcmRT", // proYear
  "TCACA_code_023_4xbGhMrE6q", // youth
  "TCACA_code_026_BaESVICNoi", // advanced
  "TCACA_code_027_0FCGVA6vSa", // flagship
  "TCACA_code_043_6oIkxT7Z0S", // buddyOneVip（5.9 起）
  "TCACA_code_009_0XmEQc2xOf", // extra
  "TCACA_code_038_OhvqZtiPKr", // extra38
  "TCACA_code_036_lupO5WgNdG", // extraIntl
];
const WB_FREE_PACKAGE_CODES = [
  "TCACA_code_001_PqouKr6QWV", // free（每日免费包）
  "TCACA_code_008_cfWoLwvjU4", // freeMon
  "TCACA_code_035_ArVxJcGDsm", // freeMonIntl
  "TCACA_code_006_DbXS0lrypC", // gift
  "TCACA_code_039_KRcQj7wUat", // proTrialMon
  "TCACA_code_040_mi9rCYg46x", // proTrialYear
  "TCACA_code_007_nzdH5h4Nl0", // activity（签到/任务发的裂变包）
  "TCACA_code_028_NtpWi0jzXs", // bonus28
  "TCACA_code_037_WxOD3MpI2o", // bonusIntl
  "TCACA_code_029_6wCGEWquYy", // bonus29
  "TCACA_code_030_BjSt89qTvr", // bonus30
  // 国际版每日签到奖励包（2026-12-16 真实国际版个人免费号签到到账 25 积分实测；
  // 该包未写入客户端静态枚举，上游按 grantSource:"daily_checkin" 下发）。
  // 不查这个包 → 签到得的积分在「逐包明细」里看不见，汇总与明细对不上。
  "TCACA_code_053_E7ena9i4Ov", // checkinBonusIntl
];
/** 每日免费包：到期取 CycleEndTime */
const WB_DAILY_FREE_CODE = "TCACA_code_001_PqouKr6QWV";
/** 一次性发放、不按周期刷新的包（官方不显示刷新时间的那组） */
const WB_ONE_OFF_CODES = new Set([
  "TCACA_code_007_nzdH5h4Nl0", // activity
  "TCACA_code_009_0XmEQc2xOf", // extra
  "TCACA_code_038_OhvqZtiPKr", // extra38
  "TCACA_code_029_6wCGEWquYy", // bonus29
  "TCACA_code_030_BjSt89qTvr", // bonus30
  "TCACA_code_036_lupO5WgNdG", // extraIntl
  "TCACA_code_053_E7ena9i4Ov", // checkinBonusIntl
]);
/** 国际版另算一次性的包（官方按 isOversea 加进上面那组） */
const WB_GLOBAL_ONE_OFF_CODES = new Set([
  "TCACA_code_008_cfWoLwvjU4", // freeMon
  "TCACA_code_006_DbXS0lrypC", // gift
]);
/** 按天切片发放的包（官方 isSliceCapacityResource） */
const WB_SLICE_CAPACITY_TYPE = 4;
const WB_RESOURCE_PAGE_SIZE = 200;
const WB_RESOURCE_MAX_PAGES = 10;

function wbPrecise(v) {
  const n = Number(String(v ?? "").replace(/"/g, ""));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 单包额度与剩余（官方 resolveResourceCapacity）；剩余超过额度按额度算 */
function wbPackCapacity(pack) {
  let total;
  let left;
  const slices = Array.isArray(pack.SlicePeriodUsageDetails) ? pack.SlicePeriodUsageDetails : [];
  if (Number(pack.CapacityType) === WB_SLICE_CAPACITY_TYPE && slices.length) {
    total = wbPrecise(slices[0].SlicePeriodCapacitySizePrecise);
    left = wbPrecise(slices[0].SlicePeriodCapacityRemainPrecise);
  } else {
    total = wbPrecise(pack.CycleCapacitySizePrecise);
    left = wbPrecise(pack.CycleCapacityRemainPrecise);
  }
  return { total, left: Math.min(left, total) };
}

/** 包是否一次性发放（国际版另有一组） */
function wbPackOneOff(pack, isGlobal) {
  const code = String(pack.PackageCode || "");
  return WB_ONE_OFF_CODES.has(code) || (isGlobal && WB_GLOBAL_ONE_OFF_CODES.has(code));
}

/** 包到期时刻（官方 getPersonalUsage 按包类型取）：
 *  一次性包 → DeductionEndTime（毫秒），缺失依次回落 ExpiredTime、CycleEndTime；
 *  每日免费包/按周期刷新的包 → CycleEndTime。 */
function wbPackExpiry(pack, isGlobal) {
  const parse = (v) => {
    if (v == null || v === "") return 0;
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n > 1e11 ? n : n * 1000; // 秒/毫秒都认
    const t = Date.parse(String(v).replace(/\//g, "-"));
    return Number.isFinite(t) ? t : 0;
  };
  const oneOff = wbPackOneOff(pack, isGlobal);
  const dailyFree = String(pack.PackageCode || "") === WB_DAILY_FREE_CODE;
  if (!oneOff && !dailyFree && pack.CycleEndTime) return parse(pack.CycleEndTime);
  if (Number(pack.DeductionEndTime) > 0) return Number(pack.DeductionEndTime);
  if (pack.ExpiredTime) return parse(pack.ExpiredTime);
  return parse(pack.CycleEndTime);
}

/** 订阅档排名（官方 planBaseRank）；国内版另有 freeMon 也算订阅档 */
const WB_PLAN_BASE_RANK = {
  TCACA_code_043_6oIkxT7Z0S: 6, // buddyOneVip
  TCACA_code_027_0FCGVA6vSa: 5, // flagship
  TCACA_code_026_BaESVICNoi: 4, // advanced
  TCACA_code_002_AkiJS3ZHF5: 3, // proMon
  TCACA_code_005_maRGyrHhw1: 3, // proMonPlus
  TCACA_code_003_FAnt7lcmRT: 3, // proYear
  TCACA_code_023_4xbGhMrE6q: 2, // youth
  TCACA_code_039_KRcQj7wUat: 1, // proTrialMon
  TCACA_code_040_mi9rCYg46x: 1, // proTrialYear
  TCACA_code_035_ArVxJcGDsm: 0, // freeMonIntl
};
function wbIsPlanBase(pack, isGlobal) {
  const code = String(pack.PackageCode || "");
  return code in WB_PLAN_BASE_RANK || (!isGlobal && code === "TCACA_code_008_cfWoLwvjU4");
}

/** 逐包合计（汇总查不到时的回退）：同时有几个订阅档只算排最前的一个（官方 excludeSuppressedPlanBase） */
function wbPackageTotals(packs, isGlobal) {
  let best = -1;
  for (let i = 0; i < packs.length; i++) {
    if (!wbIsPlanBase(packs[i], isGlobal)) continue;
    if (best < 0) { best = i; continue; }
    const a = packs[i];
    const b = packs[best];
    const ra = WB_PLAN_BASE_RANK[a.PackageCode] ?? 0;
    const rb = WB_PLAN_BASE_RANK[b.PackageCode] ?? 0;
    let ahead;
    if (ra !== rb) ahead = ra > rb;
    else {
      const ca = wbPackCapacity(a);
      const cb = wbPackCapacity(b);
      const ua = ca.total > 0 && ca.left <= 0;
      const ub = cb.total > 0 && cb.left <= 0;
      if (ua !== ub) ahead = ub;
      else if (ca.total !== cb.total) ahead = ca.total > cb.total;
      else ahead = Number(a.DeductionEndTime || 0) < Number(b.DeductionEndTime || 0);
    }
    if (ahead) best = i;
  }
  let total = 0;
  let left = 0;
  for (let i = 0; i < packs.length; i++) {
    if (wbIsPlanBase(packs[i], isGlobal) && i !== best) continue;
    const c = wbPackCapacity(packs[i]);
    total += c.total;
    left += c.left;
  }
  return { total, left };
}

/** 汇总接口（官方 parseResourceSummary）：各档额度相加，另取订阅包/是否付费/各档包代码。
 *  上游的布尔字段照官方 `!!value` 判真假（类型对不上也不丢整个汇总）。 */
function wbParseSummary(data) {
  const d = (data && (data.data || data)) || {};
  const list = Array.isArray(d.Packages) ? d.Packages : [];
  const truthy = (v) => {
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v !== 0;
    if (typeof v === "string") return v !== "";
    return v != null;
  };
  let total = 0;
  let left = 0;
  const codes = [];
  for (const p of list) {
    total += wbPrecise(p.CycleTotalCapacity);
    left += wbPrecise(p.CycleRemainCapacity);
    if (p.PackageCode) codes.push(String(p.PackageCode));
  }
  return { total, left, subscription: String(d.SubscriptionPackageCode || ""), paidUser: truthy(d.IsPaidUser), codes };
}

/** 汇总是否「纯免费号」（官方 isFreeOnlySummary）：不是付费用户、订阅包是免费包、各档都是免费包 */
function wbSummaryFreeOnly(summary) {
  if (!summary) return false;
  if (summary.paidUser) return false;
  if (summary.subscription && !WB_FREE_PACKAGE_CODES.includes(summary.subscription)) return false;
  if (!summary.codes.length) return false;
  return summary.codes.every((c) => WB_FREE_PACKAGE_CODES.includes(c));
}

/**
 * 计费响应 → { credits, expiresAt }。
 * 个人口径 get-user-resource 把额度拆成 Response.Data.Accounts[] 多个套餐包，
 * 正确余额 = 全部包的剩余求和（老实现只取第一个包，实测 CN 981 vs 129、AI 588 vs 527）。
 * 企业口径 get-enterprise-user-usage 返回 limit_num / used_num 一套（无 Accounts）。
 * credits = -1 表示企业无限额度哨兵（调用方与 UI 识别，不参与求和）。
 */
function parseWbResource(data, isEnterprise) {
  if (isEnterprise) {
    // 企业端点两层 data 都可能（data.data / data 直接挂字段），宽容取
    const d = (data && (data.data || data)) || data;
    const limit = Number(util.dig(d, /^limit_num$|^limitnum$/i));
    if (!Number.isFinite(limit)) return null;
    const used = Number(util.dig(d, /^used_num$|^usednum$|^credit$/i)) || 0;
    return {
      credits: limit < 0 ? -1 : Math.max(limit - used, 0),
      expiresAt: util.toMs(util.dig(d, /cycle_end_time|cycle_reset_time|end_time|expire/i)),
    };
  }
  const accounts = findList(data, "Accounts") || [];
  if (!accounts.length) return null;
  let remain = 0;
  let used = 0;
  let size = 0;
  let earliestEnd = 0;
  const packages = [];
  const num = (a, re) => Number(util.dig(a, re)) || 0;
  for (const a of accounts) {
    // 单包口径（上游 packageRemainUsed）：Cycle 期套餐优先，缺 Cycle 退回 Capacity 三字段
    let r, u, s;
    const cycSize = num(a, /^CycleCapacitySize(Precise)?$/i);
    if (cycSize > 0) {
      r = num(a, /^CycleCapacityRemain(Precise)?$/i);
      s = cycSize;
      r = Math.max(0, Math.min(r, s));
      u = Math.max(s - r, num(a, /^CycleCapacityUsed(Precise)?$/i));
    } else {
      r = num(a, /^CapacityRemain(Precise)?$/i);
      u = num(a, /^CapacityUsed(Precise)?$/i);
      s = num(a, /^CapacitySize(Precise)?$/i);
      if (!u && s > r) u = s - r;
    }
    remain += r;
    used += u;
    size += s;
    const end = util.toMs(util.dig(a, /^PackageEndTime$|^CycleEndTime$|^CycleResetTime$/i));
    // 只取未来的到期时间：响应里混着已过期的历史包（Status=3），取其到期会把账号误判成「余额已到期」
    if (end && end > Date.now() && (!earliestEnd || end < earliestEnd)) earliestEnd = end;
    // 逐包明细：上面三个数（r/u/s）与到期本来就是**按包**算出来的，此前只在 return 里被折成
    // 账号级两个标量。per-pack 的到期刻意不做「只取未来」过滤——已过期的包正是要在日历里看得见。
    packages.push({
      code: String(util.dig(a, /^PackageCode$|^SubProductCode$|^ProductCode$/i) || `pack${packages.length}`).slice(0, 128),
      name: String(util.dig(a, /^PackageName$|^SubProductName$|^ProductName$/i) || "资源包").slice(0, 128),
      total: s,
      used: u,
      remaining: r,
      expiresAt: end,
    });
  }
  // TotalDosage 作 size 下限（已消耗的总量不该小于套餐总量）
  const dosage = Number(util.dig(data, /^TotalDosage$/i)) || 0;
  if (dosage > size) {
    size = dosage;
    if (size - remain > used) used = size - remain;
  } else if (size > 0 && size - remain > used) {
    used = size - remain;
  }
  return { credits: Math.max(remain, 0), expiresAt: earliestEnd, packages };
}

/** 官方客户端会话头族（ChatMeta 实证：后台按 X-Conversation-Request-ID 聚合请求，
 *  一次 user send 内的所有重试/换号必须复用同一个 ID）。meta 由 server 在轮转循环外生成一次，
 *  循环内换号沿用同值；B3 规范只认 16/32 hex TraceId，入站透传值非法时回落消息级 ID */
function wbConversationHeaders(body, meta, account) {
  // 会话族 id 的真实规律（官方桌面端抓包 2026-10-23 实测，5 个请求分属 3 个会话）：
  //   x-conversation-id         同一会话内**不变**，跨会话变（UUID 形态）
  //   x-conversation-request-id 同一会话内**不变**（32 hex）
  //   x-conversation-message-id 每个请求都**不同**（32 hex）
  //   acp-connection-id         同一连接内不变（可跨会话复用）
  // 会话 id 每轮都换 = 典型反代特征（上游看得出「每轮一个新会话」），必须稳定。
  const tsHex = Math.floor(Date.now() / 1000).toString(16).padStart(8, "0").slice(-8);
  const rand24 = () => crypto.randomBytes(12).toString("hex"); // 24 hex
  const fromMeta = meta && typeof meta.conversationRequestId === "string" && /^[0-9a-fA-F]{16}([0-9a-fA-F]{16})?$/.test(meta.conversationRequestId)
    ? meta.conversationRequestId
    : "";
  const traceId = fromMeta || tsHex + rand24();
  // 会话级锚点：客户端给了就用客户端的；否则按**首条 user 消息**指纹稳定派生
  // ⚠ 不能用 util.stableConvId（它取前 3 条消息）：首轮只有 2 条时哈希与次轮不同，
  //   会话 id 就会变——而会话 id 必须跨轮恒等（官方抓包实证）。
  const rawConv = body && (body.conversation_id || body.conversationId);
  const conv16 = String(rawConv || "").trim() || stableConvAnchor(body && body.messages);
  const convId = conv16 ? uuidFromHex16(conv16) : uuidV4();
  // 轮次 id：官方是会话级稳定（同一会话多轮复用），按会话锚点派生
  const convReqId = conv16 ? tsHex + sha256Hex(conv16 + "|req").slice(0, 24) : traceId;
  const msgId = tsHex + rand24();
  // 5.13.x 桌面端：X-Trace-ID = 入站透传或 conversationRequestId；X-Root-Request-ID = 轮次 id
  const traceFinal = fromMeta || convReqId;
  const h = {
    // 会话 id：UUID 形态（官方如此），由稳定的会话锚点确定性派生 —— 同一会话恒等
    "x-conversation-id": convId,
    // 请求 id：官方是**会话级**稳定（同一会话多轮复用），故同样按会话锚点派生
    "x-conversation-request-id": convReqId,
    // 消息 id：**每请求唯一**
    "x-conversation-message-id": msgId,
    "x-request-id": msgId,
    // 追踪族：每请求一个（官方用 b3/traceparent 组合头，这里沿用既有形态）
    // 5.13.x：X-Root-Request-ID 与 X-Conversation-Request-ID 同值
    "x-root-request-id": convReqId,
    "x-trace-id": traceFinal,
    "x-b3-traceid": traceFinal,
    "x-b3-spanid": traceFinal.slice(0, 16),
    "x-b3-sampled": "1",
  };
  // acp-connection-id：**账号级**稳定（官方语义是「连接」，可跨会话复用）。
  // 同一账号的多次请求必须复用同一个值——每请求新造同样是反代特征。
  h["acp-connection-id"] = account && account.uid
    ? uuidFromHex16(sha256Hex("acp|" + account.uid).slice(0, 16))
    : uuidV4();
  // 追踪族的两条**组合头**：官方桌面端每条请求都带（抓包实证），此前完全没发。
  //  b3         = {traceId}-{spanId}-{sampled}
  //  traceparent = 00-{traceId}-{spanId}-{flags}
  const spanId = h["x-b3-spanid"];
  h["b3"] = `${h["x-b3-traceid"]}-${spanId}-1`;
  h["traceparent"] = `00-${h["x-b3-traceid"]}-${spanId}-01`;
  // 5.13.x 桌面端对话的 8 段 W3C baggage 头（官方 node.js + codebuddy-lite-wb.mjs 实测形态）：
  //   buddyId=,buddyName=,workbuddy.prompt_request_id=<32hex 轮次>,workbuddy.client_send_time=<ms>,
  //   codebuddy.session_id=<会话 id>,workbuddy.client_platform=pc,
  //   codebuddy.conversation_request_id=<轮次>,x-agent-intent=craft
  // 客户端 send time 由 server 在轮次外生成一次（同号重试沿用），缺省用当前时刻。
  const clientSend = Number(meta && meta.clientSendTime) > 0 ? Number(meta.clientSendTime) : Date.now();
  const bag = wbBuildBaggage(convId, convReqId, clientSend);
  if (bag) h["baggage"] = bag;
  return h;
}

/** 构造官方 5.13.x 桌面端对话的 W3C baggage（8 段）。超过 8192 字节返回空（同官方不上报）。 */
function wbBuildBaggage(convId, convReqId, clientSendTimeMs) {
  const parts = ["buddyId=", "buddyName="];
  if (/^[0-9a-f]{32}$/.test(String(convReqId || ""))) parts.push("workbuddy.prompt_request_id=" + convReqId);
  parts.push("workbuddy.client_send_time=" + String(Math.floor(Number(clientSendTimeMs) || Date.now())));
  if (convId) parts.push("codebuddy.session_id=" + encodeURIComponent(convId));
  parts.push("workbuddy.client_platform=pc");
  if (convReqId) parts.push("codebuddy.conversation_request_id=" + encodeURIComponent(convReqId));
  parts.push("x-agent-intent=craft");
  const bag = parts.join(",");
  return Buffer.byteLength(bag, "utf8") > 8192 ? "" : bag;
}

/** 5.13.x 对话思考档位判定（对齐官方 injectReasoningSummaryIfNeeded）：
 *  reasoning_effort / reasoningEffort / reasoning.effort 任一为字符串，或 thinking.type="enabled"。
 *  thinking.type="disabled" 不触发。 */
/** 设备画像（可按渠道 config.deviceProfile 覆盖；缺省按账号 uid 稳定派生）。
 *  对齐上游 device_profile.go 的「按账号稳定、账号间分散」思路，但简化：
 *    - platform: "windows"（默认，Windows Electron）或 "macos"（可配）；决定
 *      X-Client-Platform / X-Stainless-OS / X-Stainless-Arch 三者同源（不再固定 Windows/x64）；
 *    - platformVersion: X-Client-Platform-Version 的版本段（windows→"11"、macos→"15.6"）；
 *    - deviceName: 登录设备名原文（缺省 Windows: DESKTOP-XXXXXXX 按 uid 稳定派生；
 *      macos: "MacBook Pro"）；   - machineId: 可选的 X-Machine-ID 覆盖（空＝按 uid 派生）。
 *  用户可在 rules 目录 headers.json 的 <channel>.deviceProfile 里覆盖这几项。 */
function wbDeviceProfileFor(c, account) {
  const p = c && c.deviceProfile && typeof c.deviceProfile === "object" ? c.deviceProfile : {};
  const uid = String((account && (account.uid || account.id)) || "");
  const sum = crypto.createHash("sha256").update("agenthub:device-profile:" + (uid || "anon-x")).digest("hex");
  const rawPlatform = String(p.platform || (c && c.clientPlatform) || "windows").toLowerCase();
  const platform = (rawPlatform === "macos" || rawPlatform === "mac" || rawPlatform === "darwin") ? "macos" : "windows";
  let platformVersion = String(p.platformVersion || "").trim();
  if (!platformVersion) platformVersion = platform === "macos" ? "15.6" : "11";
  let deviceName = String(p.deviceName || "").trim();
  if (!deviceName) {
    deviceName = platform === "macos"
      ? "MacBook Pro"
      : "DESKTOP-" + sum.slice(0, 7).toUpperCase().replace(/[^A-Z0-9]/g, "X");
  }
  return {
    platform,
    platformVersion,
    clientPlatformVersion: `${platform}/${platformVersion}`,
    os: platform === "macos" ? "MacOS" : "Windows",
    arch: platform === "macos" ? "arm64" : "x64",
  deviceName,
    machineId: String(p.machineId || "").trim(),
    deviceId: String(p.deviceId || "").trim(),
  };
}

function wbHasReasoningEffort(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (typeof obj.reasoning_effort === "string") return true;
  if (typeof obj.reasoningEffort === "string") return true;
  if (obj.reasoning && typeof obj.reasoning === "object" && typeof obj.reasoning.effort === "string") return true;
  if (obj.thinking && typeof obj.thinking === "object" &&
      String(obj.thinking.type || "").trim().toLowerCase() === "enabled") return true;
  return false;
}

/** 上游是否明确拒绝了 gzip 请求体（415，或 400 + 11101 且文案提到 gzip/解压/编码）。
 *  命中则回退明文重试一次（官方 GzipRequestProcessor 同样在压错时回退原文）。 */
function wbGzipRejected(e) {
  if (!e) return false;
  if (Number(e.status) === 415) return true;
  if (Number(e.status) === 400) {
    const s = String(e.body || e.message || "");
    return /\b11101\b/.test(s) && /gzip|compress|decompress|encoding|解压|压缩/i.test(s);
  }
  return false;
}

/** >2MiB 边缘重置判定（上游 large_payload_reset.go）：
 *  线上传输体严格 > 2 MiB、首字节前传输失败、底层为连接重置/管道破裂/对端意外关闭。
 *  代理出口错误、超时与取消不算。wireBytes 在开启 gzip 时是压缩后大小。 */
const WB_EDGE_RESET_BYTES = 2 * 1024 * 1024;
function wbIsLargeBodyEdgeReset(e, wireBytes) {
  if (!e || !e.network || e.firstByteTimeout) return false;
  if (!(Number(wireBytes) > WB_EDGE_RESET_BYTES)) return false;
  if (e.netproxy) return false;
  const cause = e.cause || {};
  const parts = [e.message, e.netCode, cause.code, cause.message, cause.cause && (cause.cause.code + " " + (cause.cause.message || ""))];
  const text = parts.filter(Boolean).join(" ");
  return /ECONNRESET|EPIPE|ECONNABORTED|socket hang up|other side closed|UND_ERR_SOCKET|unexpected end|EOF|broken pipe|connection reset|network socket disconnected|UND_ERR_CLOSED/i.test(text);
}

/** contextWindowId：按账号+会话稳定派生的 UUIDv7（官方 harnessMetadata.contextWindowId）。
 *  与上游实现同构：时间前缀取进程启动毫秒，后 10 字节为 sha256("wb2a:ctxwin:"+uid+"\0"+conv) 前 10 字节。 */
const WB_CTXWIN_START_MS = Date.now();
function wbContextWindowID(uid, conversationId, conversationRequestId) {
  let seed = String(conversationId || "") || String(conversationRequestId || "");
  if (!seed) seed = "\u0000no-conversation";
  if (uid) seed = String(uid) + "\u0000" + seed;
  const sum = crypto.createHash("sha256").update("wb2a:ctxwin:" + seed).digest();
  const b = Buffer.alloc(16);
  let ms = BigInt(WB_CTXWIN_START_MS);
  for (let i = 5; i >= 0; i--) { b[i] = Number(ms & 0xffn); ms >>= 8n; }
  sum.copy(b, 6, 0, 10);
  b[6] = (b[6] & 0x0f) | 0x70; // version 7
  b[8] = (b[8] & 0x3f) | 0x80; // RFC 4122 variant
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function sha256Hex(s) {
  return crypto.createHash("sha256").update(String(s)).digest("hex");
}

/** 会话锚点：按**首条 user 消息**派生 16 hex。
 *  跨轮恒等——首条 user 消息在整个会话里不变（不像「前 3 条消息」在首轮消息数
 *  不足 3 时会随轮次变化）。客户端自带 conversation_id 时优先用客户端的。 */
function stableConvAnchor(messages) {
  try {
    const msgs = Array.isArray(messages) ? messages : [];
    if (!msgs.length) return "";
    let pick = null;
    for (const m of msgs) {
      if (String((m && m.role) || "").toLowerCase() === "user") { pick = m; break; }
    }
    if (!pick) pick = msgs[0];
    const content = typeof pick.content === "string" ? pick.content : JSON.stringify(pick.content ?? null);
    if (!content) return "";
    return sha256Hex(`${pick.role || ""}|${content}`).slice(0, 16);
  } catch {
    return "";
  }
}

/** 16 位 hex → UUID 形态（确定性，版本位 4 / variant 位 10）。
 *  官方会话 id 是 UUID 形态，故由稳定的会话锚点派生出的 16 hex 也要包装成 UUID。 */
function uuidFromHex16(hex) {
  const s = String(hex || "").replace(/[^0-9a-fA-F]/g, "").padStart(32, "0").slice(0, 32).toLowerCase();
  const h = s.slice(0, 12) + "4" + s.slice(13, 16) + ((parseInt(s.slice(16, 17), 16) & 0x3) | 0x8).toString(16) + s.slice(17, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** UUIDv4（随机）：官方会话 id 的主流形态（抓包中 3 个会话有 2 个是 v4） */
function uuidV4() {
  const b = crypto.randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** WorkBuddy 账号级风控拦截识别：**必须靠 code + 文案双通道认，两者都不能单用**。
 *
 *  这里踩过两个坑，都是 2026-11 由两个独立项目确认的：
 *
 *  坑① 11128 与 11140 的 msg 一模一样，都是 "request illegal"：
 *    11128: {"code":11128,"msg":"request illegal","displayMsg":{"zh":"请求被拦截，请重新发送"}}
 *    11140: {"code":11140,"msg":"request illegal","displayMsg":{"zh":"账号存在异常行为，已被限制使用"}}
 *  旧实现兜底用 /request illegal/i → **所有 11128 都被误判成封号**。
 *  （ithtelab/workbuddy-manager #201「同一 code 两种口径」、yreidev 的 CHANGELOG 都记录了同款 bug）
 *
 *  坑② **11140 这个 code 本身也承载「模型级限流」文案**：
 *    同一个 11140 既可能是账号被封（request illegal），也可能是
 *    "The model provider is rate-limiting requests." 这种临时限流。
 *    misakano7545/workbuddy2api-panel 的 client.go 明确注释：
 *      「11140 **不能**按 code 判定：该 code 也承载模型级限流文案……
 *        那种场景必须保持 ErrSoftRate」
 *    若只按 code===11140 判封号，会把「临时限流」的好号直接停掉。
 *
 *  故现在的判据是：
 *    ① 带 11140 独有文案（账号存在异常行为 / restricted due to unusual activity）→ 封号；
 *    ② code===11140 或正文含 11140，**且**带 "request illegal" → 封号；
 *    ③ 其余 11140（如 rate-limiting 文案）→ **不判封号**，交给通用分类按 429 处理；
 *    ④ "request illegal" 单独出现（无 11140）→ 不判封号（那是 11128 的文案）。
 *
 *  双通道：HTTP 路径从 body 文本认，流内 error 事件走 code 字段（与 11128 同口径）。 */
function isWbAccountBlocked(e) {
  if (!e) return false;
  const s = String(e.body || e.message || "");
  // ① 11140 独有的 displayMsg：出现即封号（11128 不会出现这两句）
  if (/账号存在异常行为|帳號存在異常行為|restricted due to unusual activity/i.test(s)) return true;
  // ② 有 11140 的码/数字，且带 request illegal → 封号
  const has11140 = Number(e.code) === 11140 || /\b11140\b/.test(s);
  if (!has11140) return false;
  // 11140 但文案是限流 → 不判封号（交给通用 429 分类）
  if (/rate.?limit/i.test(s)) return false;
  return /request illegal/i.test(s);
}

/** X-Device-Token 文件兜底（≤1KB、5min 缓存） */
let deviceTokenCache = { at: 0, value: "" };
function readDeviceTokenFile() {
  if (deviceTokenCache.at && Date.now() - deviceTokenCache.at < 5 * 60000) return deviceTokenCache.value;
  try {
    const raw = require("node:fs").readFileSync(require("node:path").join(store.proxyDir(), "device_token.txt"), "utf8");
    deviceTokenCache.value = String(raw).trim().slice(0, 1024);
  } catch {
    deviceTokenCache.value = "";
  }
  deviceTokenCache.at = Date.now();
  return deviceTokenCache.value;
}

function makeWorkBuddy(channelId) {
  return {
    id: channelId,

    cfg() {
      return rules.get("headers.json")[channelId];
    },

    models() {
      const catalog = [...catalogMap(channelId).values()].map((m) => String(m.id));
      const legacy = (rules.get("wb_models.json") || {})[channelId];
      return unionIds(catalog, Array.isArray(legacy) ? legacy : []);
    },

    /** 拉取官方模型目录：v3/config 主路（三段式 CLI UA 否则 400 code 12403；含倍率 credits/能力/上下文）
     *  + console models 备路，两路结果按 id 合并、v3 权威；非对话模型（nes-/completion-/maxOutput≤256/文生图）剔除 */
    async fetchModels(account, secrets) {
      const c = this.cfg();
      const baseHeaders = this.headers(account, secrets);
      const parseRate = (v) => {
        const m = /([0-9]+(?:\.[0-9]+)?)/.exec(String(v ?? ""));
        return m ? Number(m[1]) : null;
      };
      const shape = (it) => {
        if (!it || typeof it !== "object") return null;
        const id = it.id || it.model || it.name;
        if (typeof id !== "string" || !id) return null;
        if (/^(nes-|completion-|codewise-)/i.test(id)) return null;
        const tags = Array.isArray(it.tags) ? it.tags.map(String) : [];
        const maxOut = Number(it.maxOutputTokens ?? it.max_output_tokens) || 0;
        if (maxOut && maxOut <= 256) return null;
        if (tags.some((t) => /text-to-image|image-gen|embedding/i.test(t))) return null;
        return {
          id,
          name: String(it.name || it.display_name || id),
          rate: parseRate(it.credits),
          capabilities: (() => {
            // 官方字段优先；缺失时退回通用嗅探（不写 false，避免把"未声明"当"不支持"）
            const explicit = it.supportsImages ?? it.supports_images;
            const img = typeof explicit === "boolean" ? explicit : sniffImages(it);
            const base = {
              reasoning: !!(it.supportsReasoning ?? it.supports_reasoning),
              tools: !!(it.supportsToolCall ?? it.supports_tool_call),
            };
            return capsWithImages(img, base);
          })(),
          // reasoning 元数据（effort 降级原料）：supportedEfforts/defaultEffort 必须随目录落盘，
          // 否则 deepseek 系 reasoning_effort 档位无法按模型收敛，只认 high 的模型请求 low 会 400
          reasoning: it.reasoning && typeof it.reasoning === "object"
            ? {
                effort: it.reasoning.effort ?? null,
                defaultEffort: String(it.reasoning.defaultEffort ?? it.reasoning.default_effort ?? ""),
                supportedEfforts: Array.isArray(it.reasoning.supportedEfforts ?? it.reasoning.supported_efforts)
                  ? (it.reasoning.supportedEfforts ?? it.reasoning.supported_efforts).map(String)
                  : [],
              }
            : null,
          contextLength: Number(it.maxInputTokens ?? it.max_input_tokens ?? it.context_length) || 0,
          maxOutputTokens: maxOut,
        };
      };
      const merged = new Map();
      const ingest = (data, authoritative) => {
        const list = findList(data, "models", 0);
        if (!Array.isArray(list)) return;
        for (const raw of list) {
          const m = shape(raw);
          if (!m) continue;
          const key = m.id.toLowerCase();
          if (!merged.has(key) || authoritative) merged.set(key, m);
        }
      };
      const [alt, v3] = await Promise.all([
        httpJson(c.modelsUrl, { method: "GET", headers: baseHeaders })
          .catch(() => ({ ok: false, status: 0 })),
        httpJson(c.modelsV3Url, {
          method: "GET",
          headers: { ...baseHeaders, "user-agent": c.catalogUA || baseHeaders["user-agent"], "x-codebuddy-request": "1" },
        }).catch(() => ({ ok: false, status: 0 })),
      ]);
      if (alt.ok && alt.data) ingest(alt.data, false); // 备路先入
      if (v3.ok && v3.data) ingest(v3.data, true); // 主路权威覆盖
      const models = [...merged.values()];
      if (!models.length) {
        // 12153（会话/RT 已吊销）信号要透出去：目录同步据此隔离账号并轮换，而不是每分钟拿旧 RT 白撞
        const bits = [v3, alt].map((r) => `${(r && r.text) || ""} ${(r && r.data) ? JSON.stringify(r.data) : ""}`).join(" ");
        const sessionDead = /\b12153\b/.test(bits) || /Offline user session not found/i.test(bits);
        return { ok: false, sessionDead, status: (v3 && v3.status) || 0, message: `目录拉取失败（v3 HTTP ${v3.status || 0} / console HTTP ${alt.status || 0}）` };
      }
      return { ok: true, models };
    },

    /** chat 出站头组：逐字段对齐官方 WorkBuddy 桌面端（逆向实证）。
     *  渠道白名单校验（400 code 11128 "unapproved channel"）按这套指纹认客户端：
     *  ① 三段式 UA（WorkBuddy/ver 平台/ver CLI/ver，AI 版平台段必须 WorkBuddy AI 否则 11140）；
     *  ② X-CodeBuddy-Request: 1 风控闸门头全请求必带；
     *  ③ 用量归属头组 X-Agent-Purpose/X-IDE-Name/Type/Version/X-Product（官方 banner 白名单同形，
     *     旧版 x-product=SaaS 就是"网关特征"，11128 的直接诱因）；
     *  ④ X-Machine-ID/X-Session-ID 按 uid 稳定派生（每账号一台固定虚拟设备）；
     *  ⑤ Origin/Referer 按域名（CN=codebuddy.cn，AI=workbuddy.ai）；
     *  ⑥ 缺省字段 X-No-* 占位（X-Domain 有值才发、无值改发 X-No-Department-Info，二者不并存）。
     *  红线：chat 请求绝不携带 X-Refresh-Token（仅允许出现在刷新端点） */
    headers(account, secrets) {
      const c = this.cfg();
      const origin = c.origin || (channelId === "workbuddy_ai" ? "https://www.workbuddy.ai" : "https://www.codebuddy.cn");
      const ideName = c.ideName || "WorkBuddy";
      // X-Userinfo：Base64(JSON)，键序 { uin, [owner_uin], token_source: "bearer" }
      // （官方 5.13.x 桌面端对话头；个人号无 owner_uin 时省略该键）
      let xUserinfo = "";
      if (account && account.uid) {
        const payload = { uin: String(account.uid) };
        if (account.enterpriseId) payload.owner_uin = String(account.enterpriseId);
        payload.token_source = "bearer";
        xUserinfo = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
      }
      const prof = wbDeviceProfileFor(c, account);
      const h = {
        "content-type": "application/json",
        "accept": "application/json, text/event-stream",
        "accept-language": channelId === "workbuddy_ai" ? "en-US" : "zh-CN",
        "user-agent": c.userAgent,
        "origin": origin,
        "referer": origin + "/",
        "x-requested-with": "XMLHttpRequest",
        "x-codebuddy-request": "1",
        "authorization": `Bearer ${secrets.token}`,
        // 用量归属头组：伪造官方桌面端，缺了就是上游用量统计里的「网关特征」
        "x-agent-purpose": "conversation",
        // 以下三个取自官方客户端真实抓包（2026-10-23，WorkBuddy AI 5.8.4）：
        //   x-agent-intent: craft    —— 官方所有对话请求都带，缺它即 400/11128 渠道校验
        //   x-agent-type:   main     —— 主对话；标题生成等旁路发 auxiliary
        //   x-product:      SaaS     —— 官方实发值（不是 ideName！历史实现发成 "WorkBuddy"
        //                             导致归因不到产品，见 rules.cjs 注释）
        "x-agent-intent": "craft",
        "x-agent-type": "main",
        // 官方桌面端对话请求带 X-Private-Data: true（AutoBuddy 国际版实现 +
        // dsh-connect-workbuddy#127 列举的「与真客户端一致」头清单里都有它）。
        // 缺了就是官方客户端不会发的一组头里的少一个。
        "x-private-data": "true",
        "x-ide-name": ideName,
        "x-ide-type": ideName,
        "x-ide-version": c.clientVersion || "5.11.7",
        "x-product": c.productCode || "SaaS",
        // 5.11.x 官方客户端的客户端身份头族（官方 app/main/client-identity.js +
        // proxy-env2.js 统一注入，并由 sidecar-manager 经 CODEBUDDY_CUSTOM_HEADERS 透传给
        // 内置 CLI 子进程）。缺了就是「像 5.9.x 的旧客户端」。
        //
        // 取值规则（**照官方实现，不要自己猜**，依据 yreidev/workbuddy2api-panel 的
        // official-client.md 解包比对结论）：
        //   · X-Client-Version  = 桌面端版本（c.clientVersion）
        //   · X-Client-Platform = process.platform 经 normalizePlatform 映射后的值：
        //                          win32 → windows、darwin → macos
        //                         ⚠ 不是原始值。旧实现发 "win32" 是官方不会产生的组合。
        //   · X-Client-Product  = product.json 的 **applicationName**：
        //                         国际版 workbuddy-ai、国内版 WorkBuddy
        //                         ⚠ 不是 productName、不是 ideName、不是 "workbuddy"。
        //                           旧实现发 "workbuddy"（小写无后缀）是错的。
        //   · X-Agent-Runtime   = local-agent（桌面端给本机会话设的值）
        "x-client-version": c.clientVersion || "5.11.7",
        "x-client-platform": prof.platform,
        "x-client-product": c.clientProduct || (channelId === "workbuddy_ai" ? "workbuddy-ai" : "WorkBuddy"),
        "x-product-version": c.clientVersion || "5.11.7",
        "x-agent-runtime": "local-agent",
        // X-Agent-Core：内置 CLI 2.185.0（国内版桌面端 5.13.1）起对模型请求与联网搜索
        // **无条件**附加 "agent-cli"；国际版 5.12.4 内置的 2.181.0 尚未引入，不发。
        // 所以取值来自渠道配置（国内版 agentCore="agent-cli"，国际版留空），不写死在这里——
        // 写死会让国际版多出一个官方国际版不会发的头。
        ...(c.agentCore ? { "x-agent-core": c.agentCore } : {}),
        // 5.13.x 桌面端本地任务主对话（两域）：X-Feature-Module: local-task
        // （联网搜索不发，仅独立 CLI 才是 cli_local）。旧版按静态默认发空值。
        ...(c.featureModule ? { "x-feature-module": c.featureModule } : {}),
        // 桌面端 5.13.2 / 5.13.4 起对话固定带 X-Auth-Method: bearer 与 X-Userinfo
        // （Base64(JSON {"uin":uid,"owner_uin":enterpriseId?,"token_source":"bearer"})，
        //  个人号省略 owner_uin）。登录/刷新/积分/联网搜索/网页等非对话请求不发。
        "x-auth-method": "bearer",
        ...(xUserinfo ? { "x-userinfo": xUserinfo } : {}),
        // OpenAI SDK 的标准头族：官方桌面端每条请求都带（抓包实证），Buddy2api 也带。
        // 缺这一族会被判「不像官方客户端」——它标记的是「请求由 Node 的官方 OpenAI SDK 发出」。
        // 版本：5.13.1 / 5.12.4 起官方由 6.25.0 升到 7.39.0（两域同版，2026-12-14 实包核对）
        "x-stainless-arch": prof.arch,
        "x-stainless-lang": "js",
        "x-stainless-os": prof.os,
        "x-stainless-package-version": c.stainlessPackageVersion || "7.39.0",
        "x-stainless-retry-count": "0",
        "x-stainless-runtime": "node",
        "x-stainless-runtime-version": c.stainlessRuntimeVersion || "v22.21.1",
      };
      // 设备风控头（auth 每号 > config 全局 > 文件兜底），空则不注入
      const devToken = (account && account.deviceToken) || c.deviceToken || readDeviceTokenFile();
      if (account && account.uid) {
        h["x-user-id"] = account.uid;
        // 每账号一台固定虚拟设备：跨重启稳定、账号间互异（防设备指纹缺失/漂移关联风控）
        const stable = (purpose) => crypto.createHash("sha256").update(`agenthub:${purpose}:${account.uid}`).digest("hex").slice(0, 36);
        h["x-machine-id"] = prof.machineId || stable("machine");
        h["x-session-id"] = stable("session");
      } else {
        h["x-no-user-id"] = "1";
      }
      if (devToken) h["x-device-token"] = devToken;
      if (channelId === "workbuddy_ai") {
        // 国际版个人号无企业 ID：显式声明 + 国际版域（对齐官方国际客户端形态）
        h["x-no-enterprise-id"] = "1";
        h["x-domain"] = "www.workbuddy.ai";
      } else {
        const ent = account.enterpriseId || "";
        if (ent) h["x-enterprise-id"] = ent;
        else h["x-no-enterprise-id"] = "1";
        // X-Domain：账号企业域优先；没有则发**上游端点域**（官方 CN 桌面端就是这么发的，
        // AutoBuddy CN 模块 2026-10-27 实证：X-Domain 恒为 https://copilot.tencent.com）。
        // 旧实现在无账号域时只发 x-no-department-info，等于缺了一个官方必发的头。
        const domain = account.domain || "";
        if (domain) h["x-domain"] = domain;
        else h["x-domain"] = (c.pluginBase || "https://copilot.tencent.com").replace(/\/+$/, "");
      }
      return h;
    },

    /** 积分 / 签到请求头：官方后台服务的 `AuthService` 用**自己的 axios 实例**发，
     *  **不经请求框架**，头组与对话/上报完全不同（依据 yreidev 的 official-client.md 第 206-215 行，
     *  解包 authority-snapshot.js 比对）：
     *    · UA = `axios/1.16.1`（没人设 UA，axios http 适配器补的默认值）
     *    · 只有 Accept / Content-Type / X-Request-ID / Authorization / X-User-Id
     *      （企业号另带 X-Enterprise-Id 与同值 X-Tenant-Id；有登录域时带 X-Domain）
     *    · 5.11.3+ 补 X-Client-Version / X-Client-Platform / X-Client-Product
     *    · 签到状态与签到另带 X-Device-Token；**积分查询**另带 Accept-Language，签到不带
     *    · **不带** X-Requested-With / X-Product / X-Department-Info / X-IDE-* / 链路头
     *
     *  ⚠ 旧实现用 billingHeaders（单段 UA WorkBuddy/x.y.z + x-codebuddy-request），那是
     *  「请求框架」的形状，官方积分/签到从来不用这套——发错等于自称另一种客户端。
     *
     *  opts.withLanguage：积分查询带 Accept-Language（zh / en）；签到不带。
     *  opts.withDeviceToken：签到状态/签到带 X-Device-Token。 */
    authServiceHeaders(account, secrets, opts) {
      const c = this.cfg();
      const o = opts || {};
      const isGlobal = channelId === "workbuddy_ai";
      const h = {
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": c.authServiceUA || "axios/1.16.1",
        "x-request-id": crypto.randomBytes(16).toString("hex"), // 32 位 hex，每请求新生成
        authorization: `Bearer ${secrets.token}`,
        // 官方「没有 uid 时是空串」——这里没有 uid 就不发，等价于空串语义且更干净
      };
      if (account.uid) h["x-user-id"] = account.uid;
      const ent = account.enterpriseId || "";
      if (ent) { h["x-enterprise-id"] = ent; h["x-tenant-id"] = ent; }
      const domain = account.domain || "";
      if (domain) h["x-domain"] = domain;
      // 5.11.3+ 客户端身份（桌面端 proxy-env2.js 对第一方来源统一注入）
      h["x-client-version"] = c.clientVersion || "";
      h["x-client-platform"] = wbDeviceProfileFor(c, account).platform;
      h["x-client-product"] = c.clientProduct || (isGlobal ? "workbuddy-ai" : "WorkBuddy");
      if (o.withLanguage) {
        // 官方 resolveAcceptLanguage：界面中文发 zh、英文发 en；都不是时国际版 en、国内版 zh
        h["accept-language"] = c.acceptLanguage || (isGlobal ? "en" : "zh");
      }
      if (o.withDeviceToken) {
        const devToken = (account && account.deviceToken) || c.deviceToken || readDeviceTokenFile();
        if (devToken) h["x-device-token"] = devToken;
      }
      return h;
    },

    /** billing 域请求头（余额/签到/上报）：官方白名单头组 = 单段 UA WorkBuddy/<ver> + X-CodeBuddy-Request。
     *  UA 不能用三段式（官方计费/banner 接口显式覆写为单段形态，多带 CLI 段反而不像） */
    billingHeaders(account, secrets) {
      const c = this.cfg();
      const h = {
        "content-type": "application/json",
        "accept": "application/json",
        "accept-language": channelId === "workbuddy_ai" ? "en-US" : "zh-CN",
        // 兜底从配置取，不写死版本号——写死会随上游轮换悄悄过期（曾长期停在 5.5.4）
        "user-agent": c.billingUA || `WorkBuddy/${c.clientVersion || ""}`.replace(/\/$/, ""),
        "x-codebuddy-request": "1",
        "authorization": `Bearer ${secrets.token}`,
      };
      if (account.uid) h["x-user-id"] = account.uid;
      const ent = account.enterpriseId || "";
      if (ent) {
        h["x-enterprise-id"] = ent;
        h["x-tenant-id"] = ent;
      }
      const domain = account.domain || "";
      if (domain) h["x-domain"] = domain;
      const devToken = (account && account.deviceToken) || c.deviceToken || readDeviceTokenFile();
      if (devToken) h["x-device-token"] = devToken;
      return h;
    },

    /** OpenAI body → WB 改写（对齐上游全管线）。
     *  11128 的三类诱因都在这里拦截：role 白名单外的 developer、整句精确匹配的审核指纹、
     *  裸错误码数字（模板表 "11128"→"11-128"）与不成对的工具调用（上游对后续每条消息都 400） */
    rewriteBody(model, body, account) {
      const c = this.cfg(); // 出站身份配置（cliVersion 等）；下方 harnessMetadata 要用
      const tpl = rules.get("wb_template_map.json") || {};
      const out = { ...body };
      out.model = model;
      out.stream = true; // WB 只支持 SSE，非流式本地聚合模拟
      // 官方 CLI 流式必发：上游据此在末帧返回 usage
      if (!out.stream_options) out.stream_options = { include_usage: true };
      // max_completion_tokens → max_tokens 翻译（新版 OpenAI SDK/_codex_ 客户端发前者，上游不认）
      if (out.max_completion_tokens != null) {
        const mct = Number(out.max_completion_tokens);
        if (Number.isFinite(mct) && mct > 0 && out.max_tokens == null) out.max_tokens = mct;
        delete out.max_completion_tokens;
      }
      // tool_choice 归一（对象报 400 code 11101）：{type:function} → name；none→none；any/required→required；其余→auto。
      // 字符串 "none" 也要撤 tools/functions（对齐 trae rewriteBody 与 normalize 实测：
      // 上游语义是不调用工具时连声明一起撤，保留 tools 会报参数错误）
      if (out.tool_choice === "none") {
        delete out.tools;
        delete out.functions;
        delete out.tool_choice;
      } else if (out.tool_choice && typeof out.tool_choice === "object") {
        const tc = out.tool_choice;
        if (tc.function && tc.function.name) out.tool_choice = tc.function.name;
        else if (tc.type === "none") out.tool_choice = "none";
        else if (tc.type === "any" || tc.type === "required") out.tool_choice = "required";
        else out.tool_choice = "auto";
      }
      // reasoning_effort 的删除移到最后（thinking 注入/降级完成后再处理）
      const applyTpl = (s) => {
        let t = String(s);
        for (const [from, to] of Object.entries(tpl)) {
          if (from) t = t.split(from).join(to);
        }
        return t;
      };
      // 文本指纹清洗管线（四层，顺序即优先级）：
      //   整句表 applyTpl → 身份指纹整段改写 → 运行时块裁剪 → harness 语义压缩
      //   → 词级零宽空格 → header/cc_ 键值段剥除
      // 依据：dsh-our-free-model #603（2026-10-22，12 组探针实测）确认上游对**非 user
      // 消息**做逐字符字面量子串比对，且 assistant 历史正文同样被查；workbuddy2api
      // PR #4（2026-08-22）确认「整块 harness 模板即使拆了词仍被拒，只能语义压缩」。
      // 详见 proxy/desensitize.cjs 头部注释。
      const cleanText = (s, role) => {
        let t = applyTpl(s);
        t = desensitize.desensitizeTemplateText(t, { role: role || "system" });
        t = t.replace(/x-anthropic-billing-header:[^;\n]*;?\s*/gi, "");
        t = t.replace(/\bcc_[a-z0-9_]+=[^;\n]*;?\s*/gi, "");
        t = t.replace(/x-anthropic-billing-header/gi, "x-anthropic-billing-hdr");
        // 出站兜底剥零宽字符：历史里可能残留旧版注入的 U+200B（旧 ZWSP 方案产物），
        // 不清掉会随 assistant 历史继续回传、被模型复述进正文。只删零宽字符，不动可见内容。
        return desensitize.stripZeroWidth(t);
      };
      // 孤儿 tool_call↔tool 配对清理（实测：不成对会让上游对之后每条消息都返 400）
      const rawMsgs = (Array.isArray(body.messages) ? body.messages : []).map((m) => ({ ...m }));
      // 工具结果组重排（repackToolResultBlocks）：把插在 assistant.tool_calls 与 tool 结果
      // 之间的非 tool 消息挪到该组之后——Codex 类客户端会夹通知消息，不打散配对且语义顺序不变
      const repacked = [];
      let pendingAfterGroup = [];
      for (const m of rawMsgs) {
        if (m.role === "tool") { repacked.push(m); continue; }
        if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
          if (pendingAfterGroup.length) { repacked.push(...pendingAfterGroup); pendingAfterGroup = []; }
          repacked.push(m);
          continue;
        }
        pendingAfterGroup.push(m);
      }
      if (pendingAfterGroup.length) repacked.push(...pendingAfterGroup);
      const validToolIds = new Set();
      for (const m of repacked) {
        if (m && m.role === "assistant" && Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) if (tc && tc.id) validToolIds.add(String(tc.id));
        }
      }
      const answeredIds = new Set();
      for (const m of repacked) {
        if (m && m.role === "tool" && m.tool_call_id) answeredIds.add(String(m.tool_call_id));
      }
      const merged = [];
      // 上游审核只查 system 与 assistant（dsh-our-free-model #603 实测：user / tool /
      // reasoning_content / tool_call.arguments 放原文都不拦）。故这里只洗这两种角色：
      // 洗 user 会白改用户正文与代码，还会打乱前缀缓存，收益为零。
      const scrubbable = (role) => {
        const r = String(role || "").trim().toLowerCase();
        return r === "system" || r === "assistant";
      };
      for (const m of repacked) {
        const msg = { ...m };
        // developer 角色归一（上游 role 白名单，命中即 400 code 11128）
        if (typeof msg.role === "string" && msg.role.trim().toLowerCase() === "developer") msg.role = "system";
        // 孤儿清理：无配对的 tool_calls / tool 结果整条剔除
        if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
          msg.tool_calls = msg.tool_calls.filter((tc) => tc && tc.id && answeredIds.has(String(tc.id)));
          if (!msg.tool_calls.length) delete msg.tool_calls;
        }
        if (msg.role === "tool" && !validToolIds.has(String(msg.tool_call_id || ""))) continue;
        // 指纹清洗：cc_* 键值 / x-anthropic-* 引用剥离
        for (const k of Object.keys(msg)) {
          if (/^cc_|^x-anthropic-/i.test(k)) delete msg[k];
        }
        // 内容脱敏只作用于 system / assistant（见 scrubbable 注释）。
        // 传 role 让 compactHarnessMessage 知道能否整块压缩（仅 system）。
        if (scrubbable(msg.role)) {
          if (typeof msg.content === "string") msg.content = cleanText(msg.content, msg.role);
          else if (Array.isArray(msg.content)) {
            msg.content = msg.content.map((part) =>
              part && part.type === "text" && typeof part.text === "string"
                ? { ...part, text: cleanText(part.text, msg.role) }
                : part
            );
          }
          // reasoning_content（思维链回填）与 tool_calls.arguments：实测上游不查这两处，
          // 但 assistant 的思维链常复述 system 模板句，一旦进了下文就是下一轮的指纹来源，
          // 故仍按同一套洗（幂等，无命中即零改动）
          if (typeof msg.reasoning_content === "string") {
            msg.reasoning_content = cleanText(msg.reasoning_content, msg.role);
          }
          if (Array.isArray(msg.tool_calls)) {
            msg.tool_calls = msg.tool_calls.map((tc) =>
              tc && tc.function && typeof tc.function.arguments === "string"
                ? { ...tc, function: { ...tc.function, arguments: cleanText(tc.function.arguments, msg.role) } }
                : tc
            );
          }
        }
        // 连续同角色自动合并（role:tool 例外，tool_call_id 必须逐条保留）。
        // array↔array 直接拼接保多模态 part（压扁成文本会丢 image_url），string↔string 用 \n\n；
        // string 与 array 混态不合并（同样为不丢 part）
        const prev = merged[merged.length - 1];
        if (prev && prev.role === msg.role && msg.role !== "tool" && !msg.tool_calls && !prev.tool_calls) {
          if (typeof prev.content === "string" && typeof msg.content === "string") {
            prev.content = [prev.content, msg.content].filter(Boolean).join("\n\n");
            continue;
          }
          if (Array.isArray(prev.content) && Array.isArray(msg.content)) {
            prev.content = prev.content.concat(msg.content);
            continue;
          }
        }
        merged.push(msg);
      }
      out.messages = merged;
      // 工具定义文本同样过脱敏（issue #156）：上游审核会读 tools[].function.description，
      // Claude Code / Codex 的工具描述里有大量安全术语（"destructive command" 等）。
      // 只改 description 文本，**不动 name 与 parameters 结构**——name 参与 tool_call 配对，
      // parameters 会被上游做 schema 校验，改结构必 400。
      if (Array.isArray(out.tools)) out.tools = desensitize.desensitizeTools(out.tools);
      // console 域（国际版官方客户端路径）要求首条消息必须是 system，否则 400 code 11128
      // "first message is not system prompt"（ensureConsoleSystem 实证，吸收 PR #45）
      if (channelId === "workbuddy_ai" && out.messages.length) {
        const firstRole = String(out.messages[0].role || "").trim().toLowerCase();
        if (firstRole !== "system") {
          out.messages.unshift({ role: "system", content: "You are a helpful assistant." });
        }
      }
      // 会话 id：客户端已传则保留；否则按前 3 条消息指纹稳定派生——同一会话多轮复用，
      // 结合 prompt_cache_key 使上游前缀缓存可命中（实测：命中后 credit≈0.02 vs 0.34）
      if (!out.conversation_id) out.conversation_id = util.stableConvId(body.messages) || util.uuid();
      // deepseek 思维链管线：注入 thinking 开关 → effort 按目录档位
      // 降级 → 多轮 reasoning_content 回填（缺失会 400）。显式空 reasoning_effort 最后删除
      const catEntry = catalogMap(channelId).get(String(model).toLowerCase());
      if (util.isDeepSeekModel(model)) {
        util.injectThinking(out, (catEntry && catEntry.reasoning && catEntry.reasoning.defaultEffort) || "");
        util.backfillReasoningContent(out);
      }
      util.normalizeReasoningEffort(out, catEntry && catEntry.reasoning);
      if (out.reasoning_effort != null && !out.reasoning_effort) delete out.reasoning_effort;
      // 5.13.x 内置 CLI 2.185.0：带了思考档位（reasoning_effort / reasoningEffort / reasoning.effort
      // 任一为字符串，或 thinking.type="enabled"）时补 reasoning_summary: "auto"；
      // thinking.type="disabled" 不触发。客户端已显式带 reasoning_summary 则保留。
      if (out.reasoning_summary == null && wbHasReasoningEffort(out)) out.reasoning_summary = "auto";
      // prompt_cache_key（账号段硬隔离，跨账号绝不碰撞——防命中错账号前缀缓存）
      if (!out.prompt_cache_key) {
        out.prompt_cache_key = util.promptCacheKey((account && account.uid) || "", String(out.conversation_id || ""));
      }
      // ===== 5.11.x 内置 CLI 2.176.0 新增的两个请求体字段 =====
      // 依据 yreidev/workbuddy2api-panel 的 official-client.md（解包 5.11.3/5.11.4 逐函数比对）：
      //
      // ① cache_retention：2.176.0 的 axiosToFetchAdapter 对**未带该字段**的官方模型请求自动补，
      //    resolveCacheRetention 默认返回 "long"（仅 CODEBUDDY_DISABLE_PROMPT_CACHING_1H 为真时
      //    回落 "short"）并在会话内锁定。缺了它就不像 5.11.x 的客户端。
      //    保留客户端显式传入值（官方也是「未带才补」）。
      if (out.cache_retention == null) out.cache_retention = "long";
      //
      // ② extra_vars.harnessMetadata + extra_vars.initiator：2.176.0 对官方
      //    /v2/chat/completions（带 messages 数组）合并写入，保留其它已有键。
      //    harnessMetadata 是 **JSON 字符串**（不是对象）：
      //      {"schemaVersion":1,"harnessVersion":"<cliVersion>","stepIndex":<n>,
      //       ["previous":{"conversationMessageId":"<上一步 X-Conversation-Message-ID>"}],
      //       "agent":{"depth":0}}
      //    同一轮（同 X-Conversation-Request-ID）首步 stepIndex=0 且不带 previous；
      //    工具调用续步依次递增并串联上一步消息 id。
      //    initiator：末尾消息是普通 role:"user" 时写 "user"，是 tool 等非 user 时不写。
      //
      //    stepIndex/previous 需要跨请求记住上一步的消息 id，而消息 id 在
      //    wbConversationHeaders 里按请求生成、rewriteBody 拿不到——故这里用会话锚点
      //    + 消息数推导一个**稳定单调**的步数：同一会话（conversation_id 恒定）里
      //    消息数增长即步数增长，重试同一份 body 时步数不变（官方重试也不递增）。
      try {
        const ev = out.extra_vars && typeof out.extra_vars === "object" && !Array.isArray(out.extra_vars)
          ? { ...out.extra_vars }
          : {};
        if (ev.harnessMetadata == null) {
          const msgs = Array.isArray(out.messages) ? out.messages : [];
          const stepIndex = Math.max(0, msgs.length - 2); // 首轮 system+user=2 → 0
          const ctxWin = wbContextWindowID((account && account.uid) || "", String(out.conversation_id || ""), "");
          const meta = { schemaVersion: 1, harnessVersion: String(c.cliVersion || "2.185.0"), stepIndex, contextWindowId: ctxWin, agent: { depth: 0 } };
          ev.harnessMetadata = JSON.stringify(meta);
        }
        if (ev.initiator == null) {
          const last = Array.isArray(out.messages) && out.messages.length ? out.messages[out.messages.length - 1] : null;
          // 5.13.x：末尾 user → "user"；末尾是 tool / assistant / system 等非 user → "agent"；
          // messages 为空时不写。
          if (last) {
            const role = String(last.role || "").trim().toLowerCase();
            ev.initiator = role === "user" ? "user" : "agent";
          }
        }
        // 5.13.x：带 messages 数组时补 interactionType: "prompt"
        if (ev.interactionType == null && Array.isArray(out.messages)) ev.interactionType = "prompt";
        if (Object.keys(ev).length) out.extra_vars = ev;
      } catch (e) {
        // ⚠ 不要静默吞掉：这个块曾经因为作用域里没有 c（ReferenceError）而整体失效，
        // 被空 catch 藏了整整一轮自测才发现。extra_vars 是 5.11.x 的身份特征之一，
        // 缺失不会报错但会让请求「不像官方客户端」，所以失败必须留下痕迹。
        try { require("./oplog.cjs").log("warn", "请求体组装", `extra_vars 组装失败（不影响请求本身）：${(e && e.message) || e}`); } catch { /* 日志不可用则忽略 */ }
      }
      return out;
    },

    /** 对话主流程：WB 上游已近似 OpenAI 形态，透传归一（SSE 转换 WB）。
     *  国际版优先走 /v2/chat/completions：本机 5.8.4 官方桌面客户端的对话请求逐条实证
     *  都打这个路径；/console 是网页控制台路径，保留为 404/405 兜底。原先 console 优先
     *  与客户端真实请求面不一致，且两条入口的免费模型限频不保证同口径（6004 误报诱因之一）。
     *  meta = 轮内会话元数据（server 在换号循环外生成一次，重试/换号复用同值） */
    async chat({ account, secrets, model, body, emit, meta }) {
      const c = this.cfg();
      const out = this.rewriteBody(model, body, account);
      const payload = JSON.stringify(out);
      // 会话头用**改写后**的 body：里面的 messages 才是真正发出去的形态，
      // 首条 user 消息锚点才不会因改写（合并同角色消息等）而漂移。
      const headers = { ...this.headers(account, secrets), ...wbConversationHeaders(out, meta, account) };
      const urls = [c.chatUrl, c.consoleChatUrl].filter(Boolean);
      let resp = null;
      let cancelTimer = () => {};
      let lastErr = null;
      // ===== 5.13.x 官方内置 CLI 的 GzipRequestProcessor =====
      // 两域 product.json 的 RequestBodyGzip 均为 true：SaaS 官方入口的非空 POST 请求体
      // 在链路头之前执行 gzipSync 并带 Content-Encoding: gzip（无最小字节阈值）。
      // 若上游 415 或 400+11101（gzip 无法解析），自动回退明文重试一次（同 URL）。
      // 可用 process.env.WB2A_UPSTREAM_GZIP=0 或 c.requestGzip=false 关闭。
      const gzipOn = c.requestGzip !== false && String(process.env.WB2A_UPSTREAM_GZIP || "") !== "0";
      let wire = payload;
      let gzPayload = false;
      if (gzipOn && payload) {
        try { wire = zlib.gzipSync(Buffer.from(payload, "utf8")); gzPayload = true; } catch { wire = payload; gzPayload = false; }
      }
      for (const url of urls) {
        let usingGzip = gzPayload;
        for (let attempt = 0; attempt < 2 && !resp; attempt++) {
          const hh = usingGzip ? { ...headers, "content-encoding": "gzip" } : headers;
          const sentBytes = usingGzip ? wire.length : Buffer.byteLength(payload, "utf8");
          try {
            const r = await fetchStream(url, { method: "POST", headers: hh, body: usingGzip ? wire : payload, firstByteMs: firstByteBudgetMs(payload) });
            resp = r.resp;
            cancelTimer = r.cancelTimer;
            break;
          } catch (e) {
            lastErr = e;
            // gzip 被上游拒绝 → 回退明文重试一次（同一个 URL）
            if (usingGzip && wbGzipRejected(e)) { usingGzip = false; continue; }
            // >2MiB 边缘重置（上游 large_payload_reset.go）：国内/国际边缘网关对失效 token 的
            // 大请求最多排空 2 MiB 就直接 TCP RST，表现为「无响应重置」而不是 401，导致既有
            // 401 刷新/换号/12153 全失效。识别后发一次 5s 只读账单探针：探针 401 → 升格成标准
            // 上游 401 交回 attemptChat 的刷新与换号流程；非 401 → 保留原错误（分类为 slow，
            // 不罚号、不计渠道熔断）。线上字节 = gzip 后的 wire（未开压缩时为明文长度）。
            if (wbIsLargeBodyEdgeReset(e, sentBytes)) {
              let probe = null;
              try { probe = await this.probeEdgeAuthRefusal(account, secrets); } catch { probe = null; }
              if (probe && probe.status === 401) {
                throw Object.assign(new Error(`上游 HTTP 401（>2MiB 请求在首字节前被边缘重置，只读账单探针确认鉴权被拒）`), { status: 401, body: probe.text || "" });
              }
              e.largePayloadReset = true;
              e.edgeProbeStatus = (probe && probe.status) || 0;
              e.wireBytes = sentBytes;
              try {
                require("./oplog.cjs").log("warn", "上游网络",
                  `>2MiB 请求在首字节前被边缘重置（线上 ${Math.round((sentBytes / 1048576) * 10) / 10} MiB），只读账单探针状态 ${e.edgeProbeStatus}（非 401：不罚号、不计渠道熔断）`);
              } catch { /* 日志失败不影响 */ }
              throw e;
            }
            // 仅 404/405（路径不存在）换下一候选，其余错误直接上抛分类
            if (e && (e.status === 404 || e.status === 405)) break;
            throw e;
          }
        }
        if (resp) break;
      }
      if (!resp) throw lastErr || new Error("上游不可达");
      let settled = false;
      const result = { status: 200, planLimit: false };
      const seenToolIndex = new Set(); // 流式 tool_calls：每个 index 只在首片带 name（issue #82）
      try {
        await pumpSse(resp, (_event, raw) => {
          if (!settled) {
            settled = true;
            cancelTimer();
          }
          if (raw === "[DONE]") {
            emit({ type: "finish", reason: "" }); // 空 reason = 上游已收尾，沿用已记录的 finish_reason
            return;
          }
          const data = parseJson(raw);
          if (!data) return;
          // 402 积分耗尽（insufficient credits）以错误体形式出现；4008 = 模型级限流。
          // 必须置 result.planLimit：只 emit error 的话 server 侧换号分支认不到，
          // 该账号既不冷却也不换号，请求被记 200 成功，下次还会继续选中这个已耗尽的号
          if (data.error) {
            const codeNum = Number(data.error.code) || 0;
            const msgStr = String(data.error.message || "");
            // 6004 是模型级限频（HTTP 429 语义），文案里没有 credit/quota 字样——
            // 旧映射会把它归 502，客户端按服务故障重试；这里显式归 429
            // 14022/14023（部门/企业资源包额度用完）与 402 同档：额度耗尽，不是服务故障
            // 14024（模型池限额）与 6004 同档：只摘这个模型，换模型照常可用
            const isQuota = codeNum === 402 || codeNum === 14022 || codeNum === 14023 ||
              /insufficient|credit|quota|balance/i.test(msgStr);
            const isModelRate = codeNum === 4008 || codeNum === 6004 || codeNum === 14024;
            const status = isQuota ? 402 : isModelRate ? 429 : 502;
            if (status === 402) result.planLimit = true;
            // message 里带上业务码：流内错误帧的 message 常常是空的或纯中文，
            // server 侧 classifyUpstream 靠正文里的数字认 14024/14022 这类码
            const label = codeNum ? `code ${codeNum}${msgStr ? "：" + msgStr : ""}` : (msgStr || "insufficient credits");
            emit({ type: "error", status, code: codeNum, message: label });
            return;
          }
          const choice = Array.isArray(data.choices) && data.choices[0];
          if (choice) {
            if (choice.delta && Object.keys(choice.delta).length) {
              // 归一：剥空串噪声字段；tool_calls 每个 index 首片带 name、后续分片删 name 键
              // （键缺失比空串安全：覆盖型客户端 ?? 对空串会误清工具名，累加型会拼成 name×帧数）
              const d = { ...choice.delta };
              if (d.content === "") delete d.content;
              if (d.reasoning_content === "") delete d.reasoning_content;
              if (Array.isArray(d.tool_calls)) {
                d.tool_calls = d.tool_calls.map((tc) => {
                  const idx = tc && tc.index != null ? Number(tc.index) : 0;
                  const key = String(idx);
                  if (tc && tc.function && seenToolIndex.has(key) && "name" in tc.function) {
                    const f = { ...tc.function };
                    delete f.name;
                    return { ...tc, function: f };
                  }
                  seenToolIndex.add(key);
                  return tc;
                });
              }
              // 入站兜底剥零宽字符：模型可能复述历史里的 U+200B（旧 ZWSP 方案产物），
              // 不剥就会显示到用户界面并再次进入下一轮历史。只删零宽，不动可见内容。
              if (Object.keys(d).length) emit({ type: "delta", delta: desensitize.stripZeroWidthDeep(d) });
            }
            if (choice.finish_reason) emit({ type: "finish", reason: choice.finish_reason });
          }
          if (data.usage) {
            emit({
              type: "usage",
              // usage 透传完整对象（保留 prompt_tokens_details.cached_tokens / credit 等扩展字段）
              usage: {
                ...data.usage,
                prompt_tokens: Number(data.usage.prompt_tokens) || 0,
                completion_tokens: Number(data.usage.completion_tokens) || 0,
                total_tokens: Number(data.usage.total_tokens) || 0,
              },
            });
          }
        });
      } finally {
        cancelTimer();
      }
      return result;
    },

    /** 渠道私有业务码分类（扩展点见本文件尾契约）：11140 = 账号在模型调用面上被风控拦截。
     *  单独成一档是为了两件事：① 立即冷却该账号（通用层会把它当 5xx，连错 3 次才熔断，
     *  期间每次请求都白撞一趟）；② 让调用方能把上游那句误导性的 displayMsg（旧文案是
     *  「内容未通过安全审核」，2026-10 起国际版是「账号存在异常行为，已被限制使用」）改写成本机能
     *  执行的说法（见 server.cjs 的 accountBlockedMessage）。不进渠道降级——这是账号状态，
     *  不是渠道故障，罚渠道会误伤同渠道的其它好号。
     *
     *  switchable 仍留 true，但**是否真的换号由 server 的策略裁决**（accountBlockedStop）：
     *  默认 wbRestrictedRotateMax=0 → 第一个号被拦就停手，因为「被拦后立刻换号继续打」会
     *  加重同设备连坐（社区实测：一个任务里连封 7 个号）。这里不写死 false 是为了让
     *  用户把该旋钮调大时能恢复旧行为，也让别的调用方（如探活）继续复用同一分类 */
    classifyError(e) {
      if (isWbAccountBlocked(e)) return { kind: "account_blocked", switchable: true, status: 403 };
      return null;
    },

    /** 切号前探活：这条链路与真实对话逐字节同构（同 headers / 同 rewriteBody / 同 URL 候选），
     *  所以「探活通过」就等于「网关能拿这个号正常对话」。只回答一件事——账号是否被上游风控拦截，
     *  其余失败（网络不通、超时、模型名不认）一律 inconclusive，由调用方放行：探活失败 ≠ 账号坏，
     *  拿它当否决条件会让一次网络抖动挡掉正常切号。max_tokens=1，代价是一次极小的上游请求 */
    async probeChat(account, secrets) {
      const model = "default-model"; // 官方桌面端自带别名，两个区都存在；探活只关心闸门，不关心具体模型
      // 首条必须是 system：上游的校验顺序是「先形状、后风控」——体形状不对只会拿到 11128，
      // 根本摸不到 11140 那道闸，探活就白做了（实测：同账号 user 打头 → 11128，system 打头 → 11140）
      const body = {
        model,
        max_tokens: 1,
        messages: [{ role: "system", content: "You are CodeBuddy, an AI coding assistant." }, { role: "user", content: "hi" }],
      };
      let streamErr = null;
      try {
        await this.chat({ account, secrets, model, body, meta: {}, emit: (ev) => { if (ev && ev.type === "error") streamErr = ev; } });
      } catch (e) {
        if (isWbAccountBlocked(e)) {
          // raw 必须带回去：探活是「切号前」的最后一道闸，也是**很多账号第一次暴露被限的地方**
          // （号池里状态还是 online，一探才知道已被限）。若这里不把上游原文交出去，事后
          // 申诉就少了 requestId —— 那种材料基本没用（2026-11-11 实测踩过：
          // izhuangfangyi 就是切号探活时被发现的，当时没留原文）。
          return { ok: false, blocked: true, message: String((e && e.message) || e), raw: String((e && (e.body || e.message)) || "") };
        }
        return { ok: false, inconclusive: true, message: String((e && e.message) || e) };
      }
      // 流内 error 事件（非 2xx 之外的业务拒绝）同样要认
      if (streamErr && isWbAccountBlocked(streamErr)) {
        return { ok: false, blocked: true, message: String(streamErr.message || ""), raw: String(streamErr.message || "") };
      }
      return { ok: true };
    },

    /**
     * 额度查询：billing/meter 计费域。
     * 个人账号走 get-user-resource（p_tcaca，全部套餐包求和），企业成员的个人资源恒为空、
     * 必须走 get-enterprise-user-usage（空体 + X-Enterprise-Id 头，返回 limit_num/used_num）。
     * 计费域与对话域不同（CN 计费在 www.codebuddy.cn），主域失败时回退插件域
     */
    async queryCredits(account, secrets) {
      const c = this.cfg();
      const bases = [];
      for (const b of [c.billingBase, c.pluginBase]) {
        const s = String(b || "").replace(/\/+$/, "");
        if (s && !bases.includes(s)) bases.push(s);
      }
      const ent = account.enterpriseId || "";
      if (ent) return this.queryEnterpriseCredits(account, secrets, bases);
      return this.queryPersonalCredits(account, secrets, bases);
    },

    /** 企业成员的个人资源恒为空，必须走 get-enterprise-user-usage（空体 + X-Enterprise-Id 头）。
     *  官方客户端企业版就是发空体 {}。 */
    async queryEnterpriseCredits(account, secrets, bases) {
      const path = "/billing/meter/get-enterprise-user-usage";
      let lastErr = "";
      for (const base of bases) {
        for (const p of [path, "/v2" + path]) {
          const r = await httpJson(`${base}${p}`, {
            method: "POST",
            headers: this.billingHeaders(account, secrets),
            body: "{}",
          }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
          if (r.status === 401) return { authError: true };
          if (!r.ok || !r.data) { lastErr = `HTTP ${r.status}`; continue; }
          const shaped = parseWbResource(r.data, true);
          if (shaped) return shaped;
          lastErr = "上游未返回可用额度字段";
        }
      }
      throw new Error(`额度查询失败：${lastErr || "上游无可用响应"}`);
    },

    /** 个人号积分：**官方三接口**（见 WB_PAID_PACKAGE_CODES 注释）。两域路径相同、不带 /v2。
     *  国际版三个同时发；国内版先发汇总+免费包，汇总显示纯免费号就不查付费包（官方 skipPaidForFreeUser）。
     *  余额以汇总为准；汇总查不到用逐包合计；逐包列表任一失败则整次失败。 */
    async queryPersonalCredits(account, secrets, bases) {
      const isGlobal = channelId === "workbuddy_ai";
      // 官方 AuthService 头组（UA=axios/1.16.1），积分查询另带 Accept-Language
      const headers = this.authServiceHeaders(account, secrets, { withLanguage: true });
      // 计费时间按 UTC+8 墙钟（官方 now.In(UTC+8)），当天切片区间用它算
      const nowUtc8 = new Date(Date.now() + 8 * 3600000);
      const ymd = `${nowUtc8.getUTCFullYear()}-${String(nowUtc8.getUTCMonth() + 1).padStart(2, "0")}-${String(nowUtc8.getUTCDate()).padStart(2, "0")}`;

      const post = async (p, body) => {
        let lastErr = null;
        for (const base of bases) {
          for (const path of [p, "/v2" + p]) {
            const r = await httpJson(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) })
              .catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
            if (r.status === 401) return { authError: true };
            if (r.ok && r.data) return { ok: true, data: r.data };
            lastErr = r;
          }
        }
        return { ok: false, err: lastErr };
      };

      /** 逐包列表：每页 200、最多 10 页，按 ResourceId 去重 */
      const pages = async (path, codes, extra) => {
        const all = [];
        for (let page = 1; page <= WB_RESOURCE_MAX_PAGES; page++) {
          const body = { PageNumber: page, PageSize: WB_RESOURCE_PAGE_SIZE, PackageCodes: codes, Status: [0, 3], ...extra };
          const r = await post(path, body);
          if (r.authError) return { authError: true };
          if (!r.ok) return { ok: false, message: `HTTP ${(r.err && r.err.status) || 0}` };
          const d = (r.data && (r.data.data || r.data)) || {};
          const list = Array.isArray(d.Accounts) ? d.Accounts : [];
          all.push(...list);
          const total = Number(d.TotalCount) || 0;
          if (list.length < WB_RESOURCE_PAGE_SIZE || (total && all.length >= total)) break;
        }
        return { ok: true, list: all };
      };

      const summaryP = post("/billing/meter/get-user-resource-summary", {});
      const freeP = pages("/billing/meter/get-user-resource-free-packages", WB_FREE_PACKAGE_CODES, {
        SlicePeriodStartTime: `${ymd} 00:00:00`,
        SlicePeriodEndTime: `${ymd} 23:59:59`,
      });
      let paidP;
      if (isGlobal) {
        paidP = pages("/billing/meter/get-user-resource-paid-packages", WB_PAID_PACKAGE_CODES, { NeedRenewInfo: true });
      } else {
        // 国内版：等汇总回来再决定要不要查付费包
        paidP = (async () => {
          const s = await summaryP;
          const sum = s.ok ? wbParseSummary(s.data) : null;
          if (wbSummaryFreeOnly(sum)) return { ok: true, list: [], skipped: true };
          return pages("/billing/meter/get-user-resource-paid-packages", WB_PAID_PACKAGE_CODES, { NeedRenewInfo: true });
        })();
      }
      const [summaryRes, freeRes, paidRes] = await Promise.all([summaryP, freeP, paidP]);
      for (const r of [summaryRes, freeRes, paidRes]) if (r && r.authError) return { authError: true };
      if (!freeRes.ok) throw new Error(`额度查询失败：免费包列表 ${freeRes.message}`);
      if (!paidRes.ok) throw new Error(`额度查询失败：付费包列表 ${paidRes.message}`);

      // 合并逐包（付费 + 免费），按 ResourceId 去重
      const seen = new Set();
      const packs = [];
      for (const p of [...(paidRes.list || []), ...(freeRes.list || [])]) {
        const rid = String(p.ResourceId || "");
        if (rid) { if (seen.has(rid)) continue; seen.add(rid); }
        packs.push(p);
      }

      const summary = summaryRes.ok ? wbParseSummary(summaryRes.data) : null;
      let credits;
      if (summary) credits = Math.round(summary.left);
      else {
        const t = wbPackageTotals(packs, isGlobal);
        credits = Math.round(t.left);
      }

      // 到期：只取未来且剩余 > 0 的包（已过期的历史包不能把账号误判成「已到期」）
      let expiresAt = 0;
      for (const p of packs) {
        const cap = wbPackCapacity(p);
        if (cap.left <= 0) continue;
        const end = wbPackExpiry(p, isGlobal);
        if (end > Date.now() && (!expiresAt || end < expiresAt)) expiresAt = end;
      }

      const packages = packs.map((p) => {
        const cap = wbPackCapacity(p);
        const end = wbPackExpiry(p, isGlobal);
        return {
          code: String(p.PackageCode || p.SubProductCode || `pack${packs.indexOf(p)}`).slice(0, 128),
          name: String(p.PackageName || p.SubProductName || "资源包").slice(0, 128),
          total: cap.total,
          used: Math.max(cap.total - cap.left, 0),
          remaining: cap.left,
          expiresAt: end,
        };
      });

      return {
        credits: credits >= 0 ? credits : 0,
        expiresAt,
        packages,
        // 汇总里读到的档位信息，供 UI 展示（官方也用它们判版本档）
        paidUser: !!(summary && summary.paidUser),
        subscription: (summary && summary.subscription) || "",
      };
    },

    /** 积分 / 签到专用请求：用 authServiceHeaders（官方 AuthService 那套头），
     *  路径候选与 billingCall 同口径（404/405 换下一候选，401 上抛交给调用方刷新）。
     *  opts 透传给 authServiceHeaders：{ withLanguage, withDeviceToken }。 */
    async authServiceCall(account, secrets, paths, body, opts) {
      const c = this.cfg();
      const bases = [];
      for (const b of [c.billingBase, c.pluginBase]) {
        const s = String(b || "").replace(/\/+$/, "");
        if (s && !bases.includes(s)) bases.push(s);
      }
      const headers = this.authServiceHeaders(account, secrets, opts);
      let lastNotFound = null;
      for (const base of bases) {
        for (const p of paths) {
          const r = await httpJson(`${base}${p}`, {
            method: "POST",
            headers,
            body: body || "{}",
          }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
          if (r.status === 401) return r; // 交给调用方刷新凭证后重试
          if (r.status === 404 || r.status === 405) { lastNotFound = r; continue; }
          return r;
        }
      }
      if (lastNotFound) return lastNotFound;
      return { ok: false, status: 0, data: null, message: "上游无可用响应" };
    },

    /** 计费域 JSON 请求：paths 候选依次尝试，**404/405（路径不存在）换下一候选**，
     *  401 先换 token 再试一次。
     *  ⚠ 早先实现是「拿到第一个响应就返回」，不判状态码——于是路径候选表里
     *  排在前面但已被上游下线的路径（实测：`/report` 已 404，而 `/v2/report` 活着）
     *  会把后续候选全部饿死，上报类动作恒定 404。对齐 chat() 的降级口径：
     *  只有 404/405 才换下一候选，其余（400/401/5xx）如实上抛，不掩盖真实错误。 */
    async billingCall(account, secrets, paths, body) {
      const c = this.cfg();
      const bases = [];
      for (const b of [c.billingBase, c.pluginBase]) {
        const s = String(b || "").replace(/\/+$/, "");
        if (s && !bases.includes(s)) bases.push(s);
      }
      let creds = secrets;
      let lastNotFound = null;
      for (let pass = 0; pass < 2; pass++) {
        for (const base of bases) {
          for (const p of paths) {
            const r = await httpJson(`${base}${p}`, {
              method: "POST",
              headers: this.billingHeaders(account, creds),
              body: body || "{}",
            }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
            if (r.status === 401 && pass === 0) break; // 换 token 后重来
            // 路径不存在 → 换下一候选（该路径已下线）
            if (r.status === 404 || r.status === 405) {
              lastNotFound = r;
              continue;
            }
            return r;
          }
        }
        // 401 走单飞刷新（与 server/credits 侧共享互斥，防并发轮换互相践踏）
        const rr = await refreshTokenLocked(this.id, account, creds).catch(() => ({ ok: false }));
        if (!rr.ok) return { ok: false, status: 401, data: null, message: rr.message };
        creds = { token: rr.token, refreshToken: rr.refreshToken };
      }
      // 所有候选都是 404/405 → 如实报最后一个
      if (lastNotFound) return lastNotFound;
      return { ok: false, status: 0, data: null, message: "上游无可用响应" };
    },

    // ===== 国际版每日活跃（keepalive）=====
    // 来源：上游保活接口的实测结论（issue #277）。
    // 国际版没有「每日签到」体系，活跃判定分三个通道，缺一条就领不到每日奖励：
    //   ① 活跃上报 POST /v2/report（chat_request_send 事件）→ 点亮成长中心连登 streak
    //   ② 桌面端免费模型最小对话（保持「账号有调用」）
    //   ③ 网页通道建会话 POST /console/as/conversations/（**每日活跃计数只认它**）
    // 三条都是 best-effort：任一失败只进结果字段，绝不把签到结论翻成失败
    // （同一取向：活动开关由上游控制，不该让定时任务整体中断）。
    // 只在国际版触发：国内版的上游没有这条「活跃即发」的玩法，多发请求只是白撞。

    /** ① 活跃上报：POST /v2/report，body 是「一个事件的数组」。
     *  事件形状逐字段对齐上游（chat_request_send + mode=craft + 各种计数字段），
     *  **不要「顺手精简」**：服务端按形状与判据字段归账，少一个键那次上报就可能不计。
     *  回读 GET /activity/growth/streak 复核（上报 200 ≠ 计分）。 */
    async reportActivity(account, secrets) {
      const uid = String((account && account.uid) || "");
      if (!uid) return { succeeded: false, streakDays: null, message: "缺少账号 uid，无法上报活跃" };
      const convId = util.uuid();
      const now = Date.now();
      const event = {
        eventCode: "chat_request_send",
        timestamp: now,
        reportDelay: 0,
        mode: "craft",
        conversationId: convId,
        requestId: convId,
        inputLength: 12,
        requestModelId: "deepseek-v4.1-flash",
        requestModelName: "DeepSeek V4.1 Flash",
        isPlan: false,
        isAutoExecuteTerminal: false,
        isAutoModify: false,
        codebaseEnable: false,
        maxToken: 0,
        maxSteps: 0,
        temperature: 0,
        maxRetries: 0,
        mentionContexts: [],
        knowledgeId: [],
        knowledgeName: [],
        codebaseId: "",
        mentionContextCount: 0,
        command: "",
        expertId: "",
        recommendId: "",
        skillId: "",
        skillCount: 0,
        totalCount: 0,
        fileUri: "",
        presentAt: now,
        traceId: "",
        rootRequestId: convId,
        parentConversationId: convId,
        agentName: "default",
        agentType: "conversation",
        userId: uid,
      };
      // 路径候选：**v2 优先**。实测（2026-10-23）`/report` 已 404（端点下线），
      // 而 `/v2/report` 活着（400 = 端点存在、body 不合）。旧顺序把下线路径排在
      // 前面，配合 billingCall 早期「拿到第一个响应就返回」的行为 → 恒定 404。
      const r = await this.billingCall(account, secrets, ["/v2/report", "/report"], JSON.stringify([event]));
      const code = Number((r.data && r.data.code) ?? 0);
      const succeeded = !!r.ok && (code === 0 || code === 200 || r.data == null);
      if (!succeeded) {
        return { succeeded: false, streakDays: null, message: String((r.data && (r.data.message || r.data.msg)) || r.message || `HTTP ${r.status}`) };
      }
      // 回读连登天数（只读 oracle）：失败只丢天数，不改上报结论
      const st = await this.billingCall(account, secrets, ["/activity/growth/streak", "/v2/activity/growth/streak"], "{}").catch(() => ({ ok: false }));
      const streak = st && st.data && st.data.data && st.data.data.streak;
      const days = Number((streak && streak.days) ?? (st && st.data && st.data.data && st.data.data.days) ?? 0) || 0;
      return { succeeded: true, streakDays: days, message: `活跃上报成功${days ? `，连登 ${days} 天` : ""}` };
    },

    /** ② 桌面端保活：用免费模型发一次最小流式对话。
     *  模型链只放**实测确认不消耗积分**的模型，逐个尝试、第一个拿到 2xx 收口。
     *
     *  ⚠ 默认只有 hy3：hy4-preview / hy4-preview-f / deepseek-v4.1-flash 现已**不再免费**
     *  （2026-10 用户实测确认）。把它们留在兜底链里，hy3 一旦失败就会自动去试付费模型——
     *  一次保活烧掉用户真实额度，而 deepseek 的免费窗口要留给真正的对话。
     *  「宁肯保活失败，也不能默默扣费」：缺的只是一天积分，扣错的是用户的钱。
     *
     *  确知某模型免费时，往 rules/headers.json 的 workbuddy_ai.keepaliveModels 里加
     *  （配置项排在前面，仍可按需扩展），不要改硬编码默认值。
     *
     *  必须**读**响应体（不读的请求上游可能不计活跃），但只需读满首个上限即可——SSE 没必要读完。 */
    async pokeActivity(account, secrets) {
      const c = this.cfg();
      const FREE_MODELS = ["hy3"];
      const models = [...new Set([...(c.keepaliveModels || []), ...FREE_MODELS])];
      // 保活是后台旁路调用，官方对这类请求发 x-agent-type: auxiliary（抓包实证：
      // 标题生成等旁路 = auxiliary，用户主动对话 = main）。主对话走 main。
      // 会话三件套也必须带全——缺一个就是 400/11128（渠道门，与请求体内容无关），
      // 这正是「干净到只有 hi 的保活请求也被拦」的原因。
      const headers = {
        ...this.headers(account, secrets),
        ...wbConversationHeaders(null, null, account),
        "x-agent-type": "auxiliary",
        "x-agent-purpose": "conversation",
      };
      let lastMsg = "";
      for (const model of models) {
        const payload = JSON.stringify({
          model,
          stream: true,
          max_tokens: 16,
          messages: [
            { role: "system", content: "You are a helpful assistant." },
            { role: "user", content: "hi" },
          ],
        });
        try {
          const { resp, cancelTimer } = await fetchStream(c.chatUrl, {
            method: "POST",
            headers,
            body: payload,
            firstByteMs: 20000,
          });
          try {
            // 读到 EOF 或 1MiB 就够（活跃只需要「请求发生过且被消费」）
            let read = 0;
            const reader = resp.body && resp.body.getReader ? resp.body.getReader() : null;
            if (reader) {
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                read += (value && value.length) || 0;
                if (read >= 1 << 20) { try { await reader.cancel(); } catch { /* 已关闭 */ } break; }
              }
            }
            return { succeeded: true, model, message: `免费模型 ${model} 保活完成` };
          } finally {
            cancelTimer();
          }
        } catch (e) {
          lastMsg = String((e && e.message) || e);
        }
      }
      return { succeeded: false, model: null, message: `免费模型保活均失败：${lastMsg || "无可用模型"}` };
    },

    /** ③ 网页会话保活：POST /console/as/conversations/。
     *  **只带 Authorization + X-User-Id 两个凭据头**，UA 用浏览器串——桌面端 X-IDE-* 指纹
     *  正是网页链路要剥掉的东西（issue #277 的抓包结论）。
     *  会话体固定带 conversationOrigin 与 plugins（网页端建会话的抓包形态）。 */
    async webConversation(account, secrets) {
      const c = this.cfg();
      const uid = String((account && account.uid) || "");
      if (!secrets || !secrets.token) return { succeeded: false, message: "缺少 accessToken，无法走网页通道" };
      if (!uid) return { succeeded: false, message: "缺少账号 uid，无法走网页通道" };
      // 网页域与 chat 域不同：国际版是 www.workbuddy.ai（session_endpoint 同口径）。
      // 用 c.webBase 可覆盖；缺省按 chatUrl 的 origin 推导，避免再引一份硬编码域名。
      const origin = c.webBase || (c.chatUrl ? new URL(c.chatUrl).origin : "https://www.workbuddy.ai");
      const headers = {
        "content-type": "application/json",
        accept: "application/json, text/plain, */*",
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
        origin,
        referer: `${origin}/app`,
        authorization: `Bearer ${secrets.token}`,
        "x-user-id": uid,
      };
      const body = JSON.stringify({
        prompt: "Hi",
        model: "deepseek-v4.1-flash",
        conversationOrigin: "workbuddy-app",
        plugins: [{ name: "weixinpay", marketplace: "codebuddy-builtin" }],
      });
      const r = await httpJson(`${origin}/console/as/conversations/`, { method: "POST", headers, body })
        .catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
      if (r.ok) return { succeeded: true, message: "网页会话已建（当日活跃已计）" };
      return { succeeded: false, message: String((r.data && (r.data.message || r.data.msg)) || r.message || `HTTP ${r.status}`) };
    },

    /** 每日活跃组合动作（仅国际版有意义；调用方负责按渠道判断）。
     *  三步全部走完再汇总：任一失败只报该步原因，不短路（三步互补，不是互斥分支）。 */
    async dailyActivity(account, secrets) {
      const report = await this.reportActivity(account, secrets).catch((e) => ({ succeeded: false, message: String((e && e.message) || e) }));
      const poke = await this.pokeActivity(account, secrets).catch((e) => ({ succeeded: false, message: String((e && e.message) || e) }));
      const web = await this.webConversation(account, secrets).catch((e) => ({ succeeded: false, message: String((e && e.message) || e) }));
      const parts = [
        report.succeeded ? `活跃上报${report.streakDays ? `（连登 ${report.streakDays} 天）` : ""}` : `活跃上报失败：${report.message}`,
        poke.succeeded ? `免费模型保活（${poke.model}）` : `免费模型保活失败：${poke.message}`,
        web.succeeded ? "网页会话已建" : `网页会话失败：${web.message}`,
      ];
      return {
        ok: !!(report.succeeded || poke.succeeded || web.succeeded),
        report, poke, web,
        message: parts.join("；"),
      };
    },

    /**
     * 每日签到状态：checkin-activity-status（新）→ checkin-status（旧）逐路径降级。
     * 实测：code===0 为成功；code!=0 为业务失败（如已签到/未开放）
     * 头用 authServiceHeaders（官方 AuthService 那套）+ X-Device-Token，**不带** Accept-Language。
     */
    /** 是否已签到（幂等拒绝），依据 yreidev #30 的 IsAlreadyCheckin：
     *  code=1001（5.12.5 官方 AlreadyClaimed）无条件认；
     *  其它码仅认句首明确已签文案 + 标点/语气词边界，兼容 "今天已签到，请明天再来"，
     *  避免把 "未签到，已签到人数为 0" / "已签到失败" 这类真失败误判成成功。 */
    wbIsAlreadyCheckin(code, msg) {
      if (Number(code) === 1001) return true;
      const s = String(msg || "").trim().toLowerCase();
      for (const prefix of ["今天已签到", "今日已签到", "已签到", "already checked in today", "already checked in"]) {
        if (!s.startsWith(prefix)) continue;
        const rest = s.slice(prefix.length).trim();
        if (!rest) return true;
        const ch = Array.from(rest)[0];
        if (",.;:!~()，。；：！、～（）了啦".includes(ch)) return true;
      }
      return false;
    },

    async checkinStatus(account, secrets) {
      const r = await this.authServiceCall(account, secrets, [
        "/billing/meter/checkin-activity-status",
        "/v2/billing/meter/checkin-activity-status",
        "/billing/meter/checkin-status",
        "/v2/billing/meter/checkin-status",
      ], "{}", { withDeviceToken: true });
      const d = (r.data && (r.data.data || r.data)) || null;
      const code = Number((r.data && r.data.code) ?? 0);
      if (!r.ok || !d || (code !== 0 && code !== 200)) {
        // 「已签到 / 未开放」也是幂等码在 code 里的形态（如 14001），不能只在 msg 里找
        const raw = String((r.data && (r.data.message || r.data.msg)) || r.message || "");
        const unavailable = code === 14001 || code === 10001 || /\b(14001|10001)\b/.test(raw) ||
          /已签到|already|未开启|未开放|已过期/i.test(raw);
        return {
          ok: false,
          unavailable,
          message: raw || `HTTP ${r.status}`,
        };
      }
      const b = (k1, k2) => {
        const v = d[k1] ?? d[k2];
        if (typeof v === "boolean") return v;
        if (typeof v === "number") return v !== 0;
        return false;
      };
      return {
        ok: true,
        active: b("active", "Active"),
        checkedIn: b("today_checked_in", "todayCheckedIn"),
        streakDays: Number(d.streak_days ?? d.streakDays ?? 0) || 0,
        dailyCredit: Number(d.daily_credit ?? d.dailyCredit ?? 0) || 0,
        todayCredit: Number(d.today_credit ?? d.todayCredit ?? 0) || 0,
        checkinDates: Array.isArray(d.checkin_dates ?? d.checkinDates) ? (d.checkin_dates ?? d.checkinDates).map(String) : [],
        weekProgress: Array.isArray(d.week_progress) ? d.week_progress.map(Boolean) : [],
      };
    },

    /** 每日签到领取：daily-checkin（code!=0 且幂等码/「已签到」文案 → already，不算失败）。
     *  头同 checkinStatus（官方 AuthService 那套 + X-Device-Token，不带 Accept-Language）。 */
    async checkin(account, secrets) {
      const r = await this.authServiceCall(account, secrets, [
        "/billing/meter/daily-checkin",
        "/v2/billing/meter/daily-checkin",
      ], "{}", { withDeviceToken: true });
      const code = Number((r.data && r.data.code) ?? 0);
      const msg = String((r.data && (r.data.message || r.data.msg)) || r.message || "");
      const d = (r.data && (r.data.data || r.data)) || null;
      if (r.ok && (code === 0 || code === 200)) {
        // 5.12.5 国际版签到实测：credit 之外也返回 daily_credit / bonus_credit / cumulative_days。
        // 官方 checkin() 读 credit；credit 为 0 时回落到 daily_credit + bonus_credit（社区 #30）。
        let credit = Number((d && (d.credit ?? d.today_credit ?? d.todayCredit)) ?? 0) || 0;
        if (!credit && d) {
          const dc = Number(d.daily_credit ?? d.dailyCredit ?? 0) || 0;
          const bc = Number(d.bonus_credit ?? d.bonusCredit ?? 0) || 0;
          credit = dc + bc;
        }
        return {
          ok: true,
          success: d && d.success != null ? !!d.success : true,
          message: (d && d.message) || "签到成功",
          credit,
          dailyCredit: Number((d && (d.daily_credit ?? d.dailyCredit)) ?? 0) || 0,
          bonusCredit: Number((d && (d.bonus_credit ?? d.bonusCredit)) ?? 0) || 0,
          cumulativeDays: Number((d && (d.cumulative_days ?? d.cumulativeDays)) ?? 0) || 0,
          streakDays: Number((d && (d.streak_days ?? d.streakDays)) ?? 0) || 0,
          reward: (d && d.reward) || null,
        };
      }
      // 幂等判定（2026-12-16 按真实国际版线上响应收紧，社区 #30）：
      //   · 1001 = 官方 mapCheckinStatus 的 AlreadyClaimed（5.12.5 起）→ 无条件已签；
      //   · 10001 / 14001 等旧码：只在**句首明确已签文案**时才认，兼容上游追加的
      //     "今天已签到，请明天再来"（HTTP 400 code=10001 实测）；
      //   · 绝不能用宽松的 /已签到|already/ 子串匹配 —— 会把 "未签到，已签到人数为 0"、
      //     "已签到失败" 这类**真失败**误判成幂等成功，导致账号当天漏签还以为签到了。
      const already = wbIsAlreadyCheckin(code, msg);
      return { ok: already, already, message: msg || `签到失败 HTTP ${r.status}` };
    },

    /** 国际版一次性 trial 加油包（CN 无此端点）：幂等码 14051 = 已领过。
     *  ⚠ 幂等判定必须看 **code 字段**，不能只在 msg 里找数字：上游实际报文是
     *  `{"code":14051,"msg":"has applied trial"}` —— 14051 在 code 里、msg 里没有。
     *  旧实现只正则扫 msg，于是「已领过」落到最后的失败分支 → **明明领过却报失败**
     *  （用户反馈「没有办法领加油包」的真正原因：不是领不到，是判定写错）。
     *  另外英文文案是 "has applied trial"，不含 "already"，故文案匹配要带上 applied。 */
    async trial(account, secrets) {
      const r = await this.billingCall(account, secrets, ["/billing/ide/trial", "/v2/billing/ide/trial"], "{}");
      const code = Number((r.data && r.data.code) ?? 0);
      const msg = String((r.data && (r.data.message || r.data.msg)) || r.message || "");
      if (r.ok && (code === 0 || code === 200)) return { ok: true, claimed: true, message: msg || "加油包领取成功" };
      // 已领过：幂等码在 code 里，或文案命中（中/英皆覆盖）
      if (code === 14051 || /\b14051\b/.test(msg) || /已领取|已领过|already|has applied|applied trial/i.test(msg)) {
        return { ok: true, claimed: false, already: true, message: msg || "已领取过" };
      }
      return { ok: false, message: msg || `领取失败 HTTP ${r.status}` };
    },

    /** ===== 会话生命期（官方 SessionPresenceService / DeviceSyncService，5.13.2+）=====
     * 三条：POST /v2/plugin/auth/sessions/report（登录后上报，带 device-report 四头）、
     * POST /v2/plugin/auth/sessions/heartbeat（周期心跳，不带四头）、
     * GET /v2/plugin/auth/sessions/status（只读吊销状态探测）。
     * 本实现只做请求与解析，**绝不因这些接口自动刷新令牌**。 */
    async _wbSessionRequest(method, path, account, secrets, withDeviceReport) {
      const c = this.cfg();
      const base = String(c.pluginBase || c.billingBase || "").replace(/\/+$/, "");
      if (!base) return { ok: false, status: 0, message: "未配置 pluginBase" };
      const prof = wbDeviceProfileFor(c, account);
      const headers = {
        "accept": "application/json, text/plain, */*",
        "user-agent": c.authServiceUA || "axios/1.16.1",
        "authorization": `Bearer ${secrets.token}`,
        "x-request-id": crypto.randomBytes(16).toString("hex"),
        "x-client-version": c.clientVersion || "",
        "x-client-platform": prof.platform,
        "x-client-product": c.clientProduct || (channelId === "workbuddy_ai" ? "workbuddy-ai" : "WorkBuddy"),
      };
      const dom = channelId === "workbuddy_ai" ? "www.workbuddy.ai" : (account.domain || "");
      if (dom) headers["x-domain"] = dom;
      const devToken = (account && account.deviceToken) || c.deviceToken || readDeviceTokenFile();
      if (devToken) headers["x-device-token"] = devToken;
      if (withDeviceReport) {
        // 与 discovery.wbLoginDeviceHeaders 同一套派生：dataDir 种子 → UUIDv4（或 deviceProfile.deviceId 覆盖）
        let seed = "";
        try { seed = String(config.dataDir() || ""); } catch { seed = ""; }
        if (!seed) seed = "agenthub-workbuddy-login";
        const h = crypto.createHash("sha256").update(`agenthub:login-device:${seed}`).digest();
        const b = Buffer.from(h.subarray(0, 16));
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        const hex = b.toString("hex");
        const derived = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
        const devId = prof.deviceId || derived;
        headers["x-device-id"] = devId;
        headers["x-channel-device-id"] = devId;
        headers["x-device-name"] = encodeURIComponent(String(prof.deviceName || "MacBook Pro").slice(0, 64));
        headers["x-client-platform-version"] = prof.clientPlatformVersion;
      }
      const r = await httpJson(`${base}/v2/plugin/auth${path}`, { method, headers }).catch((e) => ({
        ok: false, status: 0, data: null, message: String((e && e.message) || e),
      }));
      return r;
    },

    /** 登录后上报当前设备会话（空体 + device-report 四头）。仅上报，不刷新令牌、不改凭证。 */
    async reportSession(account, secrets) {
      const r = await this._wbSessionRequest("POST", "/sessions/report", account, secrets, true);
      if (!r || !r.ok) return { ok: false, status: (r && r.status) || 0, message: (r && r.message) || "sessions/report 失败" };
      return { ok: true };
    },

    /** 周期心跳（空体，不带 device-report 头）；解析 next_heartbeat_seconds 并夹到 [10,3600] 秒。 */
    async heartbeatSession(account, secrets) {
      const r = await this._wbSessionRequest("POST", "/sessions/heartbeat", account, secrets, false);
      if (!r || !r.ok) return { ok: false, status: (r && r.status) || 0, message: (r && r.message) || "sessions/heartbeat 失败" };
      const d = (r.data && (r.data.data || r.data)) || {};
      let secs = Number(d.next_heartbeat_seconds ?? d.nextHeartbeatSeconds ?? 0) || 0;
      if (secs <= 0) return { ok: true, nextSeconds: 0, intervalSeconds: 0 };
      const intervalSeconds = Math.min(3600, Math.max(10, secs));
      return { ok: true, nextSeconds: secs, intervalSeconds };
    },

    /** 只读会话吊销状态探测（GET /sessions/status）。返回 { revoked, reason, title, content, revokedAt }。 */
    async checkSessionStatus(account, secrets) {
      const r = await this._wbSessionRequest("GET", "/sessions/status", account, secrets, false);
      const raw = (r && (r.data || r.body || r.text)) || null;
      let obj = raw;
      if (obj && typeof obj === "object" && obj.data && typeof obj.data === "object") obj = obj.data;
      if (!obj || typeof obj !== "object") return { ok: false, status: (r && r.status) || 0, revoked: false, message: (r && r.message) || "sessions/status 失败" };
      let revoked = obj.revoked === true;
      const reason = String(obj.reason || "");
      const statusText = String(obj.status || "");
      if (/^session_revoked$/i.test(reason) || /^revoked$/i.test(statusText) || /^session_revoked$/i.test(statusText)) revoked = true;
      return {
        ok: true, status: (r && r.status) || 0, revoked,
        reason, title: String(obj.title || ""), content: String(obj.content || obj.message || ""),
        revokedAt: obj.revokedAt || obj.revoked_at || null,
      };
    },

    /** >2MiB 边缘重置时的只读鉴权探针：POST billingBase + /billing/meter/get-user-resource-summary
     *  （空 JSON 体、5s 超时）。仅用于确认「边缘 401」；绝不刷新令牌、不改凭证。
     *  返回 { status, ok, text } 或 null。 */
    async probeEdgeAuthRefusal(account, secrets) {
      const c = this.cfg();
      const base = String(c.billingBase || "").replace(/\/+$/, "");
      if (!base || !secrets || !secrets.token) return null;
      try {
        const headers = this.authServiceHeaders(account, secrets, { withLanguage: true });
        const r = await httpJson(`${base}/billing/meter/get-user-resource-summary`, {
          method: "POST", headers, body: "{}", timeoutMs: 5000,
        });
        return { status: Number(r.status) || 0, ok: !!r.ok, text: String(r.text || "").slice(0, 500) };
      } catch { return null; }
    },

    /** Token 刷新：X-Refresh-Token 头 + 空体 {}（该头只允许出现在此端点）。
     *  头组对齐上游 RefreshHeaders：CommonHeaders 完整形态（origin/referer/风控闸门/机器指纹）
     *  + refresh 专属头；X-Auth-Refresh-Source 走 rules 配置（实测后固化为 "workbuddy"） */
    async refreshToken(account, secrets) {
      const c = this.cfg();
      if (!secrets.refreshToken) return { ok: false, message: "无 refreshToken，请重新登录或从本机导入" };
      const bases = [];
      for (const b of [c.billingBase, c.pluginBase]) {
        const s = String(b || "").replace(/\/+$/, "");
        if (s && !bases.includes(s)) bases.push(s);
      }
      const origin = c.origin || (channelId === "workbuddy_ai" ? "https://www.workbuddy.ai" : "https://www.codebuddy.cn");
      const headers = {
        "content-type": "application/json",
        accept: "application/json",
        origin,
        referer: origin + "/",
        "user-agent": c.userAgent,
        "x-requested-with": "XMLHttpRequest",
        "x-codebuddy-request": "1",
        "accept-language": channelId === "workbuddy_ai" ? "en-US" : "zh-CN",
        "x-refresh-token": secrets.refreshToken,
        "x-auth-refresh-source": c.refreshSource || "plugin",
      };
      if (account && account.uid) {
        const stable = (purpose) => crypto.createHash("sha256").update(`agenthub:${purpose}:${account.uid}`).digest("hex").slice(0, 36);
        headers["x-machine-id"] = stable("machine");
        headers["x-session-id"] = stable("session");
      }
      if (account && account.enterpriseId) headers["x-enterprise-id"] = account.enterpriseId;
      let lastErr = "";
      for (const base of bases) {
        const r = await httpJson(`${base}/v2/plugin/auth/token/refresh`, {
          method: "POST",
          headers,
          body: "{}",
        }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
        const d = r.data && (r.data.data || r.data);
        if (r.ok && d && (d.accessToken || d.access_token)) {
          return {
            ok: true,
            token: String(d.accessToken || d.access_token),
            refreshToken: d.refreshToken || d.refresh_token ? String(d.refreshToken || d.refresh_token) : secrets.refreshToken,
          };
        }
        lastErr = (r.data && (r.data.message || r.data.msg)) || r.message || `刷新失败 HTTP ${r.status}`;
        // 12153：refresh token 已被上游吊销（ErrSessionDead）——立刻返回带 sessionDead 标记，
        // 不再试后面的 base（旧 RT 已废，继续撞只会白打）
        const rTxt = String((r.data && JSON.stringify(r.data)) || r.text || r.message || lastErr || "");
        if (/\b12153\b/.test(rTxt) || /Offline user session not found/i.test(rTxt)) {
          return { ok: false, message: lastErr, sessionDead: true, body: rTxt, status: r.status };
        }
      }
      return { ok: false, message: lastErr };
    },
  };
}

const workbuddy = makeWorkBuddy("workbuddy");
const workbuddy_ai = makeWorkBuddy("workbuddy_ai");

// ===== 商汤小浣熊（Raccoon AI 桌面端，渠道 id: raccoon） =====
// 协议事实基线见 docs/raccoon-反代/会话1~5（静态逆向，asar 解包 + PyInstaller 反汇编）。
// 防伪强度低：无请求签名/HMAC/证书 pinning/混淆。鉴权 = JWT Bearer + x-client-* 六头 + 受信设备绑定。
// 关键结论：
//   · 上行 LLM 是纯 OpenAI Chat Completions（上游疑似 LiteLLM 网关），1:1 透传即可；
//   · SenseNova 方言（XML 伪 tool_calls/reasoning_content）是客户端后处理，反代无需实现；
//   · 纯对话/积分调用不触发受信设备绑定（X-Client-Device-ID 大写头只出现在 bind/heartbeat），
//     LLM 只带小写 x-client-device-id（遥测性质）；号池每号独立指纹即可；
//   · 积分/配额查询全在渲染层（/points/v1、/office/v3/setting_info），主进程/box-agent 不参与。
// 指纹注入：x-client-* 六头按号隔离（会话2 §6），deviceId 每号一个随机 UUID 入池固定。

/** raccoon 账号级稳定指纹：复用 store.meta 里的画像，缺省时按 uid/id 派生随机 UUID 兜底（不编码序号/日期防风控识别） */
function raccoonIdentity(account) {
  const meta = (account && account.meta) || {};
  const seed = crypto.createHash("sha256").update(`agenthub:raccoon:${(account && (account.uid || account.id)) || "anon"}`).digest("hex");
  // 由 hash 派生一个合法 UUID v4 形态（8-4-4-4-12），账号内稳定、账号间互异
  const uuid = `${seed.slice(0, 8)}-${seed.slice(8, 12)}-4${seed.slice(13, 16)}-a${seed.slice(17, 20)}-${seed.slice(20, 32)}`;
  return {
    deviceId: meta.deviceId || uuid,
    deviceName: meta.deviceName || "DESKTOP-" + seed.slice(0, 7).toUpperCase().replace(/[^A-Z0-9]/g, "X"),
    osVersion: meta.osVersion || "10.0.26200",
    platform: meta.clientPlatform || "desktop-windows-x64",
    platformNoArch: String(meta.clientPlatform || "desktop-windows-x64").replace(/-(x64|arm64)$/i, ""),
    officeIdentity: String(meta.officeIdentity || "").trim(),
  };
}

/** HTTP header 值只能是 latin-1（ByteString）：非 ASCII 码点一律百分号编码。
 *  否则中文标题会让 Node fetch 直接抛
 *    Cannot convert argument to a ByteString because the character at index 0 has a value of 24110 ...
 *  请求根本没发出去，却因 catch 分支把账号罚进冷却（表现为「渠道冷却 / 池中无可用账号」）。
 *  用 Array.from 按码点迭代，避免把 emoji 的代理对拆成孤立 surrogate 使 encodeURIComponent 抛 URIError。 */
function latin1HeaderValue(v) {
  return Array.from(String(v == null ? "" : v))
    .map((ch) => (/[\x20-\x7E]/.test(ch) ? ch : encodeURIComponent(ch)))
    .join("");
}

/** LLM 请求头（box-agent 链路）：六头 + 会话关联头 + Bearer。仅 x-client-* 给官方域用 */
function raccoonChatHeaders(c, account, secrets, sessionId, turnId, title) {
  const idn = raccoonIdentity(account);
  const h = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${secrets.token}`,
    "x-client-name": c.clientName,
    "x-client-platform": idn.platform,
    "x-client-version": c.clientVersion,
    "x-client-os-version": idn.osVersion,
    "x-client-channel": c.clientChannel,
    "x-client-device-id": idn.deviceId,
    // 会话级关联头：request 内同 id（重试/换号复用），跨 request 不复用（会话2 §1.4）
    "X-RACCOON-Session-ID": sessionId,
    "X-RACCOON-Turn-ID": turnId,
    // 官方客户端取首条用户消息前 20 字符作标题；空串是异常信号（风控识别点）
    // 标题来自用户正文，含中文时直接进 header 会让 fetch 抛 ByteString 错（见 latin1HeaderValue）
    "X-RACCOON-Title": latin1HeaderValue(title),
    "X-RACCOON-Call-Kind": "chat",
  };
  // 团队版才带组织码（个人版 office_identity="personal"，不带）
  if (idn.officeIdentity && idn.officeIdentity !== "personal") h["X-Org-Code"] = idn.officeIdentity;
  return h;
}

/** 浏览器域请求头（积分/配额/账号类）：渲染层 fetchWithAuth 形态（X-Client-* 大写、不带架构、版本带 v） */
function raccoonWebHeaders(c, account, secrets) {
  const idn = raccoonIdentity(account);
  const h = {
    "content-type": "application/json",
    accept: "application/json",
    authorization: `Bearer ${secrets.token}`,
    "X-Client-Platform": idn.platformNoArch,
    "X-Client-Version": c.webClientVersion || "v1.0.35",
    "X-Client-Device-ID": idn.deviceId,
  };
  if (idn.officeIdentity && idn.officeIdentity !== "personal") h["X-Org-Code"] = idn.officeIdentity;
  return h;
}

/** 刷新端点专用头（会话1 §1.3：只凭 refresh_token，不带旧 access）。
 *  不复用 raccoonWebHeaders 再 delete authorization——那种写法依赖键名恰好小写，一旦头名风格
 *  变化 delete 会静默失效，把已过期的 access 一起发上去，服务端完全可能因此 401 */
function raccoonRefreshHeaders(c, account) {
  const idn = raccoonIdentity(account);
  const h = {
    "content-type": "application/json",
    accept: "application/json",
    "X-Client-Platform": idn.platformNoArch,
    "X-Client-Version": c.webClientVersion || "v1.0.35",
    "X-Client-Device-ID": idn.deviceId,
  };
  if (idn.officeIdentity && idn.officeIdentity !== "personal") h["X-Org-Code"] = idn.officeIdentity;
  return h;
}

/** 手机端身份头（仅首次手机端登录奖励 mobileGrantUrl 用）：官方手机 App 壳的请求形态
 *  （从官方安卓包逆向实测）：platform 报 app-android、版本报 App 侧 v1.0.3。
 *  手机端端点认的也是桌面端登录签发的同一把 Bearer token（token 无平台绑定），
 *  报哪端只影响走哪条端点，不影响凭证 —— 每个号两条一次性奖励各领一次。 */
function raccoonMobileHeaders(c, account, secrets) {
  const idn = raccoonIdentity(account);
  const h = {
    "content-type": "application/json",
    accept: "application/json",
    authorization: `Bearer ${secrets.token}`,
    "X-Client-Platform": "app-android",
    "X-Client-Version": "v1.0.3",
  };
  if (idn.officeIdentity && idn.officeIdentity !== "personal") h["X-Org-Code"] = idn.officeIdentity;
  return h;
}

/** GLM 系（glm-5-3 / glm-5.3 等）的思考参数归一（issue #78）：上游这条链路只认 low/high/max，
 *  发 "off" 会被 LiteLLM 直接 400——真实流水实证：「该模型始终思考，不支持关闭思考；请使用 low、
 *  high 或 max」。这里把「关思考」译成官方语义 low（仍是关，只是强度最低），并摘掉 thinking /
 *  enable_thinking 这些 GLM 不认的字段。**非 GLM 模型一律不动**：其它家族可能就吃 off，别替它们做决定。 */
const RACCOON_GLM_RE = /glm[-._]?5[-._]?3/i;
function normalizeGlmReasoning(out) {
  if (!RACCOON_GLM_RE.test(String(out.model || ""))) return;
  const eff = out.reasoning_effort;
  if (eff != null) {
    const v = String(eff).toLowerCase();
    if (v === "off" || v === "none" || v === "minimal" || v === "disabled" || v === "false" || v === "0") out.reasoning_effort = "low";
    else if (v === "max") out.reasoning_effort = "max";
    else if (v === "low" || v === "high") out.reasoning_effort = v;
    else out.reasoning_effort = "high"; // on/true/其它未知值：按官方「开思考」的默认档归一
  }
  delete out.thinking;
  delete out.enable_thinking;
  if (out.extra_body && typeof out.extra_body === "object") delete out.extra_body.thinking;
}

/** 兜底取新凭据：从远端号池拉一次（只拉取合并，preferKeys 让本号优先采纳远端那份），
 *  返回合并后本机这一号的凭据。用于「refresh 被服务端拒绝」——另一台设备可能刚轮换出新值。
 *  WebDAV 未配置 / 别的同步在进行 / 网络失败 / 超时一律回 { pulled:false }：刷新链路绝不能被
 *  远端拖死；pulled 只是「确实发起过拉取」，决定失败文案是「已尝试过但没取到」还是「没试成」，
 *  免得对用户谎报动作。 */
async function pullRaccoonCreds(account) {
  if (!account || !account.id) return { pulled: false };
  try {
    const poolsync = require("./poolsync.cjs");
    const r = await Promise.race([
      poolsync.pullChannel("raccoon", { preferKeys: new Set([poolsync.accountKeyOf(account)]) }),
      new Promise((res) => {
        const t = setTimeout(() => res({ ok: false, message: "拉取远端号池超时" }), 8000);
        if (t.unref) t.unref();
      }),
    ]);
    if (!r || !r.ok) return { pulled: false };
    const row = store.getAccount(account.id);
    if (!row) return { pulled: true };
    const s = store.accountSecrets(row);
    return { pulled: true, token: s.token || "", refreshToken: s.refreshToken || "" };
  } catch {
    return { pulled: false };
  }
}

/** access 是否已过期（本地解 exp，留 60s 余量；解不出当过期） */
function raccoonAccessExpired(token) {
  const exp = Number(util.jwtDecode(token).exp || 0);
  return !exp || exp * 1000 <= Date.now() + 60000;
}

/** 账号 meta 读成对象（行里 meta 是 JSON 串、调用方手里的可能是对象，两形状都收） */
function raccoonMetaOf(account) {
  try {
    const raw = account && account.meta;
    if (raw && typeof raw === "object") return raw;
    const p = JSON.parse(String(raw || "{}"));
    return p && typeof p === "object" && !Array.isArray(p) ? p : {};
  } catch {
    return {};
  }
}

/** 刷新成功后比对 sid（会话6 §2.3 的欠账）：sid 是同一次登录会话的标识，刷新不该改变它；
 *  变了说明该账号在别处被重新登录过（服务端按 sid 互踢，旧会话可能被作废）。
 *  只留一条可诊断的警告、不改账号状态——这一刻的凭据是可用的，真实影响由下一次刷新结果说了算。 */
function noteRaccoonSid(account, token) {
  try {
    if (!account || !account.id) return false;
    const sid = String((util.jwtDecode(token).payload || {}).sid || "");
    if (!sid) return false;
    const row = store.getAccount(account.id);
    if (!row) return false;
    const meta = raccoonMetaOf(row);
    const prev = String(meta.sid || "");
    if (prev === sid) return false;
    store.updateAccount(account.id, { meta: { ...meta, sid } });
    // 首次记录不算异常，只有「换过」才是
    if (prev) {
      store.noteError(account.id, "会话标识(sid)已变化：该账号疑似在其他设备或客户端重新登录过（同号多会话会被服务端互踢）。若别处已掉登录，请勿在多台机器重复登录同一个号");
    }
    return !!prev;
  } catch {
    return false;
  }
}

/** 刷新失败文案分流：把服务端给的拒绝码翻成用户能照做的下一步。
 *  triedPull 只表示「确实发起过远端拉取」——没配 WebDAV / 别的同步占着 / 网络失败时不能
 *  对用户说「已尝试从其他设备拉取」，那是在谎报动作。 */
function raccoonRefreshFailHint(rejectCode, triedPull) {
  const why = rejectCode === 200822
    ? "（服务端返回 200822：该 refresh_token 已被并发刷新替换）"
    : "";
  const tail = triedPull
    ? "；已从其他设备拉取过最新凭据但没取到更新的一份——若确实在别的设备重新登录过该账号，本机也需重新登录一次"
    : "；若刚在小浣熊客户端点过「退出登录」，服务端凭据会被吊销，号池内该账号需重新导入或登录";
  return why + tail;
}

const raccoon = {
  id: "raccoon",
  /** 小浣熊余额不足虽返回 HTTP 400，但业务码明确是账号积分耗尽，允许号池换号。 */
  classifyError(e) {
    if (!e || e.status !== 400) return null;
    let error;
    try { error = JSON.parse(String(e.body || "")).error; } catch { return null; }
    if (!error || error.code !== "insufficient_points") return null;
    return { kind: "credit", switchable: true, status: 402 };
  },

  // 临期预刷新窗口（credits.cjs 用）：小浣熊 access 仅 3h（会话1 §2），若沿用默认 24h，
  // 每轮额度刷新（含定时 30min 一轮）都会触发一次刷新——与桌面端抢同一个 refresh_token
  // 互相作废（掉登录根因）。贴官方 300s 惰性语义，把主动轮换压到接近到期才发生
  refreshWindowSec: 300,

  cfg() {
    return rules.get("headers.json").raccoon;
  },

  /** 模型别名归一：raccoon-chat / raccoon-chat-ml → 官方默认模型（会话3 §4.1） */
  mapModel(model) {
    const m = String(model || "");
    if (/^raccoon-chat(-ml)?$/i.test(m)) return this.cfg().defaultModel;
    return m;
  },

  models() {
    const catalog = [...catalogMap("raccoon").values()].map((m) => String(m.id));
    return unionIds(catalog, [this.cfg().defaultModel]);
  },

  /** 拉取官方模型目录：GET /model_catalog，返回 {default_model, models:[{name,...,params:{context_window,max_tokens},points_multiplier}]}
   *  access 仅 3h，401 时就地刷新一次再重试（chat/额度链路都有，目录拉取原来没有） */
  async fetchModels(account, secrets) {
    let r = await this.fetchModelsOnce(account, secrets);
    if (r.authError) {
      const rr = await refreshTokenLocked(this.id, account, secrets).catch(() => ({ ok: false }));
      if (rr.ok) {
        if (account && account.id) {
          store.updateAccount(account.id, { token: rr.token, refreshToken: rr.refreshToken, status: "online", coolUntil: 0, coolReason: "" });
        }
        r = await this.fetchModelsOnce(account, { token: rr.token, refreshToken: rr.refreshToken });
      }
    }
    if (r.authError) return { ok: false, message: "账号登录态失效（401），请重新登录" };
    return r;
  },

  async fetchModelsOnce(account, secrets) {
    const c = this.cfg();
    const headers = raccoonWebHeaders(c, account, secrets);
    const r = await httpJson(c.modelsUrl, { method: "GET", headers }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401) return { ok: false, authError: true, message: "登录态已过期（HTTP 401）" };
    const list = findList(r.data, "models", 0);
    if (!r.ok || !Array.isArray(list) || !list.length) {
      return { ok: false, message: `目录拉取失败（HTTP ${r.status || 0}）${r.message ? " " + r.message : ""}` };
    }
    const models = [];
    for (const raw of list) {
      const id = raw && (raw.name || raw.id || raw.model);
      if (typeof id !== "string" || !id || raw.visible === false) continue;
      const params = (raw && raw.params) || {};
      models.push({
        id,
        name: String(raw.display_name || raw.description || raw.name || id),
        rate: Number(raw.points_multiplier ?? raw.billing_effective_multiplier ?? raw.billing_multiplier) || null,
        capabilities: (() => {
          // 官方 tags 会归一成 "vision"（逆向文档：image/image-understanding → vision）；缺失时退回嗅探
          const byTag = (Array.isArray(raw.tags) ? raw.tags : []).some((t) => /image|vision/i.test(String(t)));
          const img = byTag ? true : sniffImages(raw);
          return capsWithImages(img, { reasoning: true, tools: true });
        })(),
        contextLength: Number(raw.context_window ?? params.context_window) || 0,
        maxOutputTokens: Number(raw.max_tokens ?? params.max_tokens) || 0,
      });
    }
    if (!models.length) return { ok: false, message: "目录为空或无可对话模型" };
    return { ok: true, models };
  },

  /** OpenAI body → raccoon 改写：模型别名归一 + 强制流式 usage；剥离 AgentHub 注入的内部字段，
   *  只留 OpenAI 标准字段（raccoon 上游疑似 LiteLLM，未知字段可能 400）；
   *  max_tokens 缺省时补 80000（官方 hosted 默认值，会话3 §1.3），客户端已发则尊重原值 */
  rewriteBody(model, body) {
    const out = { ...(body || {}) };
    out.model = this.mapModel(model);
    out.stream = true;
    if (!out.stream_options || typeof out.stream_options !== "object") out.stream_options = {};
    out.stream_options.include_usage = true;
    // 官方客户端恒发 max_tokens=80000（hosted）；上游对缺失该字段的复杂请求（带 tools/长 prompt）
    // 会静默丢弃不返回字节——表现为 10s 首字节超时，而极简测试连接能过
    if (!out.max_tokens && !out.max_completion_tokens) out.max_tokens = 80000;
    // max_completion_tokens → max_tokens 翻译（新版 OpenAI SDK 客户端发前者）
    if (out.max_completion_tokens != null) {
      const mct = Number(out.max_completion_tokens);
      if (Number.isFinite(mct) && mct > 0 && out.max_tokens == null) out.max_tokens = mct;
      delete out.max_completion_tokens;
    }
    // 内部/非标准字段（不发给上游；其他标准字段如 temperature/top_p/tools 原样透传）
    delete out.conversation_id;
    delete out.conversationId;
    delete out.prompt_cache_key;
    normalizeGlmReasoning(out); // GLM 系：off→low、摘 thinking（上游对 off 直接 400，见函数注释）
    return out;
  },

  /** 对话主流程：纯 OpenAI 协议透传（会话3 §7）。usage 在末尾 usage chunk；错误体 /error 或 顶层 code */
  async chat({ account, secrets, model, body, emit, meta }) {
    const c = this.cfg();
    const payload = JSON.stringify(this.rewriteBody(model, body));
    // 会话头稳定性：同一会话内 X-RACCOON-Session-ID 必须恒定（官方客户端行为）。
    // 原来每请求随机生成，多轮对话时上游看到"新 session 却带完整历史"的逻辑矛盾，
    // 触发风控静默丢弃（真实请求 10s 超时而测试连接通过的根因）。
    // sessionId = sha256(账号uid + 消息指纹)，跨请求稳定；turnId = sessionId + 消息数（第几轮）
    const convKey = (meta && meta.conversationId) || util.stableConvId(body && body.messages) || "";
    const uid = String((account && account.uid) || "anon");
    let sessionId, turnId;
    if (convKey) {
      const seed = crypto.createHash("sha256").update(`raccoon:sess:${uid}:${convKey}`).digest("hex");
      sessionId = `${seed.slice(0, 8)}-${seed.slice(8, 12)}-4${seed.slice(13, 16)}-a${seed.slice(17, 20)}-${seed.slice(20, 32)}`;
      const turnN = Array.isArray(body && body.messages) ? body.messages.length : 1;
      const tSeed = crypto.createHash("sha256").update(`${seed}:turn:${turnN}`).digest("hex");
      turnId = `${tSeed.slice(0, 8)}-${tSeed.slice(8, 12)}-4${tSeed.slice(13, 16)}-a${tSeed.slice(17, 20)}-${tSeed.slice(20, 32)}`;
    } else {
      sessionId = util.uuid();
      turnId = util.uuid();
    }
    // 官方客户端标题：首条用户消息前 20 字符（认证与令牌会话 §3.3）
    let title = "";
    const msgs = Array.isArray(body && body.messages) ? body.messages : [];
    const firstUser = msgs.find((m) => m && m.role === "user" && typeof m.content === "string");
    if (firstUser) title = String(firstUser.content).replace(/\s+/g, " ").trim().slice(0, 20);
    const headers = raccoonChatHeaders(c, account, secrets, sessionId, turnId, title);
    const { resp, cancelTimer } = await fetchStream(c.chatUrl, { method: "POST", headers, body: payload, firstByteMs: firstByteBudgetMs(payload) });
    const result = { status: 200, planLimit: false };
    // 首字节达标即清 30s 首字节超时定时器：只在 finally 清的话定时器会在整条流期间一直挂着，
    // 任何超过 30 秒的回答都会被 AbortController 砍断（报原始 AbortError "This operation was aborted"）。
    let settled = false;
    try {
      await pumpSse(resp, (_event, raw) => {
        if (!settled) {
          settled = true;
          cancelTimer();
        }
        if (raw === "[DONE]") { emit({ type: "finish", reason: "" }); return; }
        const data = parseJson(raw);
        if (!data) return;
        // 错误体：上游失败可能在流内返回 {error:{code,message}} 或 {code:1000007,...}（会话3 §6.1）
        const errObj = data.error || null;
        const codeNum = Number((errObj && errObj.code) ?? (data.choices ? 0 : data.code)) || 0;
        const msgStr = String((errObj && errObj.message) || data.message || "");
        if (errObj || (codeNum && codeNum !== 0 && codeNum !== 200)) {
          const isQuota = codeNum === 1000007 || /insufficient|credit|quota|balance|积分|余额|欠费/i.test(msgStr);
          const status = isQuota ? 402 : codeNum === 401 || codeNum === 200003 ? 401 : codeNum === 429 ? 429 : 502;
          if (isQuota) result.planLimit = true;
          emit({ type: "error", status, code: codeNum, message: msgStr || `上游错误 ${codeNum}` });
          return;
        }
        const choice = Array.isArray(data.choices) && data.choices[0];
        if (choice) {
          if (choice.delta && Object.keys(choice.delta).length) emit({ type: "delta", delta: choice.delta });
          if (choice.message && Object.keys(choice.message).length) emit({ type: "delta", delta: choice.message }); // 非流式兜底
          if (choice.finish_reason) emit({ type: "finish", reason: choice.finish_reason });
        }
        if (data.usage) {
          emit({
            type: "usage",
            // usage 透传完整对象（保留 prompt_tokens_details.cached_tokens / credit 等扩展字段）
            usage: {
              ...data.usage,
              prompt_tokens: Number(data.usage.prompt_tokens ?? data.usage.input_tokens) || 0,
              completion_tokens: Number(data.usage.completion_tokens ?? data.usage.output_tokens) || 0,
              total_tokens: Number(data.usage.total_tokens) || 0,
            },
          });
        }
      });
    } finally {
      cancelTimer();
    }
    return result;
  },

  /** 积分余额：GET /points/v1/balance。返回 {available_points,...}，号池取 available_points 作余额。
   *  顶层 code 非 0/200 或 HTTP 401 → authError（会话4 §1：统一 {code,data} 信封） */
  async queryCredits(account, secrets) {
    const c = this.cfg();
    const headers = raccoonWebHeaders(c, account, secrets);
    const r = await httpJson(c.balanceUrl, { method: "GET", headers }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401) return { authError: true };
    const code = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
    if (code === 200003 || /authorization_verify_error/i.test(String((r.data && r.data.message) || ""))) return { authError: true };
    if (!r.ok || !r.data || (code !== 0 && code !== 200)) {
      throw new Error(`额度查询失败：HTTP ${r.status}${r.data && r.data.message ? " " + r.data.message : ""}${r.message ? " " + r.message : ""}`);
    }
    const d = r.data.data || r.data;
    const credits = Number(d.available_points ?? d.availablePoints) || 0;
    return { credits, raw: d };
  },

  /** 签到状态：小浣熊无独立"签到状态"接口，每日积分随登录自动发放，标 unavailable 说明查询不适用 */
  async checkinStatus(account, secrets) {
    try {
      const r = await this.queryCredits(account, secrets);
      if (r.authError) return { ok: false, message: "凭证失效，请重新登录" };
      return { ok: true, unavailable: true, checkedIn: false, credits: r.credits, message: `小浣熊无独立签到查询，每日登录自动发放（当前积分 ${r.credits}）` };
    } catch (e) {
      return { ok: false, message: String((e && e.message) || e) };
    }
  },

  /** 每日积分 = 两步懒结算：先 GET setting_info「激活」当日 Web 会话，再 POST grant 领取。
   *
   *  实测（2026-10-07 00:11，双账号、客户端未启动）：跳过第 1 步时 grant 恒返回
   *  granted:false 且积分明细（/points/v1/bills）当日无 daily_grant 单据——即服务端
   *  并未发放；补上 setting_info 后 grant 立即 granted:true，单据 created_at=调用时刻、
   *  grant_at=当日 00:00（账期归属）、expire_at=+7 天。
   *
   *  官方规则页写的「00:00 自动发放、无需登录触发」指 grant_at 的账期归属；实际入库
   *  是懒结算——要等当天首次 Web 会话活动（setting_info 正是客户端启动时的必调项）。
   *  granted=false 语义 = 当日已发放（幂等），非失败。 */
  async checkin(account, secrets) {
    const c = this.cfg();
    const headers = raccoonWebHeaders(c, account, secrets);
    // 第 1 步：setting_info 激活当日 Web 会话（懒结算前置；失败不阻断，由 grant 自行暴露）
    await httpJson(c.settingUrl, { method: "GET", headers }).catch(() => null);
    // 第 2 步：领取
    const r = await httpJson(c.grantUrl, { method: "POST", headers, body: "{}" }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401) return { ok: false, message: "凭证失效，请重新登录" };
    const code = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
    if (!r.ok || !r.data || (code !== 0 && code !== 200)) {
      return { ok: false, message: (r.data && r.data.message) || r.message || `签到失败 HTTP ${r.status}` };
    }
    const granted = !!(r.data.data && r.data.data.granted);
    return { ok: true, already: !granted, claimed: granted, message: granted ? "已领取每日积分" : "今日已领取过" };
  },

  /**
   * 首次登录奖励（一次性新手福利，桌面端与手机端各一条端点，同一把 Bearer token、各领一次）。
   * 契约与 raccoon.checkin 的每日 grant 同形：`{code:0,data:{granted,popup?:{points}}}`；
   * granted=false = 此前已发放（幂等成功，不重复加分）。两条端点互不共享额度：
   * 桌面端早已领过的账号，手机端那条照样能拿满。
   *
   * 台账（已领取标记）存账号 meta.onboardingGrants（key → 结算时刻）：
   *   · 台账已结算的任务不发请求 —— 落了标记后续恒跳过（「后续不再领取」）；
   *   · 探测成功（无论 granted 真假）都算落定，返回 settled 增量由编排层写台账 ——
   *     两种结果都代表奖励已落定，这一步就是「已领取」标记的写入口径；
   *   · 探测失败（网络/5xx）不落台账，下次签到/自动签到自然重试（「直到领取成功」）；
   *   · 401 = 凭证失效，整体失败（不落台账，也不对每条任务各撞一次 401）。
   * 串行探测（与签到同一条防风控口径）。实际入账分值以响应 popup.points 为准，
   * 取不到按名义值 3000 兜底（仅用于界面展示与流水摘要）。
   */
  async claimOnboarding(account, secrets) {
    const c = this.cfg();
    const meta = (account && account.meta) || {};
    const ledger = meta.onboardingGrants && typeof meta.onboardingGrants === "object" ? meta.onboardingGrants : {};
    const tasks = [
      { key: "desktop_login_grant", title: "首次电脑端登录奖励", path: c.grantUrl, headers: raccoonWebHeaders(c, account, secrets) },
      { key: "mobile_login_grant", title: "首次手机端登录奖励", path: c.mobileGrantUrl, headers: raccoonMobileHeaders(c, account, secrets) },
    ];
    const now = Date.now();
    const settled = {};
    const results = [];
    let claimed = 0, already = 0, failed = 0, claimedPoints = 0;
    for (const t of tasks) {
      if (Number(ledger[t.key]) > 0) continue;
      const r = await httpJson(t.path, { method: "POST", headers: t.headers, body: "{}" }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
      if (r.status === 401) return { ok: false, message: "凭证失效，请重新登录" };
      const code = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
      if (!r.ok || !r.data || (code !== 0 && code !== 200)) {
        failed++;
        results.push({ key: t.key, title: t.title, ok: false, error: (r.data && r.data.message) || r.message || `HTTP ${r.status}` });
        continue;
      }
      const granted = !!(r.data.data && r.data.data.granted);
      const points = granted ? Number(r.data.data.popup && r.data.data.popup.points) || 3000 : 0;
      settled[t.key] = now;
      claimed++;
      claimedPoints += points;
      if (!granted) already++; // granted=false = 此前已发放，本轮幂等落定（不再入账）
      results.push({ key: t.key, title: t.title, ok: true, already: !granted, points });
    }
    return { ok: failed === 0, settled, results, claimed, already, failed, claimedPoints };
  },

  /** 加油包领取：raccoon 加油包为付费购买（无免费"领取"动作），不支持 → 返回不可用提示 */
  async trial() {
    return { ok: false, message: "小浣熊加油包为付费购买，无免费领取动作" };
  },

  /** Token 刷新：POST /auth/v1/refresh，body 仅 {refresh_token}（会话1 §1.3）。
   *  与桌面端共用 ~/.box-agent/config/auth.json：刷前以文件里的最新 refresh_token 为准
   *  （桌面端可能刚刷过并旋转，用号池快照里的旧值会吃 401 —— 掉登录根因），
   *  刷新成功后原子写回，让两边始终持同一份凭据；文件归属校验不过则绝不碰文件。
   *
   *  refresh_token 是**单副本、用后轮换作废**的凭据，于是"谁手里的是旧值"这件事必然发生
   *  （同机是与桌面端抢，跨机是与同步过去的另一台抢）。被拒后按三级兜底依次尝试，
   *  全都不成立才判失效：
   *   ① 本机共用文件：重读 auth.json，值变了就用新值再试（同机并发刷新竞态）；
   *   ② 跨机号池：拉一次远端号池取另一台刚轮换出来的凭据——新 refresh 就用它重试；
   *      对端 refresh 与手里这份相同但 access 还没过期，则直接采用（省一次刷新与一次轮换，
   *      避免两台机器互相把对方轮换掉）；
   *   ③ access 双保险：refresh 被拒但当前 access 仍在线（userInfo 验通）就不判失效。
   *  成功刷新后触发一次去抖回传（poolsync.pushSoon）：不推的话对端手里的 refresh 立刻作废，
   *  下次同步之前它都是"需重新登录"。 */
  async refreshToken(account, secrets) {
    const c = this.cfg();
    const uid = account && account.uid;
    const own0 = raccoonAuth.ownedTokens(uid, secrets && secrets.refreshToken);
    let refreshToken = (own0 && own0.refreshToken) || (secrets && secrets.refreshToken) || "";
    if (!refreshToken) return { ok: false, message: "无 refreshToken，请重新登录或粘贴" };
    const headers = raccoonRefreshHeaders(c, account);
    let pulledRemote = false; // 跨机兜底只做一次（重试预算有限，也避免反复打 WebDAV）
    let triedPull = false;    // 是否已经试过拉远端（供失败文案区分「试过没取到」与「压根没试成」）
    let rejectCode = 0;       // 401 / 200822，用于失败文案分流

    for (let attempt = 0; attempt < 3; attempt++) {
      const body = JSON.stringify({ refresh_token: refreshToken });
      const r = await httpJson(c.refreshUrl, { method: "POST", headers, body }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
      const d = (r.data && (r.data.data || r.data)) || null;
      const token = d && (d.access_token || d.accessToken || d.token);
      if (r.ok && token) {
        // 服务端旋转 refresh 就覆盖，不返回则保留旧的（会话1 §1.3；协议支持旋转但不强制）
        const nextRefresh = d.refresh_token || d.refreshToken ? String(d.refresh_token || d.refreshToken) : refreshToken;
        // 回写共用文件（仅当文件确属本号）：桌面端下次刷新读到新值，不再拿旧 refresh 撞 401
        const own = raccoonAuth.ownedTokens(uid, nextRefresh);
        if (own) raccoonAuth.writeTokens({ accessToken: String(token), refreshToken: nextRefresh });
        // 本轮凭据已轮换，对端手里那份作废：就近回传一次，别让它一路跌到"需重新登录"
        try { require("./poolsync.cjs").pushSoon(); } catch { /* 回传是尽力而为 */ }
        const sidChanged = noteRaccoonSid(account, String(token));
        return { ok: true, token: String(token), refreshToken: nextRefresh, sidChanged };
      }
      const rejected = r.status === 401 || (r.status === 400 && Number(r.data && r.data.code) === 200822);
      if (!rejected) return { ok: false, message: (d && (d.message || d.msg)) || r.message || `刷新失败 HTTP ${r.status}` };
      rejectCode = Number(r.data && r.data.code) === 200822 ? 200822 : 401;

      // ① 本机共用文件：同机并发刷新可能刚把它换掉
      const own = raccoonAuth.ownedTokens(uid, refreshToken);
      const latest = (own && own.refreshToken) || "";
      if (latest && latest !== refreshToken) {
        refreshToken = latest;
        continue; // 值变了，再试一次
      }

      // ② 跨机号池：另一台设备可能刚轮换掉这份
      if (!pulledRemote && !triedPull) {
        triedPull = true;
        const got = await pullRaccoonCreds(account);
        pulledRemote = !!got.pulled; // 只有真拉成了，失败文案才能说「已尝试过」
        if (got.refreshToken && got.refreshToken !== refreshToken) {
          refreshToken = got.refreshToken;
          continue; // 取到对端的新 refresh，再试一次
        }
        // 对端 refresh 与手里这份相同（它也没换过）：但它的 access 还没过期就直接用——
        // 两台机器各刷一次只会互相作废，能省掉的轮换就省掉
        if (got.token && got.token !== (secrets && secrets.token) && !raccoonAccessExpired(got.token)) {
          return { ok: true, token: got.token, refreshToken: got.refreshToken || refreshToken, adopted: true };
        }
      }

      // ③ 双保险容错：如果当前 access_token 依然有效（未过期且 user_info 正常），绝不误判为 expired！
      if (secrets && secrets.token) {
        const u = await this.userInfo(secrets.token, account).catch(() => null);
        if (u && u.uid && String(u.uid) === String(uid)) {
          // 当前 access_token 仍然在线，仅 refresh_token 存在单侧冲突，继续保持 online 态
          return { ok: true, token: secrets.token, refreshToken };
        }
      }
      return { ok: false, expired: true, message: `登录态已过期，请重新登录${raccoonRefreshFailHint(rejectCode, pulledRemote)}` };
    }
    return { ok: false, expired: true, message: `登录态已过期（重试后仍被服务端拒绝），请重新登录${raccoonRefreshFailHint(rejectCode, pulledRemote)}` };
  },

  /** 用户信息（导入后补全 uid/昵称）：GET /auth/v1/user_info（会话4 §6）。
   *  兼容单参 userInfo(token)（discovery 签名）与双参 userInfo(token, account)（OAuth 上下文） */
  async userInfo(token, account) {
    const c = this.cfg();
    const acc = account || {};
    const headers = raccoonWebHeaders(c, acc, { token });
    const r = await httpJson(c.userInfoUrl, { method: "GET", headers }).catch(() => ({ ok: false, status: 0, data: null }));
    const d = r.data && (r.data.data || r.data);
    if (r.ok && d) {
      return {
        uid: String(d.id || d.user_id || d.uid || ""),
        name: String(d.name || d.nickname || d.user_name || ""),
      };
    }
    // 接口不可用时本地解码兜底：小浣熊 JWT 顶层的 sub 才是账号 ID（iss 是签发方常量、sid 是会话 ID），
    // util.jwtDecode 读不出，必须用 raccoon 自己的口径（tokenUid 的 sub 链，与 discovery.scanRaccoon
    // 完全一致），否则 uid 恒空、或与 OAuth 登录落库的口径不一致导致号池去重失效
    return { uid: raccoonAuth.tokenUid(token), name: "" };
  },
};

// ===== LobsterAI（网易有道龙虾，渠道 id: lobster） =====// 协议事实（2026-10-05 本机实测，见 docs/lobster-反代）：
//   · 鉴权 = Bearer JWT（OAuth 授权码换发；回环回调 http://127.0.0.1:<port>/auth/callback）
//   · 对话 = 原生 OpenAI Chat Completions，但**上游只接受 stream=true**（非流式实测 500）
//   · 业务错误可能藏在 HTTP 200 的 SSE 流里（event:error 帧）→ 必须窥探首块
//   · 签到 = client-activities 三段式（slot → context → actions/check_in），活动按 clientVersion 门禁
//   · 积分 = /api/user/profile-summary 的 totalCreditsRemaining（/api/user/quota 不含活动积分）

const LOBSTER_UA_FALLBACK = "2026.9.23";
// 版本号缓存：签到活动按 clientVersion 下发，旧版本号会拿到 slotState=empty（实测 0.1.0 被隐藏）。
// 1h TTL，失败 10min 后重试（同口径）
let lobsterVersionCache = { val: "", at: 0, failedAt: 0 };

/**
 * MiniMax 系模型的思考链归一：把 content 里的 `<think>…</think>` 抽成 reasoning_content。
 *
 * 实测三例对照（2026-10-05，同一 prompt「说：正常」）：
 *   · MiniMax-M3      → 思考链**混在 content**（`<think>The user just said…`），无 reasoning_content 字段
 *   · glm-5.3-flash   → 独立 `reasoning_content` 字段（1144 字符）
 *   · deepseek-v4-pro → 独立 `reasoning_content` 字段（542 字符）
 *
 * 通用层 server.cjs 只认 `reasoning_content`（server.cjs L435），若不归一，MiniMax 的思考链
 * 会被当正文原样透传（用户看到 "<think>The user simply…"）。
 *
 * 流式注意：标签可能被切成多帧（`<thi` + `nk>`），故用**跨帧状态机**。
 * 状态随 chat() 一次调用创建、调用内共享（见 createThinkSplitter 的用法）。
 */
function createThinkSplitter() {
  let inThink = false;
  let pending = ""; // 可能是半个标签的尾巴（如 "<thi"），留到下一帧判定
  const OPEN = "<think>";
  const CLOSE = "</think>";

  /** 取 s 末尾与 tag 开头匹配的最长前缀长度（把半个标签留到下一帧再判） */
  const tagPrefixLen = (s, tag) => {
    for (let n = Math.min(s.length, tag.length - 1); n > 0; n--) {
      if (s.endsWith(tag.slice(0, n))) return n;
    }
    return 0;
  };

  /** 喂入一段 content，返回 { reasoning, content }（两者都可能为空串）。
   *  注意：疑似半个标签的尾巴会被**推迟到下一帧**才计入 reasoning（可能不是标签），
   *  因此调用方必须按帧累积 reasoning，不能只看最后一帧。 */
  return function split(content) {
    if (typeof content !== "string" || !content) return { reasoning: "", content: "" };
    let buf = pending + content;
    pending = "";
    let reasoning = "";
    let out = "";
    for (;;) {
      if (!inThink) {
        const i = buf.indexOf(OPEN);
        if (i >= 0) {
          out += buf.slice(0, i);
          buf = buf.slice(i + OPEN.length);
          inThink = true;
          continue;
        }
        const keep = tagPrefixLen(buf, OPEN);
        if (keep > 0) {
          out += buf.slice(0, buf.length - keep);
          pending = buf.slice(buf.length - keep);
        } else {
          out += buf;
        }
        break;
      }
      const j = buf.indexOf(CLOSE);
      if (j >= 0) {
        reasoning += buf.slice(0, j);
        buf = buf.slice(j + CLOSE.length);
        inThink = false;
        continue;
      }
      const keep = tagPrefixLen(buf, CLOSE);
      if (keep > 0) {
        reasoning += buf.slice(0, buf.length - keep);
        pending = buf.slice(buf.length - keep);
      } else {
        reasoning += buf;
      }
      break;
    }
    return { reasoning, content: out };
  };
}

/**
 * 把一个 delta 按 <think> 归一：返回 { reasoning, rest }。
 * rest 是改写后的 delta（content 可能被清空/截短）；reasoning 非空时由调用方
 * 挂成独立的 reasoning_content 增量发给通用层。
 * 快路径：既无 <think 也不在 think 段内时原样返回，零开销。
 */
function splitThinkDelta(split, d) {
  const content = d && d.content;
  if (typeof content !== "string" || !content) return { reasoning: "", rest: d };
  if (!content.includes("<think") && !content.includes("</think")) {
    // 不含标签：若上次留下半截标签（pending），仍需喂进去才能判出来
    const r = split(content);
    if (!r.reasoning && r.content === content) return { reasoning: "", rest: d };
    const rest = { ...d };
    if (r.content) rest.content = r.content;
    else delete rest.content;
    return { reasoning: r.reasoning, rest };
  }
  const r = split(content);
  const rest = { ...d };
  if (r.content) rest.content = r.content;
  else delete rest.content;
  return { reasoning: r.reasoning, rest };
}

// ===== ModelScope（魔搭 · 阿里）：官方 OpenAI 兼容 + 魔粒每日任务 =====
// 与其它渠道的本质差异：这是**官方公开 API**（非逆向），对话面零签名零客户端依赖；
// 但「魔粒」任务面在 www.modelscope.cn 的 openapi 上，鉴权是三头同发 + 浏览器上下文，
// 且点赞是有副作用的公开动作（PUT 星标），故 checkin 的动作面与状态面严格分离：
//   checkinStatus = 纯只读（读 earn/rules 与 balance，不产生任何写入）
//   checkin       = 会话触碰（保 daily_active）+ 按剩余额度点赞（幂等：读 today_used 决定次数）
const modelscope = {
  id: "modelscope",

  cfg() {
    return rules.get("headers.json").modelscope;
  },

  /** 魔搭的「未绑定阿里云账号 / 未实名」门槛**不是账号失效**：2026-11-13 实测同一个门槛
   *  以 HTTP 401 返回（`Please bind your Alibaba Cloud account before use.`），
   *  交给通用分类器会被判成 relogin（401）→ 号池把好号标「凭证失效」、文案还引导用户重新登录，
   *  而正确动作是去魔搭账号设置里绑云/实名。
   *  但门槛是**账号级**的（同一台机器上另一个已绑云的号照常能推理，2026-11-13 实测：
   *  魔搭 35c6fd 连续 200，同渠道的魔搭 9ecd07 一直是这条 401）——所以仍然要换号，
   *  只是不能按「凭证失效」处置，文案也不能带上游那句 HTTP 401。
   *  ⚠ 锚点必须专有：只认这两句上游原文，不能靠「有 401/403 就跳」。
   *  e.accountGate：server.cjs 的 attemptChat 已识别过并改写过（避免走 401 刷新链路），
   *  此时状态码已被改成 502、正文仍是上游原文，故也要认这个标记。 */
  classifyError(e) {
    if (!e) return null;
    const s = String(e.body || e.message || "");
    const looksGate = /bind your Alibaba Cloud account|real-name|realname|绑定阿里云|实名/i.test(s);
    const statusGate = e.status === 401 || e.status === 403;
    if (!looksGate || (!e.accountGate && !statusGate)) return null;
    const realName = /real-name|realname|实名/i.test(s);
    return {
      kind: "account_gate",
      switchable: true,
      // 回给客户端的**不能**是 401/403：客户端（DSH 的 pi-ai 分类器）按状态码或正文里的
      // 「401/403」判 AUTH，就会把「这个号没绑阿里云」显示成「API 密钥无效」，把用户
      // 送去查网关 Key——而 Key 完全正常。502 = 上游此刻对这个账号不可用，语义也成立。
      status: 502,
      message: realName
        ? "该魔搭账号绑定的阿里云账号未完成实名认证，无法调用推理。请到 https://www.modelscope.cn/my/accountsettings 完成实名后重试。"
        : "该魔搭账号尚未绑定阿里云账号，无法调用推理。请到 https://www.modelscope.cn/my/accountsettings 绑定后再试。",
    };
  },

  /** 对话头：官方网关只认 Bearer（实测三头对 api-inference 非必需，但带上无害且与站点一致） */
  chatHeaders(token) {
    const c = this.cfg();
    return {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "text/event-stream, application/json",
    };
  },

  /** 魔粒控制面头：**三头同发 + 浏览器上下文**——缺 UA/Origin/Referer 会被风控中间件
   *  静默忽略（实测：只带 Authorization 时 earn/rules 返回空/异常，补齐后才稳定 200） */
  apiHeaders(token, refererPath) {
    const c = this.cfg();
    const base = String(c.apiBase || "https://www.modelscope.cn").replace(/\/+$/, "");
    return {
      authorization: `Bearer ${token}`,
      "OpenAPI-Token": token,
      "X-Modelfun-Token": token,
      "content-type": "application/json",
      accept: "application/json, text/plain, */*",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      "user-agent": c.userAgent || "Mozilla/5.0",
      origin: base,
      referer: `${base}${refererPath || c.refererPath || "/my/overview"}`,
    };
  },

  /** Cookie 头（/api/v1 族专用）。
   *
   *  为什么有这个：魔搭端点分两族且**严格互斥**（实测确立，见 rules.cjs 注释）：
   *    「OAuth 可用族」推理 /v1/chat + 魔粒 /openapi/v1/*
   *    「仅 Cookie/ms- 可用族」点赞 /api/v1/mcpServers/* + 令牌管理 /api/v1/users/tokens*
   *  且 ms- 令牌虽能点赞却不触发 daily_active（实测注释：
   *  只有 Web 会话（Cookie）活动才触发日活奖励）⇒ **Cookie 是唯一两全的凭据**。 */
  cookieHeaderOf(secrets) {
    const meta = (secrets && (secrets.meta || secrets.accountMeta)) || {};
    return String(meta[this.cfg().cookieMetaKey] || "").trim();
  },

  /** 星标族头（点赞/列目标共用）：有 Cookie 用 Cookie，否则退 ms- 令牌 */
  starHeaders(secrets, refererPath) {
    const c = this.cfg();
    const base = String(c.apiBase || "https://www.modelscope.cn").replace(/\/+$/, "");
    const cookie = this.cookieHeaderOf(secrets);
    const ua = c.userAgent || "Mozilla/5.0";
    const common = {
      "content-type": "application/json",
      accept: "application/json, text/plain, */*",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      "user-agent": ua,
      origin: base,
      referer: `${base}${refererPath || c.refererPath || "/my/overview"}`,
    };
    if (cookie) return { cookie, ...common };
    // 回退：ms- 令牌（OAuth 令牌在此族会 401，故不尝试）
    const token = String((secrets && secrets.token) || "");
    return { authorization: `Bearer ${token}`, "OpenAPI-Token": token, "X-Modelfun-Token": token, ...common };
  },

  /** 是否有可用于星标族的凭据（Cookie 或 ms- 令牌；OAuth 令牌不算） */
  hasStarCredential(secrets) {
    if (this.cookieHeaderOf(secrets)) return true;
    const tk = String((secrets && secrets.token) || "");
    return !!tk && !tk.startsWith(String(this.cfg().oauthTokenPrefix || "ms_oauth"));
  },

  /** Web 会话触碰（触发 daily_active）。
   *
   *  daily_active 即「注册并登陆，每日登录即可获取」——HAR 抓包确认前端每次页面加载
   *  都会调 /api/v1/users/login/info，故必须**真的走 Web 请求**才算登录事件；纯 OpenAPI
   *  （Bearer）调用不计入日活（实测记录）。
   *
   *  返回 { ok, touched, dead }：dead=true 表示 Cookie 已失效（供上层提示重新授权）。 */
  async webTouch(secrets) {
    const c = this.cfg();
    const base = String(c.apiBase || "https://www.modelscope.cn").replace(/\/+$/, "");
    const cookie = this.cookieHeaderOf(secrets);
    if (!cookie) return { ok: false, touched: 0, dead: false, message: "无 Web 会话 Cookie" };
    const ua = c.userAgent || "Mozilla/5.0";
    const htmlHeaders = {
      cookie,
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      "user-agent": ua,
      referer: `${base}/`,
    };
    let touched = 0;
    let dead = false;
    const deadRe = new RegExp(c.cookieDeadRe || "not logged in", "i");
    // ① Web 页面触碰（触发 Web 端活跃埋点中间件）
    for (const p of (c.cookieTouchPaths || ["/my/overview", "/"])) {
      const r = await httpJson(`${base}${p}`, { method: "GET", headers: htmlHeaders }).catch(() => ({ ok: false, status: 0 }));
      if (r.status === 401 || r.status === 403) dead = true;
      if (r.ok) touched++;
    }
    // ② 登录事件端点（daily_active 的关键——HAR 抓包确认前端必调）
    const jsonHeaders = { ...htmlHeaders, accept: "application/json, text/plain, */*" };
    for (const p of (c.cookieLoginEventPaths || [])) {
      const r = await httpJson(`${base}${p}`, { method: "GET", headers: jsonHeaders }).catch(() => ({ ok: false, status: 0, data: null }));
      if (r.status === 401 || r.status === 403) dead = true;
      if (deadRe.test(JSON.stringify((r && r.data) || ""))) dead = true;
      if (r.ok) touched++;
    }
    // ③ OpenAPI 轻量端点（魔粒系统激活，Cookie 同样可调）
    for (const p of (c.cookieOpenapiPaths || [])) {
      const r = await httpJson(`${base}${p}`, { method: "GET", headers: jsonHeaders }).catch(() => ({ ok: false }));
      if (r.ok) touched++;
    }
    return { ok: touched > 0 && !dead, touched, dead };
  },

  models() {
    return unionIds([...catalogMap("modelscope").values()].map((m) => String(m.id)), []);
  },

  /** 模型名归一：魔搭模型 id 形如 `deepseek-ai/DeepSeek-V4.1-Flash`（含斜杠，大小写敏感）。
   *  容忍：小写/下划线变体、以及「去掉 owner 前缀」的简写（用户可能只写 DeepSeek-V4.1-Flash） */
  mapModel(model) {
    const m = String(model || "");
    if (!m) return m;
    const catalog = catalogMap("modelscope");
    if (catalog.has(m.toLowerCase())) return catalog.get(m.toLowerCase()).id;
    const norm = m.toLowerCase().replace(/_/g, "-");
    for (const [k, v] of catalog) {
      if (k.replace(/_/g, "-") === norm) return String(v.id);
    }
    // 简写回退：`GLM-5.3-Flash` → `zhipuai/glm-5.3-flash`
    for (const [k, v] of catalog) {
      const tail = k.split("/").pop();
      if (tail === norm || tail.replace(/_/g, "-") === norm) return String(v.id);
    }
    return m;
  },

  /** 请求体改写：官方网关是标准 OpenAI 兼容，需要处理两件事：
   *  ① max_completion_tokens → max_tokens 翻译；
   *  ② **流式必须显式请求 usage**——实测：不带 stream_options.include_usage 时，
   *     上游每个 delta 帧都带 `usage:{prompt_tokens:0,completion_tokens:0,total_tokens:0}`
   *     占位且**不发最终真实帧**，网关侧 token 统计恒为 0；带上后最后一帧
   *     （choices:[] + 真实 usage）才会出现。 */
  rewriteBody(model, body, account) {
    const out = { ...(body || {}) };
    out.model = this.mapModel(model || out.model);
    if (out.max_completion_tokens != null && out.max_tokens == null) {
      out.max_tokens = Number(out.max_completion_tokens) || 4096;
    }
    delete out.max_completion_tokens;
    if (out.stream === true) {
      out.stream_options = { ...(out.stream_options || {}), include_usage: true };
    }
    // prompt_cache_key（与其它渠道同款）：账号段硬隔离，跨账号绝不复用同一键。
    // ⚠ 只注入 prompt_cache_key，**不注入 conversation_id**——后者是 WB/raccoon 的厂商私有字段，
    //   对严格的 OpenAI 兼容端点有 400 风险；会话段改用前 3 条消息的稳定指纹（同样满足
    //   「同一会话多轮键稳定」，且不向该端点引入未知字段）。
    //
    // ⚠ 实测结论（2026-10-06，真实账号直连上游）：**魔搭上游不提供前缀缓存**。
    //   · 上游 usage 只有 3 个键：prompt_tokens / completion_tokens / total_tokens，
    //     **完全没有 prompt_tokens_details.cached_tokens**（流式与非流式一致）。
    //   · 带 8KB 长前缀连发 4 次：prompt_tokens 恒为 3345，**无任何折扣**。
    //   · 带上 prompt_cache_key 再连发 4 次：token 数同样不变，HTTP 全 200（**字段被安全忽略，不报 400**）。
    //   ⇒ 本渠道历史记录 cache_read_tokens 全为 0 是**上游不提供该字段**，不是我们记账缺失，
    //     也不是「缓存未命中」。（对照：同机 zcode 95.0% / workbuddy_ai 82.7% / workbuddy 62.7%，
    //     那些渠道的上游确实给缓存字段。）
    //   既然如此为何仍注入？**为与其它渠道保持一致的行为**，且上游若日后启用缓存即自动受益；
    //   代价为零（实测不会引发 400）。
    if (!out.prompt_cache_key) {
      out.prompt_cache_key = util.promptCacheKey((account && account.uid) || "", util.stableConvId(out.messages));
    }
    return out;
  },

  /** 拉取模型目录：GET /v1/models（需 Bearer）。⚠ 清单是「按热度精选」而非全集
   *  （实测 35 个；GLM-5.3-Flash 不在清单内但直调 200）——故清单只用于展示，
   *  不用于可用性判定。返回 {ok, models:[{id,name,...}]} */
  async fetchModels(account, secrets) {
    const c = this.cfg();
    const r = await httpJson(c.modelsUrl, { method: "GET", headers: this.chatHeaders(secrets.token) })
      .catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { ok: false, authError: true, message: "凭证失效，请重新登录" };
    if (!r.ok || !r.data) return { ok: false, message: `模型目录拉取失败：HTTP ${r.status}${r.message ? " " + r.message : ""}` };
    const list = Array.isArray(r.data.data) ? r.data.data : [];
    const models = [];
    for (const raw of list) {
      const id = raw && (raw.id || raw.modelId);
      if (typeof id !== "string" || !id) continue;
      models.push({
        id,
        name: String((raw && (raw.name || raw.modelName)) || id),
        rate: null, // 魔粒按 tier 计费，非倍率制；不编造 rate
        capabilities: { images: true, reasoning: true, tools: true },
        contextLength: tokenLimit(raw && (raw.contextLength || raw.contextWindow)),
        maxOutputTokens: tokenLimit(raw && (raw.maxOutputTokens || raw.max_output_tokens)),
      });
    }
    if (!models.length) return { ok: false, message: "模型目录为空" };
    return { ok: true, models };
  },

  /** 对话：官方 OpenAI 兼容直通（上游原生支持 stream/tool_calls/reasoning_content，
   *  无需像龙虾那样做思考链归一——实测 reasoning_content 是独立字段） */
  async chat({ account, secrets, model, body, emit }) {
    const c = this.cfg();
    const payload = JSON.stringify(this.rewriteBody(model, body, account));
    const headers = this.chatHeaders(secrets.token);
    let resp, cancelTimer;
    try {
      ({ resp, cancelTimer } = await fetchStream(c.chatUrl, { method: "POST", headers, body: payload, firstByteMs: firstByteBudgetMs(payload) }));
    } catch (e) {
      // 非 2xx 由 fetchStream 抛出（形如「上游 HTTP 403：{...错误体...}」）。
      // 魔搭的前置门槛有两种**账号侧可自行修复**的条件，必须给出可操作指引而非通用 502：
      //   ① 未绑定阿里云账号   → "Please bind your Alibaba Cloud account before use."
      //   ② 已绑定但未实名认证 → "real-name verified"（2026-10-06 双账号实测发现）
      // ⚠ 状态码不是稳定的 403：2026-11-13 实测同一个「未绑云」门槛改为回 **401**
      //   （`上游 HTTP 401：{"error":{"message":"Please bind your Alibaba Cloud account before use."}}`）。
      //   只认 403 的旧判据于是漏掉这条，落到通用分类器被判成 relogin（凭证失效）——
      //   既给了错误的「请重新登录」指引，客户端还会因为正文里带 401 而显示「API 密钥无效」。
      //   故两个门槛一律 40[13] 通吃；其余 4xx/5xx 原样上抛交由通用分类器处理。
      const text = String((e && e.message) || "");
      if (/HTTP 40[13]/.test(text) && /real-name|realname|实名/i.test(text)) {
        emit({
          type: "error", status: 403, code: 403,
          message: "该魔搭账号绑定的阿里云账号未完成实名认证，无法调用推理。请到 https://www.modelscope.cn/my/accountsettings 完成实名后重试。",
        });
        return { status: 403, planLimit: false, needRealName: true };
      }
      if (/HTTP 40[13]/.test(text) && /bind your Alibaba Cloud account|绑定阿里云/i.test(text)) {
        emit({
          type: "error", status: 403, code: 403,
          message: "该魔搭账号尚未绑定阿里云账号，无法调用推理。请到 https://www.modelscope.cn/my/accountsettings 绑定后再试。",
        });
        return { status: 403, planLimit: false, needBind: true };
      }
      throw e;
    }
    const result = { status: 200, planLimit: false };

    // ⚠ 非流式响应必须单独处理（2026-10-06 实测踩坑）：
    //   魔搭对 stream:false 返回**单个 application/json 对象**（不是 SSE），内容在
    //   choices[0].message.content。若直接交给 pumpSse，SseScanner 只认 `data:` 行，
    //   整个响应会解析出 **0 帧** → 客户端拿到空回复（连 finish 都没有、usage 为 0），
    //   酷似「模型没回答」。这正是 DSH 默认非流式时必现的空响应缺陷。
    //   （先前误判为「delta 空壳顶掉 message」——那层判断本身没错，但它落在一条永远不会
    //     执行到的路径上，因为整个响应根本没进帧处理逻辑。）
    const ctype = String((resp.headers && resp.headers.get && resp.headers.get("content-type")) || "");
    const looksSse = /text\/event-stream/i.test(ctype);
    if (!looksSse) {
      const bodyText = await resp.text().catch(() => "");
      cancelTimer();
      const data = parseJson(bodyText);
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        emit({ type: "error", status: 502, message: "上游返回了无法解析的响应体" });
        return result;
      }
      const errObj = data.error || null;
      if (errObj) {
        const msg = String(errObj.message || errObj.code || "上游错误");
        const isQuota = /insufficient|quota|balance|魔粒|余额|exceeded/i.test(msg);
        if (isQuota) result.planLimit = true;
        emit({ type: "error", status: isQuota ? 402 : 502, code: errObj.code || 0, message: msg });
        return result;
      }
      const choice = Array.isArray(data.choices) && data.choices[0];
      if (choice) {
        // 非流式优先取 message（真身）；delta 只是伴随的空壳
        const pick = (choice.message && typeof choice.message === "object") ? choice.message : choice.delta;
        if (pick && typeof pick === "object") {
          const clean = {};
          for (const [k, v] of Object.entries(pick)) {
            if (v === null) continue;
            clean[k] = v;
          }
          // 空串 content 也要发：下游据此区分「有响应但内容为空」与「上游无响应」
          if (Object.keys(clean).length) emit({ type: "delta", delta: clean });
        }
        emit({ type: "finish", reason: choice.finish_reason || "stop" });
      }
      if (data.usage) {
        const u = data.usage;
        const pt = Number(u.prompt_tokens ?? u.input_tokens) || 0;
        const ct = Number(u.completion_tokens ?? u.output_tokens) || 0;
        const tt = Number(u.total_tokens) || 0;
        if (pt || ct || tt) emit({ type: "usage", usage: { ...u, prompt_tokens: pt, completion_tokens: ct, total_tokens: tt || pt + ct } });
      }
      return result;
    }

    let settled = false;
    try {
      await pumpSse(resp, (event, raw) => {
        if (!settled) {
          settled = true;
          cancelTimer();
        }
        if (event === "error") {
          const d = parseJson(raw);
          const msg = String((d && (d.message || (d.error && d.error.message))) || raw || "上游返回错误帧").slice(0, 300);
          const isQuota = /insufficient|quota|balance|魔粒|余额|欠费|exceeded/i.test(msg);
          if (isQuota) result.planLimit = true;
          emit({ type: "error", status: isQuota ? 402 : 502, code: (d && d.code) || 0, message: msg });
          return;
        }
        if (raw === "[DONE]") {
          emit({ type: "finish", reason: "" });
          return;
        }
        const data = parseJson(raw);
        // 非对象帧守卫（本仓库既有约定：null/数组/裸标量一律丢弃，防 TypeError 中断整条流）
        if (!data || typeof data !== "object" || Array.isArray(data)) return;
        const errObj = data.error || null;
        if (errObj) {
          const msg = String(errObj.message || errObj.code || "上游错误");
          const isQuota = /insufficient|quota|balance|魔粒|余额|exceeded/i.test(msg);
          if (isQuota) result.planLimit = true;
          // 实名认证门槛（实测：绑定阿里云账号但未实名 → 403，错误信息含 real-name verified）：
          // 这是**账号侧可自行修复**的前置条件，不能混成通用 502——否则用户只看到「上游错误」，
          // 不知道要去 accountsettings 做实名。故单独归类为 403 并把可操作指引带进 message。
          const isRealName = /real-name|realname|实名/i.test(msg);
          if (isRealName) {
            emit({
              type: "error", status: 403, code: errObj.code || 0,
              message: "该魔搭账号绑定的阿里云账号未完成实名认证，无法调用推理。请到 https://www.modelscope.cn/my/accountsettings 完成实名后重试。",
            });
            return;
          }
          emit({ type: "error", status: isQuota ? 402 : 502, code: errObj.code || 0, message: msg });
          return;
        }
        const choice = Array.isArray(data.choices) && data.choices[0];
        if (choice) {
          // ⚠ 非流式响应同时带 delta 与 message（2026-10-06 实测）：
          //   delta   = {role:null, content:"", tool_calls:null, …}   ← 空壳
          //   message = {role:"assistant", content:"正常", …}          ← 真实内容
          // 旧写法 `choice.delta || choice.message` 取到 truthy 的空壳 delta、丢弃真实内容 →
          // 非流式客户端拿到空回复（finish_reason:stop、usage 极小，酷似「模型没回答」）。
          // 改为优先取真正带内容的一方。
          const carries = (o) => !!(o && (
            (typeof o.content === "string" && o.content !== "")
            || (typeof o.reasoning_content === "string" && o.reasoning_content !== "")
            || (Array.isArray(o.tool_calls) && o.tool_calls.length)
            || (Array.isArray(o.function_calls) && o.function_calls.length)
          ));
          const dRaw = choice.delta;
          const mRaw = choice.message;
          const d = carries(dRaw) ? dRaw : (carries(mRaw) ? mRaw : (dRaw || mRaw));
          // 上游 delta 里带一堆 null 占位字段（role:null / tool_calls:null / function_calls:null），
          // 直接透传会让下游 stripEmptyDelta 之外的路径收到无意义空壳；这里剥掉纯 null 字段
          if (d) {
            const clean = {};
            for (const [k, v] of Object.entries(d)) {
              if (v === null) continue;
              if (typeof v === "string" && v === "") {
                // 保留空串 content（[DONE] 前的收尾帧靠它标记结束），丢弃其它空串占位
                if (k !== "content") continue;
              }
              clean[k] = v;
            }
            if (Object.keys(clean).length) emit({ type: "delta", delta: clean });
          }
          if (choice.finish_reason) emit({ type: "finish", reason: choice.finish_reason });
        }
        if (data.usage) {
          // ⚠ 上游每个 delta 帧都带 usage 字段（实测 18/18 帧），但除最后一帧外全是空壳（全 0）。
          // 若无条件 emit，会把真实 usage 之前的一堆 0 推给上层，聚合器最终拿到 0——
          // 表现为「对话完全正常但 token 统计恒为 0」。故只在有真实数值时 emit。
          const u = data.usage;
          const pt = Number(u.prompt_tokens ?? u.input_tokens) || 0;
          const ct = Number(u.completion_tokens ?? u.output_tokens) || 0;
          const tt = Number(u.total_tokens) || 0;
          if (pt || ct || tt) {
            emit({ type: "usage", usage: { ...u, prompt_tokens: pt, completion_tokens: ct, total_tokens: tt || pt + ct } });
          }
        }
      });
    } finally {
      cancelTimer();
    }
    return result;
  },

  /** 魔粒余额：GET /openapi/v1/magicubes/balance → data.total_balance */
  async queryCredits(account, secrets) {
    const r = await this.magicubesGet(secrets, this.cfg().balancePath);
    if (r.authError) return { authError: true };
    if (!r.ok) throw new Error(r.message || "魔粒余额查询失败");
    const d = (r.data && r.data.data) || {};
    const credits = Number(d.total_balance ?? d.available_balance ?? d.balance) || 0;
    return { credits, raw: d };
  },

  /** 魔粒控制面 GET 封装：统一三头 + 错误语义（401/403 → authError，供上层触发重登） */
  async magicubesGet(secrets, path, query) {
    const c = this.cfg();
    const base = String(c.apiBase || "https://www.modelscope.cn").replace(/\/+$/, "");
    const url = `${base}${path}${query ? (path.includes("?") ? "&" : "?") + query : ""}`;
    const r = await httpJson(url, { method: "GET", headers: this.apiHeaders(secrets.token) })
      .catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { ok: false, authError: true, message: "凭证失效，请重新登录" };
    if (!r.ok || !r.data) return { ok: false, message: r.message || `HTTP ${r.status}` };
    // 站点信封：{success:true,data:…}；openapi 直出数据时 data 字段即业务体
    if (r.data.success === false) return { ok: false, message: r.data.message || "上游返回失败" };
    return { ok: true, data: r.data };
  },

  /** 读任务规则表（28 条）：返回原始数组 */
  async fetchEarnRules(secrets) {
    const r = await this.magicubesGet(secrets, this.cfg().earnRulesPath);
    if (!r.ok) return r;
    const list = Array.isArray(r.data && r.data.data) ? r.data.data : [];
    return { ok: true, rules: list };
  },

  /** 读取最近的魔粒发放记录。官网当前使用 type=EARN + page/page_size。 */
  async fetchEarnTransactions(secrets, pageSize) {
    const query = new URLSearchParams({ type: "EARN", page: "1", page_size: String(Number(pageSize) || 20) }).toString();
    const r = await this.magicubesGet(secrets, this.cfg().transactionsPath, query);
    if (!r.ok) return r;
    const d = (r.data && r.data.data) || {};
    const records = Array.isArray(d.records) ? d.records : (Array.isArray(d.list) ? d.list : []);
    return { ok: true, records };
  },

  transactionKey(row) {
    if (!row || typeof row !== "object") return "";
    return String(row.id || row.transaction_id || row.request_id || [row.gmt_created, row.rule_key, row.amount, row.description].join("|"));
  },

  /** 动作后等待上游结算：规则计数、余额、EARN 发放记录任一前进即确认到账。 */
  async waitMagicubeReward(secrets, before, attempts) {
    const max = Math.max(1, Number(attempts) || 4);
    for (let i = 0; i < max; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 1200));
      const [rulesResult, balanceResult, txResult] = await Promise.all([
        this.fetchEarnRules(secrets),
        this.magicubesGet(secrets, this.cfg().balancePath),
        this.fetchEarnTransactions(secrets, 20),
      ]);
      const like = rulesResult.ok ? this.ruleOf(rulesResult.rules, this.cfg().ruleLike) : null;
      const used = Number(like && like.today_used) || 0;
      const balance = Number(balanceResult.ok && balanceResult.data && balanceResult.data.data && balanceResult.data.data.total_balance) || 0;
      // before.transactionKeys 为 null = 基线那次拉取失败：不能把「全量记录」当增量，
      // 否则第一轮轮询会把历史 EARN 记录整体误判成新到账（宁可少一个信号，不可假确认）
      const newTransactions = txResult.ok && before.transactionKeys
        ? txResult.records.filter((row) => !before.transactionKeys.has(this.transactionKey(row)))
        : [];
      if (used > before.likeUsed || balance > before.balance || newTransactions.length) {
        return { confirmed: true, used, balance, newTransactions };
      }
    }
    return { confirmed: false, used: before.likeUsed, balance: before.balance, newTransactions: [] };
  },

  /** 从规则表里取某个 rule_key */
  ruleOf(rules, key) {
    return (rules || []).find((x) => String(x && x.rule_key) === String(key)) || null;
  },

  /** 签到状态（**纯只读，零副作用**）：报告每日任务的领取情况与点赞剩余额度。
   *  返回结构对齐其它渠道：{ok, checkedIn, already, reward, message}，
   *  额外带 detail 供号池页展示「200 登录 / 50 绑云 / 40 点赞」的分解。 */
  async checkinStatus(account, secrets) {
    try {
      const c = this.cfg();
      const rr = await this.fetchEarnRules(secrets);
      if (rr.authError) return { ok: false, message: "凭证失效，请重新登录" };
      if (!rr.ok) return { ok: false, message: rr.message || "任务规则查询失败" };
      const rules = rr.rules;
      const daily = this.ruleOf(rules, c.ruleDailyActive);
      const bind = this.ruleOf(rules, c.ruleAliyunBind);
      const like = this.ruleOf(rules, c.ruleLike);
      const likeCap = Number(like && like.daily_cap) || 0;
      const likeUsed = Number(like && like.today_used) || 0;
      const likeRemain = Math.max(likeCap - likeUsed, 0);
      const likeAmount = Number(like && like.amount) || 2;
      // 「已签到」判定：两条每日任务都已领取（daily_cap=1 时 today_remain=0）
      const dailyDone = !!daily && Number(daily.today_remain) === 0 && Number(daily.today_used) > 0;
      const bindDone = !!bind && Number(bind.today_remain) === 0 && Number(bind.today_used) > 0;
      const checkedIn = dailyDone;
      const reward = (Number(daily && daily.amount) || 0) + (Number(bind && bind.amount) || 0);
      const parts = [];
      parts.push(dailyDone ? `登录奖励 ${Number(daily.amount) || 200} 已领` : `登录奖励 ${Number(daily && daily.amount) || 200} 待领`);
      parts.push(bindDone ? `绑云奖励 ${Number(bind && bind.amount) || 50} 已领` : `绑云奖励 ${Number(bind && bind.amount) || 50} 待领`);
      parts.push(likeRemain > 0 ? `点赞可领 ${likeRemain}×${likeAmount}=${likeRemain * likeAmount} 魔粒` : "点赞今日已满");
      return {
        ok: true,
        checkedIn,
        already: checkedIn && likeRemain === 0,
        reward,
        likeRemain,
        likeAmount,
        message: parts.join(" · "),
        detail: { daily, bind, like },
      };
    } catch (e) {
      return { ok: false, message: String((e && e.message) || e) };
    }
  },

  /** 每日任务执行（**有副作用**：Web 会话触碰 + 点赞）。
   *  幂等设计：先读 today_used/today_remain，只补做剩余次数——重复调用不会超领。
   *
   *  凭据分层（关键，见 rules.cjs 注释与 §2.8）：
   *    ① Web 会话触碰走 **Cookie**（唯一触发 daily_active 的凭据；Bearer 调用不计日活）
   *    ② 点赞走 **Cookie**（OAuth 令牌在此端点被上游 401 拒绝；ms- 令牌可但无日活）
   *    ③ 魔粒余额/规则查询走 **OAuth 令牌**（该族两种凭据都可）
   *  无 Cookie 时降级为 ms- 令牌（能点赞、不计日活），并在结果里**如实标注**，
   *  不再把「无可用凭据」静默吞成「无可点赞目标」——那是本实现早期的缺陷。 */
  async checkin(account, secrets) {
    const c = this.cfg();
    const hasCookie = !!this.cookieHeaderOf(secrets);
    const canStar = this.hasStarCredential(secrets);

    // ① 会话触碰：读余额与规则（Cookie 通道下另有 Web 页面触碰，见 webTouch）
    const before = await this.magicubesGet(secrets, this.cfg().balancePath);
    if (before.authError) return { ok: false, message: "凭证失效，请重新登录" };
    if (!before.ok) return { ok: false, message: before.message || "会话触碰失败" };
    const balBefore = Number((before.data && before.data.data && before.data.data.total_balance)) || 0;

    // ①b Web 会话触碰（Cookie 专用）：这是 daily_active 的真正触发条件
    let web = null;
    if (hasCookie) {
      web = await this.webTouch(secrets).catch((e) => ({ ok: false, touched: 0, dead: false, message: String((e && e.message) || e) }));
      if (web && web.dead) {
        return {
          ok: false, needReauth: true,
          message: "Web 会话 Cookie 已失效（无法触发每日登录奖励与点赞），请在「添加账号」里重新完成一次 OAuth 授权以刷新会话",
        };
      }
    }

    const rr = await this.fetchEarnRules(secrets);
    if (!rr.ok) return { ok: false, message: rr.message || "任务规则查询失败" };
    const daily = this.ruleOf(rr.rules, c.ruleDailyActive);
    const bind = this.ruleOf(rr.rules, c.ruleAliyunBind);
    const like = this.ruleOf(rr.rules, c.ruleLike);
    const dailyAmt = Number(daily && daily.amount) || 0;
    const bindAmt = Number(bind && bind.amount) || 0;

    // 点赞确认基线必须在 webTouch / 规则读取之后再取：daily_active 的 200 魔粒是 webTouch
    // 触发的异步入账，拿 checkin 开头（webTouch 之前）的余额当基线，会把日活奖励的余额跳变
    // 误算成首个点赞的到账凭据，放过一个其实没发分的星标。gained 的口径仍用开头的
    // balBefore（它本来就该包含日活/绑云奖励的总增量）。
    const likeBase = await this.magicubesGet(secrets, this.cfg().balancePath);
    const likeBaseBal = Number((likeBase.ok && likeBase.data && likeBase.data.data && likeBase.data.data.total_balance)) || 0;
    const beforeTransactions = await this.fetchEarnTransactions(secrets, 20);
    // 基线失败时不启用「发放记录增量」信号（见 waitMagicubeReward 里的 null 判据）
    const txBaselineOk = !!beforeTransactions.ok;
    const transactionKeys = new Set((txBaselineOk ? beforeTransactions.records : []).map((row) => this.transactionKey(row)));

    // ② 点赞：按剩余额度补做（需要星标族凭据）
    const cap = Math.min(Number(like && like.daily_cap) || 0, Number(c.likeHardCap) || 25);
    const used = Number(like && like.today_used) || 0;
    const remain = Math.max(cap - used, 0);
    let liked = 0;
    let confirmedLikes = 0;
    let likeErr = "";
    let confirmedBalance = likeBase.ok ? likeBaseBal : balBefore;
    let confirmedUsed = used;
    if (remain > 0 && !canStar) {
      // 无星标族凭据：如实说明，而不是伪装成「无目标」
      likeErr = "点赞需 Web 会话（Cookie）或 ms- 令牌，当前账号只有 OAuth 令牌——请重新 OAuth 授权（应用内窗口会自动获取会话）";
    } else if (remain > 0) {
      const targetResult = await this.fetchLikeTargetsResult(secrets, remain + 5);
      if (!targetResult.ok) {
        return { ok: false, message: targetResult.message || "点赞目标查询失败" };
      }
      const targets = targetResult.targets;
      if (!targets.length) likeErr = "未找到可执行的社区互动目标，且本次未获得魔粒";
      for (const t of targets) {
        if (liked >= remain) break;
        const okOne = await this.likeOne(secrets, t).catch(() => false);
        if (!okOne) continue;
        liked++;
        const verified = await this.waitMagicubeReward(secrets, {
          balance: confirmedBalance,
          likeUsed: confirmedUsed,
          transactionKeys: txBaselineOk ? transactionKeys : null,
        }, 4);
        if (!verified.confirmed) {
          likeErr = "社区互动已完成，但官方规则、余额和发放记录均未确认奖励；已停止继续操作";
          break;
        }
        confirmedLikes++;
        confirmedBalance = verified.balance;
        confirmedUsed = verified.used;
        if (txBaselineOk) for (const row of verified.newTransactions) transactionKeys.add(this.transactionKey(row));
        await new Promise((r) => setTimeout(r, (Number(c.likeDelayMinMs) || 400) + Math.floor(Math.random() * ((Number(c.likeDelayMaxMs) || 900) - (Number(c.likeDelayMinMs) || 400)))));
      }
      if (liked === 0 && !likeErr) likeErr = "点赞未成功（凭据可能无权调用该端点）";
    }

    // ③ 复核：重读规则 + 余额（防「接口成功但没发分」）
    const afterRules = await this.fetchEarnRules(secrets);
    const afterBal = await this.magicubesGet(secrets, this.cfg().balancePath);
    const balAfter = Number((afterBal.ok && afterBal.data && afterBal.data.data && afterBal.data.data.total_balance)) || 0;
    const likeAfter = afterRules.ok ? this.ruleOf(afterRules.rules, c.ruleLike) : null;
    const likeUsedAfter = Number(likeAfter && likeAfter.today_used) || used;
    const delta = balAfter - balBefore;
    const gained = delta > 0 ? delta : 0;

    // 星标接口成功只代表社区动作成功，不能证明魔粒已经发放。只有规则计数或余额
    // 实际前进才算任务领取成功，避免把「点赞成功但官网仍为 0」误报为签到成功。
    const progressed = confirmedLikes > 0 || (likeUsedAfter > used) || (gained > 0);
    const msgs = [];
    if (dailyAmt && Number(daily && daily.today_used) > 0) msgs.push(`登录奖励 ${dailyAmt} 已领`);
    if (bindAmt && Number(bind && bind.today_used) > 0) msgs.push(`绑云奖励 ${bindAmt} 已领`);
    if (confirmedLikes > 0) msgs.push(`完成并确认奖励 ${confirmedLikes} 次`);
    if (liked > confirmedLikes) msgs.push(likeErr || `另有 ${liked - confirmedLikes} 次互动未确认奖励`);
    else if (likeErr) msgs.push(likeErr);
    if (gained > 0) msgs.push(`余额 +${gained}`);
    // 降级提示：无 Cookie 时明确告知日活拿不到（避免用户以为签到成功了）
    if (!hasCookie && canStar) msgs.push("（当前无 Web 会话，daily_active 登录奖励需 Cookie 才能触发；重新 OAuth 授权可自动获取）");
    return {
      ok: progressed || remain === 0,
      already: remain === 0 && !progressed,
      claimed: progressed,
      liked,
      confirmedLikes,
      gained,
      balance: balAfter,
      hasCookie,
      webTouched: web ? web.touched : 0,
      message: msgs.length ? msgs.join(" · ") : "无可执行任务（今日已全部完成）",
    };
  },

  /** 列可点赞目标：PUT /api/v1/dolphin/mcpServers（分页体）→ Data.McpServer.McpServers[]，
   *  过滤掉已星标（AlreadyStar），按需取够 needed 个
   *  ⚠ 走 Cookie 通道：该端点在「仅 Cookie/ms- 可用族」里，OAuth 令牌调会 401 */
  async fetchLikeTargets(secrets, needed) {
    const r = await this.fetchLikeTargetsResult(secrets, needed);
    return r.ok ? r.targets : [];
  },

  /** 列目标的诊断形态：空数组与请求失败必须区分，避免把 Cookie 失效伪装成今日已完成。 */
  async fetchLikeTargetsResult(secrets, needed) {
    const c = this.cfg();
    const base = String(c.apiBase || "https://www.modelscope.cn").replace(/\/+$/, "");
    const out = [];
    const seen = new Set();
    const pageSize = Math.max(1, Number(c.mcpPageSize) || 30);
    const maxScanPages = Math.max(1, Number(c.mcpMaxScanPages) || 20);
    let totalPages = maxScanPages;
    for (let page = 1; page <= Math.min(totalPages, maxScanPages) && out.length < needed; page++) {
      const body = JSON.stringify({ PageSize: pageSize, PageNumber: page, Query: "", Criterion: [] });
      const r = await httpJson(`${base}${c.mcpServersPath}`, { method: "PUT", headers: this.starHeaders(secrets), body })
        .catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
      if (!r.ok || !r.data) {
        return { ok: false, targets: [], message: r.status === 401 || r.status === 403 ? "Web 会话已失效，请重新 OAuth 授权" : `点赞目标查询失败：${r.message || `HTTP ${r.status || 0}`}` };
      }
      if (r.data.Success === false) {
        return { ok: false, targets: [], message: String(r.data.Message || r.data.message || "点赞目标查询被上游拒绝") };
      }
      const bucket = ((r.data.Data || {}).McpServer || {});
      const servers = Array.isArray(bucket.McpServers) ? bucket.McpServers : [];
      const totalCount = Number(bucket.TotalCount);
      if (Number.isFinite(totalCount) && totalCount >= 0) totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
      if (!servers.length) break;
      for (const s of servers) {
        if (out.length >= needed) break;
        const path = s.Path || s.FromSitePath || s.Namespace;
        const name = s.Name;
        if (!path || !name) continue;
        if (s.AlreadyStar) continue;
        const key = `${path}/${name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ path, name, key });
      }
    }
    return { ok: true, targets: out };
  },

  /** 点赞单个 MCP 服务：PUT /api/v1/mcpServers/{path}/{name}/stars
   *  ⚠ 这是**对外可见**的动作（星标会展示在 MCP 服务页与用户动态），
   *  故仅在 checkin 被显式调用时执行，checkinStatus 绝不触发
   *  ⚠ 走 Cookie 通道（同 fetchLikeTargets）；无 Cookie 时回退 ms- 令牌（能点赞但不计日活） */
  async likeOne(secrets, target) {
    const c = this.cfg();
    const base = String(c.apiBase || "https://www.modelscope.cn").replace(/\/+$/, "");
    const url = `${base}${c.starPathPrefix}/${target.path}/${target.name}/stars`;
    const headers = this.starHeaders(secrets, `/mcp/servers/${target.path}/${target.name}`);
    const r = await httpJson(url, { method: "PUT", headers, body: "{}" })
      .catch(() => ({ ok: false, data: null }));
    if (!r.ok || !r.data) return false;
    return !!(r.data.Success || r.data.Code === 200);
  },

  /** 魔搭无「加油包」类领取动作 */
  async trial() {
    return { ok: false, message: "ModelScope 无加油包领取动作" };
  },

  /** 令牌续期（OAuth 路径专用）：**由编排层注入实现**。
   *
   *  为什么不在适配器里直接 require discovery：discovery.cjs 顶部 require 了本模块
   *  （`const adapters = require("./adapters.cjs")`），反向 require 会形成循环依赖
   *  （Node 下取到半初始化模块 → undefined）。故与 qoderAdapter 同款处理：依赖注入。
   *  index.cjs 启动时调用 setModelScopeRefresh() 把 discovery.refreshModelScopeToken 注入进来。
   *
   *  ⚠ 上游约束（实测）：① refresh_token 一次性轮换 → 成功后必须把新值写回账号；
   *    ② OAuth 错误以 HTTP 200 + body.error 返回 → 判定在注入的实现内完成。 */
  async refreshToken(account, secrets) {
    const refresh = String((secrets && secrets.refreshToken) || "").trim();
    if (!refresh) {
      return { ok: false, terminal: true, message: "该账号是粘贴令牌入池（无 refresh_token），令牌失效后请到魔搭「访问令牌」页面重新生成并粘贴" };
    }
    if (typeof modelScopeRefreshImpl !== "function") {
      return { ok: false, terminal: true, message: "续期实现未注入（编排层未初始化），请重新执行 OAuth 登录" };
    }
    const meta = (account && account.meta) || {};
    const clientId = String(meta.oauthClientId || "");
    // clientSecret 落库时经 DPAPI 加密（msCookie 同款），此处解回明文（兼容存量明文）
    const clientSecret = config.decryptSecret(String(meta.oauthClientSecret || ""));
    if (!clientId || !clientSecret) {
      return { ok: false, terminal: true, message: "缺少 OAuth 客户端信息（meta.oauthClientId/Secret），无法续期，请重新执行 OAuth 登录" };
    }
    const r = await modelScopeRefreshImpl(clientId, clientSecret, refresh).catch((e) => ({ ok: false, message: String((e && e.message) || e) }));
    if (!r.ok) {
      // invalid_grant 是终止性的（refresh 已被轮换消耗或吊销）——交由上层判 relogin
      const terminal = /invalid_grant|invalid_client|expired/i.test(String(r.message || ""));
      return { ok: false, terminal, message: r.message };
    }
    return { ok: true, token: r.token, refreshToken: r.refreshToken, expiresAt: r.expiresAt, rotated: r.rotated };
  },
};

/** ModelScope 续期实现注入点（避免 adapters ↔ discovery 循环依赖，见 refreshToken 注释） */
let modelScopeRefreshImpl = null;
function setModelScopeRefresh(fn) {
  modelScopeRefreshImpl = typeof fn === "function" ? fn : null;
}

/** LobsterAI（有道）逐包：profile-summary 的 creditItems[] → 到期日历的包行。三条实测口径：
 *  · 上游**不下发逐包面值** ⇒ total 落 -1 =「不给总额」（渲染成「5297 / —」）。
 *    落 0 会被读成「已用完」，落别的数字就是编出来的。
 *  · expiresAt 是 string|null，且可能是空格形式 "2099-01-01 00:00:00"；统一走 normalizeExpiryMs
 *    （它认 ISO / 空格形式 / 秒毫秒，并把远未来哨兵夹成 0 = 长期有效）。
 *  · creditsRemaining 是浮点且**可为负**（欠额）。负值一律夹成 0：既因为「已用完」才是它的真实
 *    语义，更因为 -1 在本项目是「不限」哨兵，透下去会把整号余额派生成无限、绕开 cost-first 路由。
 *  非数组 / 空数组 ⇒ []，调用方回落到账号级聚合行（上游结构变更时不会把余额读成 0）。 */
function lobsterCreditPackages(items) {
  if (!Array.isArray(items) || !items.length) return [];
  const out = [];
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    const remaining = Number(it.creditsRemaining ?? it.credits_remaining);
    if (!Number.isFinite(remaining)) continue;
    out.push({
      code: String(it.type || `item${out.length}`).slice(0, 128),
      name: String(it.label || it.labelEn || it.type || "积分包").slice(0, 128),
      total: -1,
      used: 0,
      remaining: Math.max(0, remaining),
      expiresAt: util.normalizeExpiryMs(it.expiresAt ?? it.expires_at),
      ord: out.length,
    });
  }
  return out;
}

const lobster = {
  id: "lobster",

  cfg() {
    return rules.get("headers.json").lobster;
  },

  /** 授权/刷新/积分等控制面头（无需 Bearer） */
  authHeaders(extra) {
    const c = this.cfg();
    return {
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": `${c.clientName || "LobsterAI"}/${this.version()}`,
      ...(extra || {}),
    };
  },

  /** 对话头：Bearer + 客户端能力/版本头（官方客户端实测值） */
  chatHeaders(token, version) {
    const c = this.cfg();
    const ver = version || this.version();
    return {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "text/event-stream, application/json",
      "user-agent": `${c.clientName || "LobsterAI"}/${ver}`,
      "X-LobsterAI-Client-Capabilities": c.clientCapabilities || "kimi-k3-agentic-v1",
      "X-LobsterAI-Client-Version": ver,
    };
  },

  /** 当前客户端版本号：优先官方更新接口（缓存 1h），失败回落配置常量。
   *  签到活动按版本门禁——低于 2026.9.4 会被服务端隐藏（实测 0.1.0 → slotState=empty） */
  version() {
    const c = this.cfg();
    const now = Date.now();
    if (lobsterVersionCache.val && now - lobsterVersionCache.at < 3600000) return lobsterVersionCache.val;
    if (lobsterVersionCache.failedAt && now - lobsterVersionCache.failedAt < 600000) {
      return lobsterVersionCache.val || c.clientVersion || LOBSTER_UA_FALLBACK;
    }
    return lobsterVersionCache.val || c.clientVersion || LOBSTER_UA_FALLBACK;
  },

  /** 异步刷新版本号（签到/拉目录前调用，拿不到就用缓存/兜底） */
  async refreshVersion() {
    const c = this.cfg();
    const now = Date.now();
    if (lobsterVersionCache.val && now - lobsterVersionCache.at < 3600000) return lobsterVersionCache.val;
    const fallback = c.clientVersion || LOBSTER_UA_FALLBACK;
    const r = await httpJson(c.versionUrl, { method: "GET", headers: { accept: "application/json" } }).catch(() => null);
    const v = r && r.ok && r.data && r.data.data && r.data.data.value && r.data.data.value.version;
    if (v && /^\d{4}\.\d+/.test(String(v))) {
      lobsterVersionCache = { val: String(v), at: now, failedAt: 0 };
      return String(v);
    }
    lobsterVersionCache = { val: lobsterVersionCache.val || fallback, at: 0, failedAt: now };
    return lobsterVersionCache.val;
  },

  models() {
    return unionIds([...catalogMap("lobster").values()].map((m) => String(m.id)), []);
  },

  /** 模型名归一：龙虾模型 id 与 OpenAI 同名直传；容忍下划线变体 */
  mapModel(model) {
    const m = String(model || "");
    const catalog = catalogMap("lobster");
    if (catalog.has(m.toLowerCase())) return catalog.get(m.toLowerCase()).id;
    const norm = m.toLowerCase().replace(/_/g, "-");
    for (const [k, v] of catalog) {
      if (k.replace(/_/g, "-") === norm) return String(v.id);
    }
    return m;
  },

  /** 拉取官方模型目录：优先 GET /api/models/available（Bearer，含账号可见范围），
   *  Bearer 目录不可用（未登录/凭证失效/上游异常）时回退**公开** GET /api/models/pricing-catalog
   *  ——官方文档 2026-08-27-more-models.md 标注其 remains public，实测无需鉴权，含完整
   *  modelId/contextWindow/supportsImage/supportsThinking/costMultiplier。两者都失败才报错。
   *  返回 {code,data:[{modelId,modelName,provider,apiFormat,supportsImage,supportsThinking,
   *  contextWindow,explicitContextCache,thinkingConfig}]}（字段实证自官方开源仓库
   *  docs/server-integration/2026-06-24-explicit-context-cache-models.md 与
   *  specs/features/model-thinking-level-control） */
  async fetchModels(account, secrets) {
    let r = await this.fetchModelsOnce(account, secrets);
    if (r.authError) {
      const rr = await refreshTokenLocked(this.id, account, secrets).catch(() => ({ ok: false }));
      if (rr.ok) {
        if (account && account.id) {
          store.updateAccount(account.id, { token: rr.token, refreshToken: rr.refreshToken, status: "online", coolUntil: 0, coolReason: "" });
        }
        r = await this.fetchModelsOnce(account, { token: rr.token, refreshToken: rr.refreshToken });
      }
    }
    if (r.ok) return r;
    // Bearer 目录拉不动时不直接判失败：公开定价目录仍能给出完整清单与真实元数据
    // （入口 IPC 要求号池有 online 账号；凭证失效但账号仍在池里时，这个兜底让目录照样能刷新）
    const pub = await this.fetchModelsPublic(account).catch(() => ({ ok: false }));
    if (pub.ok) return pub;
    return r.authError ? { ok: false, message: "账号登录态失效（401），请重新登录" } : r;
  },

  /** 公开定价目录（无需鉴权，权威兜底源）：{data:{textModels:[{modelId,modelName,contextWindow,
   *  supportsImage,supportsThinking,costMultiplier,freeAccess,...}]}}（另有 imageModels/videoModels，
   *  非文本对话、本渠道不接入） */
  async fetchModelsPublic() {
    const c = this.cfg();
    if (!c.pricingCatalogUrl) return { ok: false, message: "未配置公开目录端点" };
    const r = await httpJson(c.pricingCatalogUrl, { method: "GET", headers: { accept: "application/json" } }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    const list = (r.data && r.data.data && Array.isArray(r.data.data.textModels) && r.data.data.textModels) || null;
    if (!r.ok || !list || !list.length) return { ok: false, message: `公开目录拉取失败（HTTP ${r.status || 0}）` };
    const models = [];
    for (const raw of list) {
      const id = raw && raw.modelId;
      if (typeof id !== "string" || !id) continue;
      const img = typeof raw.supportsImage === "boolean" ? raw.supportsImage : undefined;
      const think = typeof raw.supportsThinking === "boolean" ? raw.supportsThinking : undefined;
      const rate = Number(raw.costMultiplier);
      models.push({
        id,
        name: String(raw.modelName || id),
        rate: Number.isFinite(rate) ? rate : null,
        capabilities: capsWithImages(img, { reasoning: think !== false, tools: true }),
        contextLength: tokenLimit(raw.contextWindow),
        maxOutputTokens: tokenLimit(raw.maxOutputTokens),
      });
    }
    if (!models.length) return { ok: false, message: "公开目录为空或无可对话模型" };
    return { ok: true, models };
  },

  async fetchModelsOnce(account, secrets) {
    const c = this.cfg();
    const headers = this.chatHeaders(secrets.token);
    const r = await httpJson(c.modelsUrl, { method: "GET", headers }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { ok: false, authError: true, message: "登录态已过期（HTTP 401）" };
    const code = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
    const list = (r.data && Array.isArray(r.data.data) && r.data.data) || findList(r.data, "data", 0);
    if (!r.ok || code !== 0 || !Array.isArray(list) || !list.length) {
      return { ok: false, message: `目录拉取失败（HTTP ${r.status || 0}${r.data && r.data.message ? " " + r.data.message : ""}）` };
    }
    const models = [];
    for (const raw of list) {
      const id = raw && (raw.modelId || raw.model_id || raw.id);
      if (typeof id !== "string" || !id) continue;
      const name = String(raw.modelName || raw.model_name || id);
      // 能力位优先取服务端显式声明（supportsImage/supportsThinking），缺失才嗅探。
      // 绝不编造：sniffImages 无信号时返回 undefined（=未声明），capsWithImages 会省略该键
      const imgDeclared = typeof raw.supportsImage === "boolean" ? raw.supportsImage : undefined;
      const thinkDeclared = typeof raw.supportsThinking === "boolean" ? raw.supportsThinking : undefined;
      const img = imgDeclared !== undefined ? imgDeclared : (sniffImages(raw) ?? (/v-turbo|vision|-vl\b/i.test(id) ? true : undefined));
      models.push({
        id,
        name,
        rate: null,
        capabilities: capsWithImages(img, { reasoning: thinkDeclared !== false, tools: true }),
        // contextWindow 缺失一律 0（未知）——官方对 null 值由客户端回落 OpenClaw 默认 200k，
        // 但本仓库约定「模型上限类字段绝不给编造的默认值」（假值会让客户端误判上下文溢出）
        contextLength: tokenLimit(raw.contextWindow ?? raw.context_length ?? raw.contextLength),
        maxOutputTokens: tokenLimit(raw.maxOutputTokens || raw.max_tokens),
      });
    }
    if (!models.length) return { ok: false, message: "目录为空或无可对话模型" };
    return { ok: true, models };
  },

  /** OpenAI body → lobster 改写：强制 stream=true（上游只支持流式）、归一 tool_choice、
   *  剥离 AgentHub 注入的内部字段 */
  rewriteBody(model, body) {
    const out = { ...(body || {}) };
    out.model = this.mapModel(model);
    // 上游只支持流式（实测 stream:false → 500），必须强制开启
    out.stream = true;
    if (!out.stream_options || typeof out.stream_options !== "object") out.stream_options = {};
    out.stream_options.include_usage = true;
    // tool_choice 归一：空串/none/null 一律删除（上游不接受）
    if ("tool_choice" in out) {
      const tc = out.tool_choice;
      if (tc == null || tc === "" || tc === "none") delete out.tool_choice;
    }
    delete out.conversation_id;
    delete out.conversationId;
    delete out.prompt_cache_key;
    return out;
  },

  /** 对话主流程：原生 OpenAI SSE 透传。
   *  ⚠ 龙虾会把部分业务错误（额度不足等）藏在 HTTP 200 的 SSE 流首（event:error 帧），
   *  若不窥探会表现为「空内容的正常响应」穿透到客户端 → 必须识别并按错误处理 */
  async chat({ account, secrets, model, body, emit, meta }) {
    const c = this.cfg();
    const payload = JSON.stringify(this.rewriteBody(model, body));
    const headers = this.chatHeaders(secrets.token);
    const { resp, cancelTimer } = await fetchStream(c.chatUrl, { method: "POST", headers, body: payload, firstByteMs: firstByteBudgetMs(payload) });
    const result = { status: 200, planLimit: false };
    // MiniMax 系把思考链塞在 content 里（<think>…</think>）→ 按帧状态机抽成 reasoning_content。
    // 状态必须每次 chat() 新建（跨帧共享，但绝不跨请求残留）
    const thinkSplit = createThinkSplitter();
    let settled = false;
    try {
      await pumpSse(resp, (event, raw) => {
        if (!settled) {
          settled = true;
          cancelTimer();
        }
        // 流内错误帧（event:error 或 data 里带 error 对象）
        if (event === "error") {
          const d = parseJson(raw);
          const msg = String((d && (d.message || (d.error && d.error.message))) || raw || "上游返回错误帧").slice(0, 300);
          const isQuota = /insufficient|credit|quota|balance|积分|余额|欠费|40201/i.test(msg);
          if (isQuota) result.planLimit = true;
          emit({ type: "error", status: isQuota ? 402 : 502, code: (d && d.code) || 0, message: msg });
          return;
        }
        if (raw === "[DONE]") { emit({ type: "finish", reason: "" }); return; }
        const data = parseJson(raw);
        // 非对象帧一律丢弃：上游可能夹字面量 null / 数组 / 裸字符串（Qoder 渠道实证过
        // body:"null" 帧——JSON.parse 得 null 后访问 .choices 抛 TypeError，整条流以
        // 内部异常中断，用户看到 "Cannot read properties of null"）。`!data` 只挡 falsy，
        // 故这里显式判类型，覆盖 [] / "abc" / 123 这类 truthy 非对象值
        if (!data || typeof data !== "object" || Array.isArray(data)) return;
        const errObj = data.error || null;
        const codeNum = Number((errObj && errObj.code) ?? (data.choices ? 0 : data.code)) || 0;
        const msgStr = String((errObj && errObj.message) || data.message || "");
        if (errObj || (codeNum && codeNum !== 0 && codeNum !== 200)) {
          const isQuota = codeNum === 40201 || /insufficient|credit|quota|balance|积分|余额|欠费/i.test(msgStr);
          const status = isQuota ? 402 : codeNum === 401 ? 401 : codeNum === 429 ? 429 : 502;
          if (isQuota) result.planLimit = true;
          emit({ type: "error", status, code: codeNum, message: msgStr || `上游错误 ${codeNum}` });
          return;
        }
        const choice = Array.isArray(data.choices) && data.choices[0];
        if (choice) {
          const d = choice.delta || choice.message;
          if (d && Object.keys(d).length) {
            // MiniMax 系（M3 / M3.1）把思考链以 `<think>…</think>` 文本塞在 content 里，
            // 而不是像 GLM / DeepSeek 那样用独立的 reasoning_content 字段（实测三例对照）。
            // 通用层 server.cjs 只认 reasoning_content，若不在此归一，思考链会被当正文
            // 原样透传给客户端（用户看到一堆 "<think>The user simply…"）。
            // 归一方式：把 content 里的 think 段抽出来改挂 reasoning_content，与其它模型对齐。
            const norm = splitThinkDelta(thinkSplit, d);
            if (norm.reasoning) emit({ type: "delta", delta: { reasoning_content: norm.reasoning } });
            if (norm.rest && Object.keys(norm.rest).length) emit({ type: "delta", delta: norm.rest });
          }
          if (choice.finish_reason) emit({ type: "finish", reason: choice.finish_reason });
        }
        if (data.usage) {
          emit({
            type: "usage",
            usage: {
              ...data.usage,
              prompt_tokens: Number(data.usage.prompt_tokens ?? data.usage.input_tokens) || 0,
              completion_tokens: Number(data.usage.completion_tokens ?? data.usage.output_tokens) || 0,
              total_tokens: Number(data.usage.total_tokens) || 0,
            },
          });
        }
      });
    } finally {
      cancelTimer();
    }
    return result;
  },

  /** 积分余额：GET /api/user/profile-summary → data.totalCreditsRemaining（含活动积分） */
  async queryCredits(account, secrets) {
    const c = this.cfg();
    const headers = this.chatHeaders(secrets.token);
    const r = await httpJson(c.balanceUrl, { method: "GET", headers }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { authError: true };
    const code = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
    if (!r.ok || !r.data || code !== 0) {
      throw new Error(`额度查询失败：HTTP ${r.status}${r.data && r.data.message ? " " + r.data.message : ""}${r.message ? " " + r.message : ""}`);
    }
    const d = r.data.data || r.data;
    const credits = Number(d.totalCreditsRemaining ?? d.total_credits_remaining ?? d.remainingCredits) || 0;
    return { credits, packages: lobsterCreditPackages(d.creditItems ?? d.credit_items), raw: d };
  },

  /** 签到状态：读活动 context 的 claimedToday（不消费签到动作） */
  async checkinStatus(account, secrets) {
    try {
      const c = this.cfg();
      const version = await this.refreshVersion();
      const slot = await this.fetchSlot(secrets, version);
      if (!slot.ok) return { ok: false, message: slot.message };
      if (!slot.activity) return { ok: true, unavailable: true, checkedIn: false, message: "当前没有可参与的签到活动（活动按客户端版本下发）" };
      const ctx = await this.fetchContext(secrets, slot.activity.activityCode, slot.activity.configRevision, version);
      if (!ctx.ok) return { ok: false, message: ctx.message };
      const claimed = !!(ctx.state && ctx.state.claimedToday);
      return {
        ok: true,
        checkedIn: claimed,
        already: claimed,
        reward: Number(ctx.state && ctx.state.rewardCredits) || 0,
        message: claimed ? "今日已签到" : `今日未签到（可得 ${Number(ctx.state && ctx.state.rewardCredits) || 0} 积分）`,
      };
    } catch (e) {
      return { ok: false, message: String((e && e.message) || e) };
    }
  },

  /** 活动槽：GET /api/client-activities/slot?placement=…&clientVersion=… */
  async fetchSlot(secrets, version) {
    const c = this.cfg();
    const u = `${c.activitySlotUrl}?placement=${encodeURIComponent(c.checkinPlacement || "desktop_sidebar")}&clientVersion=${encodeURIComponent(version)}&containerApiVersion=2&platform=win32`;
    const r = await httpJson(u, { method: "GET", headers: this.authHeaders({ authorization: `Bearer ${secrets.token}` }) }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { ok: false, authError: true, message: "凭证失效，请重新登录" };
    const code = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
    if (!r.ok || code !== 0 || !r.data) return { ok: false, message: (r.data && r.data.message) || r.message || `活动查询失败 HTTP ${r.status}` };
    const d = r.data.data || {};
    // slotState=empty 表示该版本号看不到活动（不是错误，如实提示）
    if (d.slotState !== "available" || !d.activity) return { ok: true, activity: null, slotState: d.slotState || "" };
    return { ok: true, activity: d.activity };
  },

  /** 活动状态：GET /api/client-activities/{code}/context?configRevision=N */
  async fetchContext(secrets, code, revision, version) {
    const c = this.cfg();
    const u = `${c.activityBaseUrl}/${encodeURIComponent(code)}/context?configRevision=${Number(revision) || 1}`;
    const r = await httpJson(u, { method: "GET", headers: this.authHeaders({ authorization: `Bearer ${secrets.token}` }) }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { ok: false, authError: true, message: "凭证失效，请重新登录" };
    const code0 = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
    if (!r.ok || code0 !== 0 || !r.data) return { ok: false, message: (r.data && r.data.message) || r.message || `活动状态查询失败 HTTP ${r.status}` };
    const d = r.data.data || {};
    return { ok: true, state: d.state || {}, actions: Array.isArray(d.actions) ? d.actions : [], authenticated: !!d.authenticated };
  },

  /** 每日签到：slot → context → POST actions/check_in → 复核 claimedToday。
   *  幂等：已签到 / 无活动 都返回 ok（不算失败），不会重复领取（服务端另有 idempotencyKey 兜底） */
  async checkin(account, secrets) {
    const c = this.cfg();
    const version = await this.refreshVersion();
    const slot = await this.fetchSlot(secrets, version);
    if (!slot.ok) return { ok: false, message: slot.message };
    if (!slot.activity) {
      // 版本门禁（服务端按 clientVersion 下发活动）：属「不开放」而非失败——照 trae 的
      // 同款约定返回 ok:true + unavailable，号池页才会显示「不开放」而不是红色「失败」
      // （checkinTagText 对 ok:false 一律判失败，unavailable 分支根本走不到）
      return { ok: true, unavailable: true, claimed: false, message: `当前版本看不到签到活动（slotState=${slot.slotState || "empty"}）——已自动取线上版本号，仍为空请稍后重试` };
    }
    const { activityCode: code, configRevision: rev } = slot.activity;
    const ctx = await this.fetchContext(secrets, code, rev, version);
    if (!ctx.ok) return { ok: false, message: ctx.message };
    const reward = Number(ctx.state && ctx.state.rewardCredits) || 0;
    if (ctx.state && ctx.state.claimedToday) {
      return { ok: true, already: true, claimed: false, reward, message: "今日已签到" };
    }
    if (!ctx.actions.includes("check_in")) {
      return { ok: false, message: `活动不可签到（actions=${JSON.stringify(ctx.actions)}）` };
    }
    const body = JSON.stringify({ configRevision: Number(rev) || 1, idempotencyKey: util.uuid(), payload: {} });
    const actionUrl = `${c.activityBaseUrl}/${encodeURIComponent(code)}/actions/check_in`;
    const r = await httpJson(actionUrl, { method: "POST", headers: this.authHeaders({ authorization: `Bearer ${secrets.token}` }), body }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { ok: false, message: "凭证失效，请重新登录" };
    const codeN = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
    if (!r.ok || codeN !== 0) {
      return { ok: false, message: (r.data && r.data.message) || r.message || `签到失败 HTTP ${r.status}` };
    }
    // 复核：只有 claimedToday 真的翻转才算成功（防"接口成功但没发分"）
    const after = await this.fetchContext(secrets, code, rev, version);
    if (after.ok && after.state && !after.state.claimedToday) {
      return { ok: false, message: "签到接口已返回成功，但服务端 claimedToday 未翻转，请稍后在客户端确认" };
    }
    const got = Number(after.ok && after.state && after.state.claimedCredits) || 0;
    return { ok: true, already: false, claimed: true, reward: reward || got, message: reward ? `签到成功，+${reward} 积分` : "签到成功" };
  },

  /** 龙虾无"加油包"免费领取动作 */
  async trial() {
    return { ok: false, message: "LobsterAI 无加油包领取动作" };
  },

  /** Token 刷新：POST /api/auth/refresh（body 含 refreshToken + keyfrom 载荷，无需 Bearer）。
   *  上游口径：响应 accessToken 缺失即视为 refresh 被拒（终止性，需重新登录） */
  async refreshToken(account, secrets) {
    const c = this.cfg();
    const refreshToken = (secrets && secrets.refreshToken) || "";
    if (!refreshToken) return { ok: false, message: "无 refreshToken，请重新登录" };
    const meta = (account && account.meta) || {};
    const body = JSON.stringify({
      refreshToken,
      firstKeyfrom: String(meta.firstKeyfrom || ""),
      latestKeyfrom: String(Date.now()),
      version: "0.1.0",
      ...(meta.uuid ? { uuid: String(meta.uuid) } : {}),
      ...(meta.youdaoUserId ? { userId: String(meta.youdaoUserId) } : {}),
    });
    const r = await httpJson(c.refreshUrl, { method: "POST", headers: this.authHeaders(), body }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    const d = (r.data && (r.data.data || r.data)) || null;
    const code = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
    const token = d && (d.accessToken || d.access_token);
    if (r.ok && code === 0 && token) {
      const nextRefresh = (d.refreshToken || d.refresh_token) ? String(d.refreshToken || d.refresh_token) : refreshToken;
      const expiresIn = Number(d.expiresIn || d.expires_in) || 0;
      return {
        ok: true,
        token: String(token),
        refreshToken: nextRefresh,
        expiresAt: expiresIn > 0 ? Date.now() + expiresIn * 1000 : (util.jwtDecode(String(token)).exp || 0) * 1000,
      };
    }
    if (r.status === 401 || r.status === 403 || code === 401 || code === 40100 || code === 40101) {
      return { ok: false, expired: true, message: "登录态已过期，请重新登录" };
    }
    return { ok: false, message: (r.data && (r.data.message || r.data.msg)) || r.message || `刷新失败 HTTP ${r.status}` };
  },

  /** 用户信息（导入后补全 uid/昵称）：GET /api/user/profile-summary */
  async userInfo(token, account) {
    const c = this.cfg();
    const r = await httpJson(c.balanceUrl, { method: "GET", headers: this.chatHeaders(token) }).catch(() => ({ ok: false, status: 0, data: null }));
    const d = r.data && (r.data.data || r.data);
    if (r.ok && d) {
      return {
        uid: String(d.uid || d.userId || d.user_id || d.id || ""),
        name: String(d.nickname || d.name || d.phone || ""),
      };
    }
    // 兜底：从 JWT 解 uid
    const dec = util.jwtDecode(token);
    return { uid: String(dec.uid || dec.sub || ""), name: "" };
  },
};

// ===== ZCode（智谱 GLM 编码套餐，渠道 id: zcode） =====
// 与既有四渠道的本质差异：上游是 Anthropic Messages 协议（OpenAI 请求须经 zcodeAnthropic 双向翻译）；
// 一个账号是双凭据——zcodejwttoken（token_enc：start-plan 对话 + billing/claim 控制面）与
// coding-plan API key（refresh_enc：coding-plan 对话，"{apiKey}.{secret}"）。
// 对话选路：有 coding-plan key 优先 coding-plan（正式付费套餐），否则 start-plan（免费/领取的套餐）。
// 事实基线：官方客户端协议实测（2026-10）
// + 本机 ~/.zcode/v2 实测（见 zcodeLocal.cjs 文件头注释）。

const zcodeLocal = require("./zcodeLocal.cjs");
const zcodeAnthropic = require("./zcodeAnthropic.cjs");
// ZCode 官方 system 前缀：B 优先从本机客户端 bundle 提取，失败回落内置常量（官方客户端检测，防 405/3012）
const zcodeOfficialSystem = require("./zcodeOfficialSystem.cjs");

/**
 * zcode 的 x-session-id 兜底规则（2026-11-07 实测）。
 *
 * 上游硬校验 6–64 字符，不合规直接：
 *   400 {"code":1214,"msg":"The request task ID length must be between 6 and 64 characters"}
 * 报错文案像「UUID 格式错」，实际只校验长度，语义是「请求任务 ID」。
 *
 * 客户端的 conversationId 不可信：stableConvId() 是短 hash（可能 <6 字符），
 * 也可能为空；直接透传会随机撞 1214。故：
 *   · 剥掉 sess_ / subagent_agent_ 前缀（官方客户端不带）；
 *   · 长度 <6 或 >64 时改用 uuid（36 字符，安全区间）。
 * 同一会话要稳定（上游按它做 prompt cache 分区），所以只在「不合规」时才换 uuid。
 */
function zcodeSessionId(convId) {
  const s = String(convId || "").replace(/^(sess_|subagent_agent_)/, "");
  if (s.length >= 6 && s.length <= 64) return s;
  return util.uuid();
}

/** LLM 面身份头组（复刻官方桌面客户端：带 X-ZCode-Agent + X-Device-Mid + x-session-id） */
function zcodeLlmHeaders(c, account, secrets, plan, convId) {
  const ver = c.appVersion || "4.1.10";
  const h = {
    "content-type": "application/json",
    "HTTP-Referer": c.refererOrigin || "https://zcode.z.ai",
    "User-Agent": `ZCode/${ver} ai-sdk/anthropic/3.0.81`,
    "X-ZCode-App-Version": ver,
    "X-Title": `Z Code@${c.sourceTitle || "cli"}`,
    "X-Release-Channel": "production",
    "X-Client-Language": "zh-CN",
    "X-Client-Timezone": Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
    "X-ZCode-Agent": "glm",
    "X-Platform": c.platform || "win32-x64",
    "X-Os-Category": "windows",
    "anthropic-version": "2023-06-01",
    "x-request-id": util.uuid(),
    "x-zcode-trace-id": util.uuid(),
    "x-zcode-session-type": "main",
  };
  // 设备指纹：官方每个 LLM 请求都带（oc-auth 实测；缺它上游侧 prompt cache 命中率差、
  // 且新版风控会疑）。按号注入，取账号 meta.deviceMid，取不到回落到本机 deviceMid。
  const devMid = resolveAccountDeviceMid(account) || zcodeDeviceMid();
  if (devMid) h["X-Device-Mid"] = String(devMid);
  // x-session-id：**两种 plan 都必须发**。上游校验 6–64 字符，缺了或长度不合直接
  // 400 {"code":1214,"msg":"The request task ID length must be between 6 and 64 characters"}。
  // 客户端的 conversationId 可能极短（stableConvId 是短 hash）或为空，故此处统一兜底。
  const sid = zcodeSessionId(convId);
  if (plan === "coding-plan") {
    h["x-api-key"] = secrets.refreshToken;
    h["authorization"] = `Bearer ${secrets.refreshToken}`;
    h["x-query-id"] = util.uuid();
    h["x-session-id"] = sid;
  } else {
    h["authorization"] = `Bearer ${secrets.token}`;
    h["x-session-id"] = sid;
  }
  return h;
}

/** 本机设备 ID（telemetry-state.json 的 deviceMid）：本机当前登录态的默认指纹 */
function zcodeDeviceMid() {
  const t = zcodeLocal.readJson(zcodeLocal.paths().telemetry);
  return String((t && t.deviceMid) || "");
}

/**
 * 账号级专属设备指纹（deviceMid 隔离）：
 * 优先取 account.meta.deviceMid（单号单机，终生稳定）；
 * 若无且确属本机当前登录账号，继承本机 telemetry-state.json 的真实 deviceMid；
 * 其余情况按账号 UID 派生出确定性的 UUIDv4，确保同账号多请求指纹恒定，且不同账号互不串联关联封号。
 */
function resolveAccountDeviceMid(account) {
  const meta = (account && account.meta) || {};
  const live = zcodeLocal.readLive();
  const liveUid = live && (zcodeLocal.uidFromJwt(live.jwt) || (live.codingPlanKeys[0] && live.codingPlanKeys[0].uid));
  const mid = zcodeDeviceMid();
  // ⚠ 优先级修正（2026-11-07 实测）：**本机真实 deviceMid 必须排在 meta.deviceMid 之前**。
  //
  // 原实现让 meta.deviceMid 无条件优先，导致本机号（uid 与客户端 JWT 同一个）也被换成
  // 派生指纹 c1acefd8-…，而上游服务端是按 **deviceMid** 做账号级并发记账的：
  // 同一个 JWT（同一账号）从「派生指纹」发请求，服务端视为另一台设备，
  // 于是并发计数被拆成两份、互不等待 → 稳定触发
  //   429 "user concurrency limit exceeded" → coolAccount → 渠道显示「冷却中」。
  // 实测对照：本机真实指纹 158e3da5-… 直连正常出 token；派生指纹则反复撞该限。
  //
  // 因此：**账号 uid 等于本机客户端 uid 时，一律用本机真实 deviceMid**
  //       （这正是官方客户端自己的指纹，服务端认得，并发记账才对得上）。
  //       只有「非本机账号」（导入的别人的号）才用派生指纹，避免多账号同指纹关封。
  if (mid && account && account.uid && liveUid && String(account.uid) === String(liveUid)) {
    return mid;
  }
  if (meta.deviceMid) return String(meta.deviceMid);
  if (account && (account.uid || account.id)) {
    const h = crypto.createHash("sha256").update(`zcode-device:${account.uid || account.id}`).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }
  return mid || util.uuid();
}

/** 控制面身份头组（billing/claim/configs：带 X-Device-Mid，不带 X-ZCode-Agent）。
 *  deviceMid 采用账号级专属指纹，避免多账号并发同指纹触发上游设备关联封控 */
function zcodeCtlHeaders(c, secrets, account) {
  const ver = c.appVersion || "3.17.2";
  const h = {
    "content-type": "application/json",
    accept: "application/json",
    "User-Agent": `ZCode/${ver}`,
    "HTTP-Referer": c.refererOrigin || "https://zcode.z.ai",
    "X-Title": `Z Code@${c.sourceTitle || "cli"}`,
    "X-ZCode-App-Version": ver,
    "X-Platform": c.platform || "win32-x64",
    "X-Release-Channel": "production",
    "X-Client-Language": "zh-CN",
    "X-Client-Timezone": Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
    "X-Os-Category": "windows",
    authorization: `Bearer ${secrets.token}`,
  };
  const mid = resolveAccountDeviceMid(account);
  if (mid) h["X-Device-Mid"] = mid;
  return h;
}

// 待消费的阿里云验证码一次性凭据（账号 ID → { verifyParam, region, expireAt }）
const pendingCaptchaTokens = new Map();

function setPendingCaptcha(accountId, data) {
  if (!accountId || !data) return;
  pendingCaptchaTokens.set(String(accountId), data);
}

function getPendingCaptcha(accountId) {
  if (!accountId) return null;
  const hit = pendingCaptchaTokens.get(String(accountId));
  if (!hit) return null;
  if (hit.expireAt && hit.expireAt < Date.now()) {
    pendingCaptchaTokens.delete(String(accountId));
    return null;
  }
  pendingCaptchaTokens.delete(String(accountId)); // one-shot 即用即消
  return hit;
}

/** zcode 业务码 → HTTP 语义（quota.rs classify_biz_err 口径）：
 *  1005→402 额度尽；3002/3008/3009/3010→429 限流；3007→502 验证码挑战（双重特征检测，如实报，不冷却号）；
 *  401/1006/3012→401；3001/3006/3102→400 参数；2007→502 服务端 */
function zcodeMapBizError(status, data, text) {
  // 业务码可能在顶层 code，也可能裹在 message 前缀里（实测形态 "[1113][Insufficient balance…]"）
  const rawMsg = String((data && (data.message || data.msg || (data.error && data.error.message))) || text || "");
  const bracket = /^\[(\d{3,5})\]/.exec(rawMsg);
  const code = Number((data && (data.code ?? (data.error && data.error.code))) || (bracket && bracket[1]) || 0);
  const msg = rawMsg;
  if (status === 402 || code === 1005 || code === 1113 || /insufficient|quota exhausted|balance|余额不足|额度|recharge/i.test(msg)) {
    return { status: 402, planLimit: true, message: msg || "额度已用完" };
  }
  // 3008/3009 是「在途并发已满」——不是失败也不是限流窗口，而是「还没轮到你」。
  // 必须带 busyCode 出去，让 server.cjs 走递进等待重试（BUSY_WAITS_MS 约 10s），
  // 而不是按普通 429 冷却账号（否则用户会频繁看到「渠道冷却中」，上游其实只是忙）。
  if ([3008, 3009].includes(code) || /concurrency limit exceeded/i.test(msg)) {
    return { status: 429, busyCode: [3008, 3009].includes(code) ? code : 3008, message: msg || "上游在途并发已满" };
  }
  if (status === 429 || [3002, 3010].includes(code)) return { status: 429, message: msg || "上游限流" };
  const isCaptcha = code === 3007 || /captcha|verify/i.test(msg) || /"code"\s*:\s*3007/.test(String(text || ""));
  if (isCaptcha) {
    return { status: 502, code: 3007, needCaptcha: true, message: "触发上游人机校验（阿里云验证码）：请在号池列表中点击该账号的「过码」按钮完成验证" };
  }
  if (status === 401 || status === 403 || [401, 1006, 3012].includes(code)) return { status: 401, message: msg || "凭证失效" };
  if (status === 400 || [3001, 3006, 3102].includes(code)) return { status: 400, message: msg || "参数错误" };
  return { status: status >= 400 && status < 600 ? status : 502, message: msg || `上游错误 ${status || code}` };
}

const zcode = {
  id: "zcode",

  cfg() {
    return rules.get("headers.json").zcode;
  },

  models() {
    const catalog = [...catalogMap("zcode").values()].map((m) => String(m.id));
    return unionIds(catalog, ["GLM-5.3", "GLM-5.3-Flash", "GLM-5.2"]);
  },

  /** 上游模型名大小写敏感（GLM-5.2 大写）：全小写 glm-* 归一为大写族，其余原样 */
  mapModel(model) {
    const m = String(model || "").trim();
    if (!/^glm-/i.test(m)) return m;
    if (/^GLM-/.test(m)) return m;
    return m
      .split("-")
      .map((seg, i) => (i === 0 ? seg.toUpperCase() : /^[a-z]+$/.test(seg) ? seg[0].toUpperCase() + seg.slice(1) : seg))
      .join("-");
  },

  /** 在线模型目录：billing/balance 的 balances[].capabilities "model:*" 提取（账号真实可用集） */
  async fetchModels(account, secrets) {
    const c = this.cfg();
    const url = `${c.billingBase}/billing/balance?app_version=${encodeURIComponent(c.appVersion)}&platform=${encodeURIComponent(c.platform)}`;
    const r = await httpJson(url, { method: "GET", headers: zcodeCtlHeaders(c, secrets, account) }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401) return { ok: false, message: "账号登录态失效（401），请重新登录" };
    const balances = r.data && r.data.data && Array.isArray(r.data.data.balances) ? r.data.data.balances : [];
    const ids = [];
    for (const b of balances) {
      for (const cap of Array.isArray(b && b.capabilities) ? b.capabilities : []) {
        const m = /^model:(.+)$/.exec(String(cap || ""));
        if (m && m[1] && !ids.includes(m[1])) ids.push(m[1]);
      }
    }
    if (!ids.length) return { ok: false, message: "上游未返回可用模型（balances 为空或无 capabilities）" };
    return {
      ok: true,
      models: ids.map((id) => {
        // 模态与上限都优先取官方客户端自带的元数据表（modelConfigRules；逐属性取最后定义值），
        // 取不到再退回通用嗅探/保守默认——别再硬编码 131072/8192（实测真实值为 1000000/128000，
        // 硬编码曾把长回答卡在 8192 造成 MAX_TOKENS 截断）
        const meta = zcodeLocal.resolveModelMeta(id);
        const fmt = (meta && meta.inputFormat) || null;
        const img = fmt && typeof fmt.supportsImage === "boolean" ? fmt.supportsImage : sniffImages(id);
        const caps = capsWithImages(img, { reasoning: true, tools: true });
        if (fmt && typeof fmt.supportsVideo === "boolean") caps.video = fmt.supportsVideo;
        if (fmt && typeof fmt.supportsPdf === "boolean") caps.pdf = fmt.supportsPdf;
        const ctx = (meta && meta.contextWindow) || 131072;
        const maxOut = (meta && meta.maxOutputTokens) || 8192;
        return { id, name: id, rate: null, capabilities: caps, contextLength: ctx, maxOutputTokens: maxOut };
      }),
    };
  },

  /** 对话主流程：OpenAI body → Anthropic 翻译 → 上游 SSE → OpenAI emit 桥。
   *  选路：有 coding-plan key（refresh_enc）优先 coding-plan（正式付费套餐），否则 start-plan
   *  （免费/领取的套餐）。双路兜底：coding-plan 402/欠费时若该号还有 jwt，就地带 jwt 重试
   *  start-plan 一次——号池里一份凭据两份额度，付费耗尽不应直接把号打死 */
  async chat({ account, secrets, model, body, emit, meta }) {
    const c = this.cfg();
    const convId = (meta && meta.conversationId) || util.stableConvId(body && body.messages) || "";
    // 会话 ID 只算一次，头（x-session-id）与 body（metadata.user_id.session_id）共用。
    // 上游按它校验 6–64 字符（1214），两处不一致或为空都会挂。见 zcodeSessionId 注释。
    const zcSid = zcodeSessionId(convId);
    // 三段式 system 的第三块要带「工作环境」段（官方 environment 形状）。
    // 取官方客户端会看到的信息：工作目录 / 是否 git 仓 / 平台 / 系统版本。
    // 取不到就不写那几行——不编造（多写的行同样会让形状偏离）。
    const zcodeEnvInfo = (() => {
      const nodeOs = require("node:os");
      const nodeFs = require("node:fs");
      const nodePath = require("node:path");
      const info = { platform: process.platform };
      try { info.osVersion = nodeOs.release(); } catch { /* ignore */ }
      try {
        const d = (meta && meta.workDir) || process.cwd();
        if (d) {
          info.cwd = d;
          let cur = d;
          for (let i = 0; i < 6; i++) {
            if (nodeFs.existsSync(nodePath.join(cur, ".git"))) { info.isGitRepo = true; break; }
            const up = nodePath.dirname(cur);
            if (up === cur) break;
            cur = up;
          }
          if (info.isGitRepo == null) info.isGitRepo = false;
        }
      } catch { /* ignore */ }
      return info;
    })();
    const doChat = async (plan) => {
      const provider = String((account && account.meta && account.meta.provider) || "zai");
      const base = plan === "coding-plan"
        ? (provider === "bigmodel" ? c.bigmodelAnthropicBase : c.zaiAnthropicBase)
        : c.startPlanAnthropicBase;
      const url = `${String(base).replace(/\/+$/, "")}/v1/messages`;
      const headers = zcodeLlmHeaders(c, account, secrets, plan, zcSid);
      // 挂载可能存在的一次性人机校验凭据（one-shot header）
      const pendingCap = getPendingCaptcha(account && account.id);
      if (pendingCap && pendingCap.verifyParam) {
        headers["X-Aliyun-Captcha-Verify-Param"] = String(pendingCap.verifyParam);
        if (pendingCap.region) headers["X-Aliyun-Captcha-Verify-Region"] = String(pendingCap.region);
      }
      const upstreamModel = this.mapModel(model);
      // Anthropic 协议必填 max_tokens：客户端（如 WorkBuddy）不传时，用官方客户端元数据表里
      // 该模型的上限兜底（GLM-5.3-Flash = 128000），避免被写死的 8192 硬截断成长回答 MAX_TOKENS
      const zmeta = zcodeLocal.resolveModelMeta(upstreamModel);
      const payload = zcodeAnthropic.toAnthropic(upstreamModel, body, {
        defaultMaxTokens: zmeta && zmeta.maxOutputTokens,
      });
      // 官方客户端检测（2026-11-06 重做）：start-plan 端点自 11-03 起要求**严格三段式**
      // 官方 system（3.17.2 文本 + 3 个 cache_control block），不是「前缀拼在最前面」。
      // 实测对照（同机同号）：旧前缀法 → 405/3012；三段式 → 200；文本对但单块 → 依旧 3012。
      // coding-plan 走另一上游，无需注入。见 zcodeOfficialSystem.cjs。
      if (plan === "start-plan") {
        payload.system = zcodeOfficialSystem.injectOfficialSystemBlocks(payload.system, {
          model: upstreamModel,
          provider: provider === "bigmodel" ? "bigmodel-api" : "zai-api",
          hasSkillTool: Array.isArray(payload.tools) && payload.tools.some((t) => t && t.name === "Skill"),
          envInfo: zcodeEnvInfo,
        });
      }
      // 官方流量规范（zcode-api E2e/UIo 逆向实证）：无论 coding-plan 还是 start-plan，
      // 官方客户端发送给 Anthropic 协议的 metadata.user_id 必须是特定结构的 JSON 字符串：
      // {"device_id":"<deviceMid>","account_uuid":"","session_id":"<sessionId>"}
      const mid = resolveAccountDeviceMid(account) || zcodeDeviceMid();
      // ⚠ metadata.user_id.session_id 必须与头里的 x-session-id **同一个值**（2026-11-07 实测）：
      //   上游把「请求任务 ID」按这个 session_id 校验 6–64 字符；空串或短 hash 会触发
      //   400 {"code":1214,"msg":"The request task ID length must be between 6 and 64 characters"}。
      //   故两边共用外层的 zcSid（chat 入口算一次），绝不各自算。
      payload.metadata = {
        user_id: JSON.stringify({
          device_id: mid || undefined,
          account_uuid: "",
          session_id: zcSid,
        }),
      };
      // 产出追踪：包一层 emit 观察 bridge 是否产出过「客户端可消费」的内容（正文/思考/工具调用）。
      // 只观察不改写——判定见下方空流判定；判据与 server.cjs 的 sentDelta 同源（hasConsumableDelta），
      // 因此只有 metadata/timing/usage 帧、或 message_start+message_stop 空内容的响应会被识别。
      let zcProduced = false;
      const bridge = zcodeAnthropic.createSseBridge((ev) => {
        if (ev && ev.type === "delta" && util.hasConsumableDelta(ev.delta)) zcProduced = true;
        emit(ev);
      });
      const result = { status: 200, planLimit: false };
      const payloadText = JSON.stringify(payload);
      let respPair;
      try {
        respPair = await fetchStream(url, { method: "POST", headers, body: payloadText, firstByteMs: firstByteBudgetMs(payloadText) });
      } catch (e) {
        // 非 2xx：错误体里可能带业务码，映射成 server.cjs 分类器认得的语义
        if (e && e.status) {
          const data = parseJson(e.body || "");
          const mapped = zcodeMapBizError(e.status, data, e.body);
          if (mapped.planLimit) result.planLimit = true;
          if (mapped.code === 3007 && account && account.id) {
            store.noteError(account.id, mapped.message);
          }
          const err = new Error(mapped.message);
          err.status = mapped.status;
          if (mapped.code) err.code = mapped.code;
          // 3008/3009：把 busyCode 带出去，server.cjs 据此走「还没轮到」的递进等待重试，
          // 而不是当普通 429 冷却账号。
          if (mapped.busyCode) err.busyCode = mapped.busyCode;
          err.zcodePlan = plan;
          throw err;
        }
        throw e;
      }
      // ⚠ 上游业务错误可能以 **HTTP 200 + JSON body** 返回（不是 SSE），例如额度未生效：
      //   HTTP 200  {"code":1005,"msg":"exceed quota limit","logid":"..."}
      // 这种响应 pumpSse 解析不出任何事件 → 被当成「空流」抛 502，丢失 1005=额度 语义。
      // 故在交给 SSE 泵之前先探一次：content-type 是 JSON（非 event-stream）就整体读出来按业务错处理。
      const zcCtype = String((respPair.resp.headers && respPair.resp.headers.get && respPair.resp.headers.get("content-type")) || "");
      if (zcCtype && !/event-stream/i.test(zcCtype)) {
        let zcRaw = "";
        try { zcRaw = await respPair.resp.text(); } catch { /* ignore */ }
        const zcData = parseJson(zcRaw);
        const zcMapped = zcodeMapBizError(200, zcData, zcRaw);
        if (zcMapped && (zcMapped.planLimit || zcMapped.code)) {
          if (zcMapped.planLimit) result.planLimit = true;
          const err = new Error(zcMapped.message);
          err.status = zcMapped.status;
          if (zcMapped.code) err.code = zcMapped.code;
          if (zcMapped.busyCode) err.busyCode = zcMapped.busyCode;
          err.zcodePlan = plan;
          throw err;
        }
      }
      // 同上：首个 SSE 事件到达即清 30s 首字节定时器，否则长回答（>30s）会在流中途被 abort
      let zcSettled = false;
      try {
        await pumpSse(respPair.resp, (event, raw) => {
          if (!zcSettled) {
            zcSettled = true;
            respPair.cancelTimer();
          }
          bridge.onEvent(event, raw);
        });
      } finally {
        respPair.cancelTimer();
      }
      if (bridge.result.planLimit) result.planLimit = true;
      // 空流判定（issue #73）：两种形态都算失败——
      //   ① 上游接受了请求（HTTP 200）却一个 SSE 事件都没发（zcSettled=false）；
      //   ② 有事件但没产出任何可用内容（zcProduced=false，如只有 metadata/usage 帧，
      //      或 message_start+message_stop 空内容）。
      // 此前两种都照样 return result（status:200/planLimit:false），于是 server.cjs 记为 200 成功
      // （0 token）→ applyCool 从不调用 → 账号不冷却、serverFails 不递增 → 号池每轮仍选中它
      // （credits 是旧缓存，跳过条件不成立）→ 死磕一个号。
      // 抛错后归入 classifyUpstream 的 server 类（502），noteServerError 连续 3 次熔断才真正生效。
      // 注意：判定用「收到过任意帧」+「产出过可消费内容」双条件，正常只发 metadata 帧的上游不受影响。
      // ⚠ 必须让位于「上游已明确报错」：
      //   · planLimit：额度耗尽 → coolAccount("credit") → exhausted 到次日 04:00（强于服务端异常）；
      //   · sawError（bridge.result 已提供）：上游已给出具体错误事件 → 必须交由 classifyUpstream
      //     按其 code 分类（如 4001 模型配置为空属 model_config，**不罚号**）。若被空流判定抢先抛
      //     502，这类「有 error 事件但无正文」的响应会被误归为 server 类而罚号。
      // ⚠ planLimit 不能在此静默 return，否则上游明确报的 1005（额度耗尽）会被当成
      //    「200 + 空内容」返回给客户端。实测（2026-11-06）：start-plan 在额度未到
      //    effective_at 时返回 HTTP 200 + {"code":1005,"msg":"exceed quota limit"}，
      //    若这里直接放行，客户端只看到空回复、号池也拿不到 402 语义。
      //    故 planLimit 时也抛，交给 classifyUpstream 归 402 → coolAccount("credit")。
      // ⚠ 这里**不要**因 planLimit 直接抛：上游在 SSE 流里发 error 事件（如 1005 /
      //   insufficient balance）时，语义应由 server.cjs 的分类器按 planLimit 处理
      //   （→ coolAccount("credit") 到次日 04:00）。若在此抢先抛，planLimit 标志会丢，
      //   变成普通 402/502 冷路径，与 T25d 的既有约定冲突。
      //   真正需要抛的是「HTTP 200 + JSON body」（非 SSE）那条路径——见上方 zcCtype 分支，
      //   那里已按 zcodeMapBizError 完整处理。
      if (!result.planLimit && !bridge.result.sawError && (!zcSettled || !zcProduced)) {
        throw Object.assign(new Error(zcSettled
          ? "上游返回了事件但没有任何可用内容（空响应，通常为余额耗尽/账号被限）"
          : "上游接受了请求但未返回任何事件（空流，通常为余额耗尽/账号被限）"), {
          status: 502,
          emptyStream: true,
        });
      }
      return result;
    };

    if (secrets.refreshToken) {
      try {
        return await doChat("coding-plan");
      } catch (e) {
        // 付费套餐欠费/额度尽（402/1113）：若该号还有 jwt，带 jwt 重试 start-plan 一次
        if ((e && e.status === 402) && secrets.token) {
          try {
            return await doChat("start-plan");
          } catch (e2) {
            throw e2;
          }
        }
        throw e;
      }
    }
    return doChat("start-plan");
  },

  /**
   * 额度查询（双通道）：jwt 在 → zai billing（balance + current 合并）；
   * jwt 缺失但有 coding-plan key → bigmodel monitor quota/limit。
   * 429 退避 [0.5,1.5,4]s；全员 401 时等 1.5s 重试一次（新账号服务端激活延迟的实证口径）。
   */
  async queryCredits(account, secrets) {
    const c = this.cfg();
    if (secrets.token && secrets.refreshToken) {
      const [rj, ra] = await Promise.all([
        this.queryCreditsByJwt(account, secrets, c).catch((e) => ({ error: String((e && e.message) || e) })),
        this.queryCreditsByApiKey(account, secrets, c).catch((e) => ({ error: String((e && e.message) || e) })),
      ]);
      // 若 API Key 成功：绝不报 authError 误判停用好号，且合并两路额度（上游 merge_parts）
      if (ra && !ra.authError && !ra.error) {
        const totalCredits = (Number(ra.credits) || 0) + (!rj.authError && !rj.error ? (Number(rj.credits) || 0) : 0);
        const exp = [ra.expiresAt, (!rj.authError && !rj.error ? rj.expiresAt : 0)].filter((t) => t > Date.now());
        return {
          credits: totalCredits,
          expiresAt: exp.length ? Math.min(...exp) : 0,
          raw: { jwt: rj.raw, apiKey: ra.raw, jwtAuthError: !!rj.authError },
        };
      }
      if (rj && !rj.authError && !rj.error) return rj;
      // 两路均明确 401/authError 才终判凭据失效
      if (rj.authError && ra.authError) return { authError: true, message: "ZCode 凭证失效（JWT 与 API Key 均失效）" };
      return { error: rj.error || ra.error || "额度查询失败" };
    }
    if (secrets.token) return this.queryCreditsByJwt(account, secrets, c);
    if (secrets.refreshToken) return this.queryCreditsByApiKey(account, secrets, c);
    return { authError: true, message: "该账号没有任何可用凭据" };
  },

  async queryCreditsByJwt(account, secrets, c) {
    const qs = `app_version=${encodeURIComponent(c.appVersion)}&platform=${encodeURIComponent(c.platform)}`;
    const headers = zcodeCtlHeaders(c, secrets, account);
    const delays = [0, 500, 1500, 4000];
    let last = null;
    for (let i = 0; i < delays.length; i++) {
      if (delays[i]) await new Promise((r) => setTimeout(r, delays[i]));
      const [rb, rc] = await Promise.all([
        httpJson(`${c.billingBase}/billing/balance?${qs}`, { method: "GET", headers }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) })),
        httpJson(`${c.billingBase}/billing/current?${qs}`, { method: "GET", headers }).catch(() => ({ ok: false, status: 0, data: null })),
      ]);
      if (rb.status === 401 || rb.status === 403) {
        last = { authError: true };
        continue; // 退避后重试；末尾仍 401 交给「激活延迟」终判
      }
      if (rb.status === 429) {
        last = { error: "额度接口限流（429），已退避重试" };
        continue;
      }
      const data = rb.data && (rb.data.data || rb.data);
      if (!rb.ok || !data) {
        last = { error: `额度查询失败：HTTP ${rb.status || 0}${rb.message ? " " + rb.message : ""}` };
        break;
      }
      const balances = Array.isArray(data.balances) ? data.balances : [];
      const credits = balances.reduce((sum, b) => sum + (Number(b ? (b.remaining_units ?? b.remainingUnits) : 0) || 0), 0);
      const futureExpiries = balances.map((b) => util.toMs(b && (b.expires_at ?? b.expiresAt))).filter((t) => t > Date.now());
      const expiresAt = futureExpiries.length ? Math.min(...futureExpiries) : 0;
      const cur = rc.data && (rc.data.data || rc.data);
      const plans = Array.isArray(data.plans) ? data.plans : Array.isArray(cur && cur.plans) ? cur.plans : [];
      // 全部为空且 401 之外的「空响应」可能是新账号激活延迟：与 401 场景共用一次终判重试
      if (!balances.length && !plans.length && i < delays.length - 1) {
        last = { error: "额度数据为空（新账号可能激活延迟）" };
        continue;
      }
      const packages = zcodeCreditPackages(balances, plans);
      return { credits, expiresAt, packages, raw: { balances: balances.length, plans: plans.length } };
    }
    // 终判：全程 401 → 最后再等 1.5s 用同一 jwt 试一次，仍 401 才算凭证失效
    if (last && last.authError) {
      await new Promise((r) => setTimeout(r, 1500));
      const qs2 = `app_version=${encodeURIComponent(c.appVersion)}&platform=${encodeURIComponent(c.platform)}`;
      const r2 = await httpJson(`${c.billingBase}/billing/balance?${qs2}`, { method: "GET", headers: zcodeCtlHeaders(c, secrets, account) }).catch(() => ({ status: 0 }));
      if (r2.status === 401 || r2.status === 403) return { authError: true };
    }
    return last && last.error ? { error: last.error } : last && last.authError ? { authError: true } : { error: "额度查询失败" };
  },

  async queryCreditsByApiKey(account, secrets, c) {
    const r = await httpJson(c.monitorQuotaUrl, {
      method: "GET",
      headers: { "content-type": "application/json", authorization: `Bearer ${secrets.refreshToken}` },
    }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { authError: true };
    const data = r.data && (r.data.data || r.data);
    if (!r.ok || !data) return { error: `额度查询失败：HTTP ${r.status || 0}${r.message ? " " + r.message : ""}` };
    const limits = Array.isArray(data.limits) ? data.limits : [];
    const credits = limits.reduce((sum, l) => sum + (Number(l && l.remaining) || 0), 0);
    const resets = limits.map((l) => util.toMs(l && l.nextResetTime)).filter((t) => t > Date.now());
    return { credits, expiresAt: resets.length ? Math.min(...resets) : 0, raw: { level: data.level || "" } };
  },

  /** 领取奖励状态 = claim preview：列出当前可领套餐（周末包等） */
  async checkinStatus(account, secrets) {
    const c = this.cfg();
    if (!secrets.token) return { ok: false, message: "该账号无 zcodejwt 凭据（仅 coding-plan key 不支持领取）" };
    const url = `${c.billingBase}/billing/preview?app_version=${encodeURIComponent(c.appVersion)}&platform=${encodeURIComponent(c.platform)}`;
    const r = await httpJson(url, { method: "GET", headers: zcodeCtlHeaders(c, secrets, account) }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401) return { ok: false, message: "凭证失效，请重新登录" };
    if (r.status === 404) return { ok: true, unavailable: true, message: "当前没有可领取的奖励活动" };
    const data = r.data && (r.data.data || r.data);
    const plans = Array.isArray(data && data.plans) ? data.plans : [];
    if (!r.ok) return { ok: false, message: `查询失败 HTTP ${r.status}${r.message ? " " + r.message : ""}` };
    if (!plans.length) return { ok: true, unavailable: true, message: "当前没有可领取的奖励活动" };
    return {
      ok: true,
      checkedIn: false,
      plans: plans.map((p) => ({ planId: String(p.plan_id || ""), name: String(p.name || ""), description: String(p.description || ""), priority: Number(p.priority) || 0, endsAt: util.toMs(p.ends_at) })),
      message: `有 ${plans.length} 个可领取的奖励套餐`,
    };
  },

  /**
   * 领取奖励（checkin 语义映射）：preview 取最高优先级套餐 → 验证码配置判定 → claim。
   * 验证码二段流：captcha 未携带且上游启用验证码时返回 {needCaptcha:true, plan}，
   * 由编排层（index.cjs checkinBatch）弹验证码窗拿 verifyParam 后带 opts.captcha 重调。
   */
  async checkin(account, secrets, opts) {
    const c = this.cfg();
    if (!secrets.token) return { ok: false, message: "该账号无 zcodejwt 凭据，无法领取" };
    const qs = `app_version=${encodeURIComponent(c.appVersion)}&platform=${encodeURIComponent(c.platform)}`;
    const headers = zcodeCtlHeaders(c, secrets, account);

    // ① 选定套餐：调用方指定 planId，否则 preview 取最高优先级
    let planId = String((opts && opts.planId) || "");
    if (!planId) {
      const st = await this.checkinStatus(account, secrets);
      if (!st.ok) return st;
      if (st.unavailable) return { ok: true, already: true, message: st.message };
      const top = [...(st.plans || [])].sort((a, b) => (b.priority || 0) - (a.priority || 0))[0];
      if (!top || !top.planId) return { ok: true, already: true, message: "当前没有可领取的奖励活动" };
      planId = top.planId;
    }

    // ② 验证码判定：上游启用且未携带 verifyParam → 交编排层弹窗过码（不自动求解）
    let captcha = (opts && opts.captcha) || null;
    if (!captcha) {
      const cfgR = await httpJson(`${c.clientConfigsUrl}?${qs}`, { method: "GET", headers }).catch(() => null);
      const cc = cfgR && cfgR.data && cfgR.data.data && cfgR.data.data.configs && cfgR.data.data.configs.captcha;
      if (cc && cc.enabled && cc.sceneId) {
        return {
          ok: false,
          needCaptcha: true,
          planId,
          captcha: { sceneId: String(cc.sceneId), prefix: String(cc.prefix || ""), region: String(cc.region || "") },
          message: "领取需要完成一次人机校验（滑块/点选），请在弹出的验证窗口中完成",
        };
      }
    }

    // ③ 激活事件上报（官方客户端 claim 前的固定动作，提升领取资格；失败不阻断）
    const mid = resolveAccountDeviceMid(account);
    for (const event of ["app_launch", "app_daily_active"]) {
      httpJson(c.eventReportUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ event, user_id: account && account.uid || "", device_mid: mid, app_version: c.appVersion, platform: c.platform }),
      }).catch(() => {});
    }

    // ④ claim
    const claimHeaders = { ...headers };
    if (captcha && captcha.verifyParam) {
      claimHeaders["X-Aliyun-Captcha-Verify-Param"] = String(captcha.verifyParam);
      if (captcha.region) claimHeaders["X-Aliyun-Captcha-Verify-Region"] = String(captcha.region);
    }
    const r = await httpJson(`${c.billingBase}/billing/claim`, {
      method: "POST",
      headers: claimHeaders,
      body: JSON.stringify({ plan_id: planId }),
    }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    const data = r.data && (r.data.data || r.data);
    const code = Number((r.data && r.data.code) || 0);
    if (r.status === 401) return { ok: false, message: "凭证失效，请重新登录" };
    if (code === 3007) {
      // verifyParam 被拒：编排层应重新弹窗
      return { ok: false, needCaptcha: true, planId, captcha: { sceneId: (opts && opts.captcha && opts.captcha.sceneId) || "" }, message: "人机校验未通过，请重试" };
    }
    if (code === 1005 || code === 1003) {
      const endsAt = util.toMs(data && (data.ends_at || (data.plan && data.plan.ends_at)));
      return { ok: true, already: true, nextAt: endsAt || 0, message: endsAt ? `已领取过，下次窗口 ${new Date(endsAt).toLocaleString("zh-CN")}` : "已领取过（已达上限）" };
    }
    if (code === 1004) {
      // 设备指纹被消耗（本周已有领取记录打在这枚 X-Device-Mid 上）：资格判定是
      // 「账号本周未领 ∧ 指纹本周未被消耗」，preview 能出套餐但 claim 必被挡。
      // 唯一出路是给该账号换一枚全新设备指纹——号池页「指纹修复」一键完成
      return { ok: false, deviceBurned: true, message: "设备指纹本周已被消耗（1004）：请到号池工具栏点「指纹修复」给该账号换新指纹后重试" };
    }
    if (r.ok && code === 0) return { ok: true, claimed: true, message: "领取成功" };
    return { ok: false, message: (r.data && (r.data.message || r.data.msg)) || r.message || `领取失败 HTTP ${r.status}` };
  },

  /** 加油包语义在 zcode 即领取奖励（与 checkin 同路径） */
  async trial(account, secrets, opts) {
    return this.checkin(account, secrets, opts);
  },

  /** zcodejwt 无 exp（长期有效）、coding-plan key 不过期：没有可刷新的东西，诚实返回。
   *  401 语义由 credits/server 落入 relogin 计数，引导用户重新 OAuth 登录或本机导入 */
  async refreshToken() {
    return { ok: false, expired: true, message: "ZCode 凭据长期有效（无自动刷新端点）；凭证失效时请重新 OAuth 登录或从本机软件导入" };
  },

  /** 账号信息（导入/OAuth 后补全 uid/昵称）：jwt 本地解 payload，user_info 由调用方从凭证快照补 */
  async userInfo(token) {
    const uid = zcodeLocal.uidFromJwt(token);
    return { uid, name: uid ? `ZCode ${uid.slice(0, 6)}` : "ZCode 账号" };
  },

  /**
   * 独立人机校验（过码）：从 client/configs 获取 captcha 配置，
   * 弹窗跑阿里云验证码拿到 verifyParam，并向服务端上报/核销，解除风控限制。
   */
  async solveCaptcha(account, secrets) {
    const c = this.cfg();
    if (!secrets.token) return { ok: false, message: "该账号无 zcodejwt 凭据，无法进行人机校验" };
    const qs = `app_version=${encodeURIComponent(c.appVersion)}&platform=${encodeURIComponent(c.platform)}`;
    const headers = zcodeCtlHeaders(c, secrets, account);

    // ① 获取验证码配置（sceneId、region、prefix）
    const cfgR = await httpJson(`${c.clientConfigsUrl}?${qs}`, { method: "GET", headers }).catch(() => null);
    const cc = cfgR && cfgR.data && cfgR.data.data && cfgR.data.data.configs && cfgR.data.data.configs.captcha;
    const sceneId = (cc && cc.sceneId) || (c.captcha && c.captcha.sceneId) || "";
    if (!sceneId) {
      return { ok: false, message: "上游未返回验证码配置（sceneId 为空），请稍后重试" };
    }
    const captchaCfg = {
      sceneId: String(sceneId),
      prefix: String((cc && cc.prefix) || ""),
      region: String((cc && cc.region) || "cn"),
    };

    // ② 调起人机校验（桌面 = 沙箱验证窗；无图形环境返回 needCaptcha，由调用方如实标记人工）
    const cap = await platform.solveCaptcha(captchaCfg, { forceShow: true });
    if (!cap.ok) {
      return { ok: false, message: cap.message || "人机校验未完成" };
    }

    // ③ 激活事件上报（提升风控信誉）
    const mid = resolveAccountDeviceMid(account);
    for (const event of ["app_launch", "app_daily_active"]) {
      httpJson(c.eventReportUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ event, user_id: (account && account.uid) || "", device_mid: mid, app_version: c.appVersion, platform: c.platform }),
      }).catch(() => {});
    }

    // ④ 向 billing/claim 尝试核销验证码（即使套餐已领过或无套餐，带着 Header 请求也可核销验证码提升信誉）
    try {
      const claimHeaders = { ...headers, "X-Aliyun-Captcha-Verify-Param": String(cap.verifyParam) };
      if (cap.region) claimHeaders["X-Aliyun-Captcha-Verify-Region"] = String(cap.region);
      await httpJson(`${c.billingBase}/billing/claim`, {
        method: "POST",
        headers: claimHeaders,
        body: JSON.stringify({ plan_id: "verify" }),
      }).catch(() => {});
    } catch { /* 忽略核销错误 */ }

    // ⑤ 写入短期内存 token，供下一次聊天请求直接带上
    setPendingCaptcha(account.id, {
      verifyParam: cap.verifyParam,
      region: cap.region || captchaCfg.region,
      expireAt: Date.now() + 5 * 60000,
    });

    return { ok: true, verifyParam: cap.verifyParam, message: "人机校验通过，账号已恢复可用" };
  },
};

// ===== 适配器契约（新增/维护渠道必读）=====
// 必需方法（缺失在启动期就报错，绝不留到运行期 "ad.chat is not a function"）：
//   cfg()           渠道配置（rules/headers.json 等，含网关地址）
//   models()        静态兜底模型清单（string[]，可为空数组——清单来自拉取目录时）
//   chat(ctx)       对话转发：{ account, secrets, model, body, emit, meta }，事件经 emit 回流
//   queryCredits()  余额查询：(account, secrets) → { credits, expiresAt }
// 推荐方法（现有 9 渠道全有；缺省时调用点各自守卫/降级）：
//   fetchModels / checkin / checkinStatus / refreshToken
// 可选方法（调用点均有 typeof 守卫或降级分支）：
//   trial / userInfo / mapModel / rewriteBody / solveCaptcha / claimOnboarding /
//   fetchModelsPublic / fetchModelsOnce / chatOnce …
// 可选扩展点：
//   stateful() + chatSession(ctx)  会话式转发：一次客户端请求 = 多个上游请求 + 协议翻译时声明
//     stateful() 返回 true，server 改走 chatSession（ctx 同 chat，不再走单发 chat）；缺省单发。
//   classifyError(e)  渠道私有业务码分类：返回 { kind, switchable, status } 走渠道级分类，
//     返回 null/undefined 走通用 classifyUpstream。注意 4008/11102 等码**跨渠道共用**
//     （trae/workbuddy/qoder 都会回），不要把它们搬进单个渠道的 classifyError。
// 命名约定：请求头方法统一 headers()。新增渠道步骤：
//   ① store.cjs 的 CHANNELS 加一行（含 display/domain/costTier）
//   ② 本文件实现适配器并挂到 ADAPTERS（必需方法缺失启动期即抛错）
//   ③ rules/headers.json 等规则文件加渠道配置
//   ④ 前端 format.ts 补 CHANNEL_NAMES / checkinLabels / balanceUnit 等展示文案
//   ⑤ tools/ 自测补注册断言（双表一致性由 consistencyReport 兜底，漏挂即自测失败）
const REQUIRED_ADAPTER_METHODS = ["cfg", "models", "chat", "queryCredits"];

/** 契约断言：必需方法缺失即抛错（启动期 fail-fast，而非运行期 TypeError） */
function assertAdapterContract(channel, ad) {
  for (const m of REQUIRED_ADAPTER_METHODS) {
    if (typeof (ad && ad[m]) !== "function") {
      throw new Error(`渠道 ${channel} 缺少必需的适配器方法 ${m}()（契约见 adapters.cjs 顶部注释块）`);
    }
  }
}

// ===== 自定义提供商：通用 OpenAI 兼容适配器（按 agents 行动态实例化，一张表行 = 一个上游端点） =====

/** extraBody 深合并：只递归普通对象，数组与标量整体替换。
 *  拼接语义会让用户写 {"stop":["a"]} 时拿到意外的并集，替换语义才可预测。 */
function deepMerge(base, patch) {
  if (patch === undefined) return base;
  if (!isPlainObj(base) || !isPlainObj(patch)) return patch;
  const out = { ...base };
  for (const k of Object.keys(patch)) out[k] = deepMerge(base[k], patch[k]);
  return out;
}
function isPlainObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 用户 extraBody 里允许落到上游的键。这张白名单的存在理由不是「上游会忽略未知字段」——
 *  严格端点对未知参数回 400，那会把整条渠道打成不可用，而客户端只会看到"打不通"。
 *  后续每加一档协议形态都要在这里补它自己那一行，与出站互转模块同时补，缺一不可。 */
const NATIVE_KEYS_BY_KIND = {
  openai_compat: ["parallel_tool_calls"],
};

/** 覆盖权从低到高：上游请求形 < 用户在提供商里手填的 extraBody。
 *  最后一级必须最高，否则用户没法用配置把某个字段按住。
 *  被白名单挡下的键如实写日志——静默丢才是问题，语义损失本身是设计里认下的。 */
function withNative(request, body, kind, row) {
  const src = body && body.extraBody;
  const native = {};
  const dropped = [];
  if (isPlainObj(src)) {
    const allow = NATIVE_KEYS_BY_KIND[kind] || [];
    for (const [k, v] of Object.entries(src)) {
      if (allow.includes(k)) native[k] = v;
      else dropped.push(k);
    }
  }
  if (dropped.length) console.warn(`[gateway] ${kind} 形态上游没有这些协议原生字段，已丢弃: ${dropped.join("、")}`);
  const merged = Object.keys(native).length ? deepMerge(request, native) : request;
  return deepMerge(merged, row.extraBody || {});
}

/** models_json 条目归一：字符串 = 裸模型名（上游同名）；对象 = 带元数据与别名。
 *  {model(客户端裸名), upstream(上游真名，缺省=model), name/rate/capabilities/contextLength/maxOutputTokens} */
function compatModelEntries(row) {
  const out = [];
  for (const m of Array.isArray(row.models) ? row.models : []) {
    if (typeof m === "string") {
      if (m.trim()) out.push({ client: m.trim(), upstream: m.trim(), entry: null });
      continue;
    }
    if (!isPlainObj(m) || !m.model) continue;
    const client = String(m.model).trim();
    if (!client) continue;
    out.push({ client, upstream: String(m.upstream || client).trim(), entry: m });
  }
  return out;
}

/** 提供商模型的 catalog 形状（与内置渠道的 catalogMap 同构）：合并目录那一步按 `entry.id` 在
 *  `catMaps[entry.sources[0]]` 里查元数据，而提供商条目的 id 是带前缀的 `slug/client`，所以两种键
 *  都铺上（带前缀的给合并目录查，裸名给只知道自己模型清单的调用方用）。
 *  提供商因此走的是与内置渠道完全同一条富化路径，不第二套实现。 */
function providerCatalogMap(row) {
  const map = new Map();
  for (const e of compatModelEntries(row)) {
    const m = e.entry || {};
    const meta = {
      id: e.client,
      name: m.name || undefined,
      rate: m.rate != null ? m.rate : undefined,
      capabilities: m.capabilities || {},
      contextLength: Number(m.contextLength) || 0,
      maxOutputTokens: Number(m.maxOutputTokens) || 0,
    };
    map.set(e.client.toLowerCase(), meta);
    map.set(`${row.id}/${e.client}`.toLowerCase(), meta);
  }
  return map;
}

/** 限流措辞（429 语义：现在慢一点，短退避换号即可）。刻意**不含裸 quota**——
 *  中转站大量用 "rate limit quota exceeded" / "requests per minute quota exceeded" 报限流。 */
const RATE_LIMIT_HINT = /rate[_ ]?limit|too many requests|requests per (minute|second)|请求过于频繁|限流|\brpm\b|\btpm\b/i;
/** 欠费措辞（402 语义：这个号没钱了，才该 coolAccount("credit") 冷却到次日）。
 *  OpenAI 官方的 insufficient_quota 与「You exceeded your current quota」配的是 429 码，
 *  但语义确实是欠费，故按措辞收在这里——所以判序必须是「先限流措辞、再欠费措辞」。 */
const BILLING_HINT = /insufficient_quota|insufficient[_ ]?balance|quota[_ ]?exhausted|quota[_ ]?exceeded|exceeded[^.]{0,24}quota|out of credits|no credits|balance|exhausted|欠费|余额|积分不足|积分耗尽/i;

/** 上游错误 → HTTP 语义。中转站的错误体形状远比内置渠道散，这里只认 OpenAI 形状 + 常见措辞：
 *  余额/配额类判 402（换号）、鉴权类判 401（冷却该 Key）、其余按码透传，认不出的一律 502（可换号）。 */
function statusFromCompatError(errObj, data) {
  const raw = String((errObj && (errObj.type || errObj.code)) || "");
  const msg = String((errObj && errObj.message) || (data && data.message) || "");
  const text = `${raw} ${msg}`;
  // 限流必须排在欠费之前：原来只按裸 "quota" 判 402，把 "rate limit quota exceeded" 这类
  // 限流也算成欠费 → planLimit → pool.coolAccount("credit") 把账号冷却到次日 04:00，
  // 一个好号被按「没余额」静默跳过一整天，池子可用容量骤降（本 PR 复查发现）。
  // 两条正则互斥：限流那条不含裸 quota，欠费那条含 insufficient_quota
  if (RATE_LIMIT_HINT.test(text)) return 429;
  if (BILLING_HINT.test(text)) return 402;
  if (/auth|api[_ ]?key|invalid[_ ]?key|unauthorized/i.test(text)) return 401;
  const n = Number(errObj && errObj.code);
  if (n === 429 || n === 401 || n === 404 || n === 400 || n === 402 || (n >= 500 && n < 600)) return n;
  return 502;
}

/** 出站端点统一在这里拼：`base_url` 存的是**不含 /v1 的根**（归一化侧保证），所以 /v1 必须由这里补。
 *  真机实测（一家只开 /v1/messages 的中转站）：只拼 leaf 会打到它的前端页面——回 200 + text/html，
 *  比 404 更难归因。规则只写这一处：换协议只换 leaf。 */
function compatUrl(base, leaf) {
  // 完整端点形态（normalizeBaseUrl 不剥裸 /chat/completions）：该站点不挂 /v1 前缀，
  // chat 主链路直用 base；其余 leaf 无从推导，退回「剥掉叶子再补 /v1/leaf」——
  // 辅助端点（models 探测等）在纯根挂载站上本就常缺，可达性让位于对话主链路
  if (/\/chat\/completions$/i.test(base)) {
    if (leaf === "chat/completions") return base;
    return `${base.replace(/\/chat\/completions$/i, "")}/v1/${leaf}`;
  }
  return `${base}/v1/${leaf}`;
}

function makeOpenaiCompat(row, opts) {
  const entries = compatModelEntries(row);
  const chatUrl = compatUrl(row.baseUrl, "chat/completions");
  // 首字节预算函数可注入（opts.firstByteBudgetMs），只为自测能把 30s 缩短到秒级复现
  // 「首事件不解除预算 → 长回答被掐断」这条现场；生产路径一律用模块内那份口径。
  // 与 autoclawDeps 注入 firstByteBudgetMs 是同一个先例，不新造第二套预算算法
  const budgetOf = opts && typeof opts.firstByteBudgetMs === "function" ? opts.firstByteBudgetMs : firstByteBudgetMs;
  // 客户端名 → 上游真名 / → 条目。别名与模型名同等参与解析（别名不进 /v1/models，
  // 但客户端拿它发请求必须能命中），所以两张表都要把 aliases 铺进去。
  const upstreamByClient = new Map();
  const entryByClient = new Map();
  for (const e of entries) {
    upstreamByClient.set(e.client.toLowerCase(), e.upstream);
    entryByClient.set(e.client.toLowerCase(), e);
    for (const a of (e.entry && Array.isArray(e.entry.aliases) ? e.entry.aliases : [])) {
      const k = String(a || "").toLowerCase();
      if (!k) continue;
      upstreamByClient.set(k, e.upstream);
      entryByClient.set(k, e);
    }
  }
  /** 剥掉自家的 `slug/` 前缀（那是路由信息，上游听不懂） */
  const stripPrefix = (clientModel) => {
    const s = String(clientModel || "");
    return s.slice(0, row.id.length + 1).toLowerCase() === `${row.id}/`.toLowerCase() ? s.slice(row.id.length + 1) : s;
  };
  return {
    /** 提供商没有 rules/headers.json 那套 UA/指纹伪装：头 = 标准 JSON + Bearer + 用户自定义覆盖 */
    headers(secrets) {
      const h = {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${secrets.token || ""}`,
      };
      for (const [k, v] of Object.entries(row.extraHeaders || {})) h[String(k)] = String(v);
      return h;
    },

    /** 客户端模型名 → 上游真名：先剥自家的 `slug/` 前缀，再查条目配的 upstream（模型名与别名同表）。
     *  目录外模型原样透传：用户显式点名了提供商，而中转站实际开放的模型常常领先于它的清单
     *  （内置渠道同款"透传试错"语义）。 */
    upstreamFor(clientModel) {
      const s = stripPrefix(clientModel);
      return upstreamByClient.get(s.toLowerCase()) || s;
    },

    /** 客户端模型名（或别名）→ 该条目的元数据；查不到回 null，调用方按"无目录元数据"处理 */
    entryFor(clientModel) {
      return entryByClient.get(stripPrefix(clientModel).toLowerCase()) || null;
    },

    /** 该客户端模型名可用的上游名有序列表：主 upstream 在前，upstreamFallbacks 依次在后。
     *  用于「同一家上游某个模型名不可用时换名重发」——与跨渠道故障转移正交。 */
    upstreamChainFor(clientModel) {
      const e = entryByClient.get(stripPrefix(clientModel).toLowerCase());
      if (!e) return null;
      const list = [e.upstream];
      for (const u of (e.entry && Array.isArray(e.entry.upstreamFallbacks) ? e.entry.upstreamFallbacks : [])) {
        const s = String(u || "").trim();
        if (s && !list.some((x) => x.toLowerCase() === s.toLowerCase())) list.push(s);
      }
      return list;
    },

    /** 渠道级错误分类：中转站的「该模型在这家上游不可用」（400 model_unavailable / 11158 等）。
     *  它不是账号问题（换号也没用），也不是参数问题（换个模型就能用）——按 model_config 档
     *  （switchable、不罚号、不记错）处理，交给外层继续换渠道；否则 400 会被通用分类判成 fatal，
     *  整条链终止，连 trae/workbuddy 都兜不住。 */
    classifyError(e) {
      if (!e) return null;
      const text = `${e.body || ""} ${e.message || ""}`;
      if (/model_unavailable|model not allowed for account type|\b11158\b/i.test(text)) {
        return { kind: "model_config", switchable: true, status: 502 };
      }
      return null;
    },

    models() {
      return entries.map((e) => e.client);
    },

    modelEntries() {
      return entries;
    },

    /** 拉上游自己的清单（GET {base}/v1/models）：中转站大多支持，失败如实回错，
     *  由 UI 引导手填——真没有模型目录接口的站是少数，替上游预判会拒掉有能力的那批。
     *  形参沿用本文件所有适配器同一条 fetchModels(account, secrets) 调用面，不另立一套。 */
    async fetchModels(account, secrets) {
      const r = await httpJson(compatUrl(row.baseUrl, "models"), { method: "GET", headers: this.headers(secrets || {}) })
        .catch((e) => ({ ok: false, status: 0, data: null, text: String((e && e.message) || e) }));
      if (!r.ok) {
        return {
          ok: false,
          message: `HTTP ${r.status || 0} ${(r.text || "").slice(0, 200)}` +
            (r.status === 404 ? "（该上游没有模型目录接口，请在模型清单里手填）" : ""),
        };
      }
      const list = (r.data && (Array.isArray(r.data) ? r.data : r.data.data)) || [];
      const models = list.map((m) => String((m && (m.id ?? m.model ?? m.name)) || "")).filter(Boolean);
      // 上游 /v1/models 常带完整元数据（context_length / max_output_tokens / supports_* / credits）。
      // 一并回传，让「从上游拉取」能自动填参数——用户不用再手工核对这些数字。
      // 仍保留 models 数组（纯 id）：现有 UI 与自测都依赖它，这一路零行为变化。
      const meta = {};
      for (const m of list) {
        const id = String((m && (m.id ?? m.model ?? m.name)) || "").trim();
        if (!id) continue;
        meta[id] = {
          ...(m.name ? { name: String(m.name).slice(0, 64) } : {}),
          ...(m.context_length != null ? { contextLength: Number(m.context_length) || 0 } : {}),
          ...(m.max_output_tokens != null ? { maxOutputTokens: Number(m.max_output_tokens) || 0 } : {}),
          ...(m.credits != null ? { credits: String(m.credits) } : {}),
          ...(m.supports_reasoning != null ? { supportsReasoning: !!m.supports_reasoning } : {}),
          ...(m.supports_tool_call != null ? { supportsTools: !!m.supports_tool_call } : {}),
          ...(m.supports_images != null ? { supportsImages: !!m.supports_images } : {}),
          ...(Array.isArray(m.reasoning_supported_efforts) ? { supportedEfforts: m.reasoning_supported_efforts.map(String) } : {}),
          ...(m.reasoning_default_effort ? { defaultEffort: String(m.reasoning_default_effort) } : {}),
        };
      }
      return { ok: true, models, meta };
    },

    /** 思考档位按该模型声明的支持集降级（与内置渠道同一个 util，档位词表也同源）：
     *  客户端要 low 而上游只有 medium/high 时，透传过去是一个 400，降级才可用。 */
    applyReasoning(model, out) {
      const entry = this.entryFor(model);
      util.normalizeReasoningEffort(out, entry && entry.entry && entry.entry.reasoning);
      return out;
    },

    rewriteBody(model, body) {
      const out = { ...(body || {}) };
      out.model = this.upstreamFor(model);
      out.stream = true; // 一律流式打上游，非流式由 server 侧 Aggregator 本地聚合（见 chat() 注释）
      if (!isPlainObj(out.stream_options)) out.stream_options = {};
      out.stream_options.include_usage = true;
      this.applyReasoning(model, out);
      // 网关自己注入的内部字段，上游不认（内置渠道同款剔除清单）
      delete out.conversation_id;
      delete out.conversationId;
      delete out.prompt_cache_key;
      // 内部载体不能外泄：跟着 {...body} 原样发给上游，上游会收到一个字面叫 extraBody 的未知字段
      delete out.extraBody;
      return withNative(out, body, "openai_compat", row);
    },

    /** 覆盖 rewriteBody 里的 upstream：用于上游名降级链的第 2..N 次尝试 */
    rewriteBodyWith(model, body, upstreamName) {
      const out = this.rewriteBody(model, body);
      if (upstreamName) out.model = upstreamName;
      return out;
    },

    async chat(ctx) {
      return this.chatOpenai(ctx);
    },

    /** OpenAI 协议 1:1 透传；带**同渠道上游名降级链**：
     *  主 upstream 报「模型不可用」（中转站 model_unavailable / 上游 11158 这类**换号也没用**的错误）
     *  时，按 upstreamFallbacks 换下一个上游名重发，仍走同一个 Key。这样
     *  `global:deepseek-v4.1-flash` 挂掉能立刻落到 `cn:deepseek-v4.1-flash`，
     *  而不是把整个渠道判死、跳到别的渠道去。
     *  只对「模型不可用」这一档降级：限流/欠费/鉴权是账号或额度问题，换模型名救不了。 */
    async chatOpenai({ secrets, model, body, emit }) {
      const fullChain = this.upstreamChainFor(model) || [this.upstreamFor(model)];
      // 上游名冷却：刚报过 model_unavailable 的上游名在冷却期内直接跳过，
      // 下一次请求直接走 upstreamFallbacks 的下一项（不再每次先撞一遍已知不可用的 global）。
      const alive = fullChain.filter((u) => store.upstreamCooldownUntil(row.id, u) <= Date.now());
      const chain = alive.length ? alive : fullChain; // 全在冷却时仍按原链兜底试一次，避免永远 503
      let lastErr = null;
      for (let i = 0; i < chain.length; i++) {
        const upstreamName = chain[i];
        const isLast = i === chain.length - 1;
        let modelUnavailable = false;
        const emitGuarded = (ev) => {
          if (ev && ev.type === "error" && isModelUnavailableError(ev)) {
            modelUnavailable = true;
            lastErr = ev;
            return; // 先吞掉，换名重试；最后一次才放出去
          }
          emit(ev);
        };
        let result;
        try {
          result = await this.chatOnce(upstreamName, { secrets, model, body, emit: emitGuarded });
        } catch (e) {
          // 非 2xx 在 fetchStream 里就抛了（带 status/body），走不到 emit 路径。
          // 「模型在这家上游不可用」这一档同样要换名重试，其余错误照常上抛。
          if (isModelUnavailableThrow(e)) {
            markUpstreamCooldown(row.id, upstreamName, String(e.message || "").slice(0, 120));
            if (!isLast) { lastErr = e; continue; }
            throw e;
          }
          throw e;
        }
        if (!modelUnavailable) {
          clearUpstreamCooldown(row.id, upstreamName);
          return result;
        }
        markUpstreamCooldown(row.id, upstreamName, String((lastErr && lastErr.message) || "").slice(0, 120));
        // 换名重发：不额外发事件（emit 词表只有 delta/usage/finish/error），
        // 可观测性由上游错误链的最终结果与 server 侧记账承担。
      }
      // 全链都不可用：把最后一次的模型不可用错误如实抛出（仍是可切换错误，交给外层跳渠道）
      if (lastErr) {
        if (lastErr instanceof Error) throw lastErr;
        emit(lastErr);
        return { status: lastErr.status || 503, planLimit: false };
      }
      return { status: 503, planLimit: false };
    },

    /** 单次上游尝试（指定上游模型名）；返回 { status, planLimit } */
    async chatOnce(upstreamName, { secrets, model, body, emit }) {
      const payload = JSON.stringify(this.rewriteBodyWith(model, body, upstreamName));
      // 首字节预算按 prompt 规模给（与内置渠道同一条口径），不再吃 fetchStream 的固定 30s 缺省
      const { resp, cancelTimer } = await fetchStream(chatUrl, {
        method: "POST", headers: this.headers(secrets), body: payload,
        firstByteMs: budgetOf(payload),
      });
      const result = { status: 200, planLimit: false };
      // 首个字节达标即解除首字节预算计时器：漏这一步会让计时器在整个流期间一直武装，
      // 到点 abort 掉 resp.body，把一条正常的长回答掐成「HTTP 200 + 半截内容」——客户端与
      // 请求明细都显示 200，被误读成「上游只回了这一点」（issue #107 的根因）。
      // 本文件其余内置渠道（workbuddy / raccoon / zcode / qoder / autoclaw）都在首事件里这么做，
      // 这里是同一条纪律；finally 那次是「一个字节都没到时」的兜底。
      let settled = false;
      const settle = () => { if (!settled) { settled = true; cancelTimer(); } };
      try {
        // 少数中转站无视 stream:true、直接回一整个 JSON：SseScanner 找不到 data: 行会一条都不产出，
        // 客户端就拿到 200 空响应。这里按 content-type 单独走非流式分支，别让它静默变空。
        const ctype = String(resp.headers.get("content-type") || "");
        if (!ctype.includes("event-stream")) {
          settle(); // 非流式形态没有"首事件"，读到正文即达标；否则读大 body 期间同样会被 abort
          const text = await resp.text();
          const data = parseJson(text);
          if (!data) throw Object.assign(new Error(`上游返回非 JSON（${text.slice(0, 200)}）`), { status: 502 });
          this.emitWholeResponse(data, emit, result);
          return result;
        }
        await pumpSse(resp, (_event, raw) => {
          settle();
          if (raw === "[DONE]") { emit({ type: "finish", reason: "" }); return; }
          const data = parseJson(raw);
          if (!data) return;
          if (data.error) {
            const status = statusFromCompatError(data.error, data);
            if (status === 402) result.planLimit = true;
            emit({ type: "error", status, code: Number(data.error.code) || 0, message: String(data.error.message || "上游错误") });
            return;
          }
          const choice = Array.isArray(data.choices) && data.choices[0];
          if (choice) {
            if (choice.delta && Object.keys(choice.delta).length) emit({ type: "delta", delta: choice.delta });
            if (choice.message && Object.keys(choice.message).length) emit({ type: "delta", delta: choice.message });
            if (choice.finish_reason) emit({ type: "finish", reason: choice.finish_reason });
          }
          if (data.usage) emit({ type: "usage", usage: compatUsage(data.usage) });
        });
      } finally {
        cancelTimer();
      }
      return result;
    },

    /** 非流式上游响应 → 同一套 emit 词汇（role 帧 + 正文 + tool_calls + usage + finish） */
    emitWholeResponse(data, emit, result) {
      if (data.error) {
        const status = statusFromCompatError(data.error, data);
        if (status === 402) result.planLimit = true;
        emit({ type: "error", status, code: Number(data.error.code) || 0, message: String(data.error.message || "上游错误") });
        return;
      }
      const choice = Array.isArray(data.choices) && data.choices[0];
      if (choice && choice.message && Object.keys(choice.message).length) emit({ type: "delta", delta: choice.message });
      if (choice && choice.finish_reason) emit({ type: "finish", reason: choice.finish_reason });
      if (data.usage) emit({ type: "usage", usage: compatUsage(data.usage) });
    },

    // 提供商是 API Key 直连：没有刷新链路，也没有"余额"这个概念。
    // 刻意不定义 queryCredits —— credits 的三条刷新入口靠它缺席来跳过（见 credits.cjs 的 creditsCapable），
    // 补一个假的就会拿用户的第三方 Key 去打一个不存在的余额接口。
    async refreshToken() {
      return { ok: false, noRefresh: true, message: "该渠道为 API Key 直连，无自动刷新；Key 失效请换新" };
    },
    async userInfo() {
      return { uid: "", name: "" };
    },
  };
}

/** 「该模型在这家上游不可用」——**换号也没用**的一档，可以换上游模型名重试。
 *  中转站的实测形状：400 + code=model_unavailable + gateway_hint 里带 model_blocked / 11158。
 *  刻意不含限流（429）、欠费（402）、鉴权（401）：那三类换模型名救不了，交给外层换号/换渠道。 */
function isModelUnavailableError(ev) {
  if (!ev || ev.type !== "error") return false;
  const text = `${ev.code || ""} ${ev.message || ""}`;
  if (/model_unavailable|model_blocked|model not allowed|not allowed for account type|11158/i.test(text)) return true;
  return false;
}

/** 同上，但用于 fetchStream 抛出的异常对象（带 status + body 原文） */
function isModelUnavailableThrow(e) {
  if (!e) return false;
  const text = `${e.status || ""} ${e.body || ""} ${e.message || ""}`;
  return /model_unavailable|model_blocked|model not allowed|not allowed for account type|11158/i.test(text);
}

/** 上游模型名不可用冷却时长（毫秒）：proxy.upstreamModelCooldownMs，缺省 1 小时。
 *  报一次 model_unavailable 后这段时间内不再请求该上游名，直接走 upstreamFallbacks 的下一项。 */
const UPSTREAM_COOLDOWN_DEFAULT_MS = 3600000;
function upstreamCooldownMs() {
  const n = Number((proxyConfig() || {}).upstreamModelCooldownMs);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : UPSTREAM_COOLDOWN_DEFAULT_MS;
}

/** 记一次上游模型名不可用：写库（跨重启有效），过期自动失效 */
function markUpstreamCooldown(providerId, upstreamName, reason) {
  try {
    const until = Date.now() + upstreamCooldownMs();
    store.upsertUpstreamCooldown(providerId, upstreamName, until, reason || "model_unavailable");
    try {
      require("./oplog.cjs").log("warn", "上游模型冷却",
        `${providerId} 的上游模型 ${upstreamName} 报不可用，冷却 ${Math.round(upstreamCooldownMs() / 60000)} 分钟（期间直接走降级链下一项）`,
        { channel: providerId });
    } catch { /* 日志不可用则忽略 */ }
  } catch { /* 库不可用则忽略：只是少一层跳过 */ }
}

/** 该上游名成功一次 → 清掉冷却记录（下次仍按主链先试） */
function clearUpstreamCooldown(providerId, upstreamName) {
  try { store.deleteUpstreamCooldown(providerId, upstreamName); } catch { /* 忽略 */ }
}

/** 中转站的 usage 归一：完整对象照旧透传（保留 prompt_tokens_details.cached_tokens 等扩展字段），
 *  三个计数按本项目口径落定，并认 input_tokens/output_tokens 那套别名——兼容站两套混用是实测，
 *  total 缺席时自己补，否则记账那边拿到 0 会把「上游没报」显示成「这次没花 token」。 */
function compatUsage(u) {
  const usage = {
    ...u,
    prompt_tokens: Number(u.prompt_tokens ?? u.input_tokens) || 0,
    completion_tokens: Number(u.completion_tokens ?? u.output_tokens) || 0,
    total_tokens: Number(u.total_tokens) || 0,
  };
  if (!usage.total_tokens) usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
  return usage;
}

// 实例缓存按 `${id}:${updated_at}`：store.saveProvider 会前进 updated_at，于是改完配置自然换实例，
// 不必重启网关。上限防的是"反复编辑同一个提供商"堆积——每次编辑一个新时间戳、旧实例永不复用。
const compatCache = new Map();
function compatAdapter(id) {
  const row = store.channelList().find((c) => c.id === id && c.kind !== "builtin");
  if (!row) return null;
  const key = `${row.id}:${row.updatedAt}`;
  let ad = compatCache.get(key);
  if (!ad) {
    if (compatCache.size > 64) compatCache.clear();
    ad = makeOpenaiCompat(row);
    compatCache.set(key, ad);
  }
  return ad;
}

const ADAPTERS = { trae, workbuddy, workbuddy_ai, raccoon, modelscope, lobster, zcode };

// ===== CatPaw（美团）=====
// 上游是**有状态会话协议**（round → event(running) → turn(SSE) → 工具循环 → event(completed)），
// 一个客户端请求会变成多个上游请求 + 协议翻译，故声明 stateful() 走 chatSession 扩展点
// （契约见本文件顶部注释块）。协议实现整体收在 catpaw/ 子目录，这里只做挂载
const { makeCatPaw } = require("./catpaw/adapter.cjs");
ADAPTERS.catpaw = makeCatPaw();

// ===== Qoder 双区（凭据层 + WASM 签名器 + 适配器）=====
// 与其它渠道的差异：签名是**每请求的**（wasm 驱动，见 qoderSigner.cjs），
// 故其 headers() 只返回非签名基础头，签名在 chat() 内按账号现场完成。
// 依赖注入原因：fetchStream/pumpSse/httpJson 是本模块私有函数（未导出），
// 由 qoderAdapter 直接 require 会形成循环依赖，故在此注入。
const qoderAuth = require("./qoderAuth.cjs");
const qoderSigner = require("./qoderSigner.cjs");
const { makeQoder } = require("./qoderAdapter.cjs");
const qoderDeps = { fetchStream, pumpSse, httpJson, rules, auth: qoderAuth, signer: qoderSigner, util, store };
const qoder = makeQoder("qoder", qoderDeps);
ADAPTERS.qoder = qoder;
// qoder_intl 暂停启用（免费额度不含 DeepSeek/GLM Flash，需充值；且本机未装国际版客户端）。
// 必须与 store.QODER_INTL_ENABLED 同步——ADAPTERS 参与 modelOwners/mergedModels，
// 只从 CHANNELS 移除而留在此处，会让模型被判为「双区共有」并路由到无账号的渠道。
if (store.QODER_INTL_ENABLED) {
  ADAPTERS.qoder_intl = makeQoder("qoder_intl", qoderDeps);
}

// ===== AutoClaw 双区（国内版 / 国际版：同协议同签名，仅域名与登录方式不同）=====
// 挂载必须与 store.AUTOCLAW_INTL_ENABLED 同步——ADAPTERS 参与 modelOwners/mergedModels，
// 只在 CHANNELS 出现而无适配器会让双表一致性校验失败（与 qoder_intl 同口径）。
// 刷新是「只读不回写」渠道：refreshToken 返回 noPersist 标记，
// server/credits 据此跳过 token 落库，新凭证只进适配器进程缓存。
const { makeAutoClaw } = require("./autoclaw/adapter.cjs");
const autoclawDeps = { fetchStream, pumpSse, httpJson, rules, util, store, deviceIds, firstByteBudgetMs };
ADAPTERS.autoclaw = makeAutoClaw("autoclaw", autoclawDeps);
if (store.AUTOCLAW_INTL_ENABLED) {
  ADAPTERS.autoclaw_intl = makeAutoClaw("autoclaw_intl", autoclawDeps);
}

// ===== Cline 双池（cline_free 免费额度池 / cline_pass 订阅池）=====
// 同套实现按池参数化（与 qoder/autoclaw 双区同款手法）：两池同域同协议同凭证，
// 差别只有「收哪个池的模型」；配置共用 headers.json 的 cline 段，无地区开关（常开）。
const { makeCline } = require("./cline/adapter.cjs");
const clineDeps = { fetchStream, pumpSse, httpJson, rules, util, firstByteBudgetMs };
ADAPTERS.cline_free = makeCline("cline_free", clineDeps);
ADAPTERS.cline_pass = makeCline("cline_pass", clineDeps);

// ===== Loomy（讯飞）=====
// 无状态 OpenAI 兼容上游（模型网关 /api/v1/chat/completions），鉴权双头 token + Bearer。
// HMAC-SHA1 签名只在账号域（短信登录用），转发链不用签名。短信登录见 loomy/login.cjs。
const { makeLoomy } = require("./loomy/adapter.cjs");
const loomyDeps = { fetchStream, pumpSse, httpJson, rules, util, firstByteBudgetMs };
ADAPTERS.loomy = makeLoomy(loomyDeps);

// ===== Accio 双区（accio 国际版 / accio_cn 国内版）=====
// 同套实现按渠道参数化（与 qoder/autoclaw 双区同款手法）：上游是阿里 ADK 的 Gemini 风格信封
// （非 OpenAI 协议），声明 stateful 走会话式转发 chatSession。两地同网关，差别只在
// x-package-region 头与登录站点（见 accio/endpoints.cjs）。登录走 OAuth + PKCE（S256）。
const { makeAccio } = require("./accio/adapter.cjs");
const accioDeps = { fetchStream, pumpSse, httpJson, rules, util, firstByteBudgetMs };
ADAPTERS.accio = makeAccio("accio", accioDeps);
ADAPTERS.accio_cn = makeAccio("accio_cn", accioDeps);

// ===== CodeArts（华为云 AI 代码助手 / snap-access）=====
// SDK-HMAC-SHA256 签名 + DPoP + 有状态会话（每账号 3 路并发），临时凭据到期前 15 分钟续。
// 声明 stateful 走会话式转发 chatSession；登录走 OAuth + PKCE（SHA-256）+ DPoP（见 codearts/oauth.cjs）。
const { makeCodeArts } = require("./codearts/adapter.cjs");
const codeartsDeps = { fetchStream, pumpSse, httpJson, rules, util, firstByteBudgetMs, store };
ADAPTERS.codearts = makeCodeArts(codeartsDeps);

// 启动期契约校验：全员必需方法缺失在 require 阶段即抛错（fail-fast），
// 人为删掉某个适配器的 chat() 后应用启动即崩在明面上，而不是运行期才 404/TypeError
for (const [channel, ad] of Object.entries(ADAPTERS)) assertAdapterContract(channel, ad);

function get(channel) {
  // 内置渠道查静态表，未命中再试动态实例化的提供商（ADAPTERS 本身保持只含内置，
  // 那让 modelOwners 的裸名归属判定完全留给内置渠道，见那里的注释）
  return ADAPTERS[channel] || compatAdapter(channel) || null;
}

/** 渠道适配器声明的原始模型 id。
 * 管理页配置反向映射时必须使用这份清单，不能从 mergedModels.sources 反推：
 * mergedModels 会把统一请求名注入映射渠道，反推会让统一名自身混入“实际模型”候选。 */
function channelModelIds(channel) {
  const ad = get(channel);
  if (!ad) return [];
  const out = [];
  for (const value of ad.models()) {
    const id = String(value || "").trim();
    if (id && !out.some((item) => item.toLowerCase() === id.toLowerCase())) out.push(id);
  }
  return out;
}

function reverseAliasEntry(model, cfg) {
  const rev = (cfg || proxyConfig()).modelReverseAliases || {};
  const direct = rev[String(model || "")];
  if (direct && typeof direct === "object") return direct;
  const lower = String(model || "").toLowerCase();
  for (const [key, value] of Object.entries(rev)) {
    if (key.toLowerCase() === lower && value && typeof value === "object") return value;
  }
  return null;
}

/** 反向映射的渠道目标。自映射只有在目标不是该渠道原生模型时才是脏配置：
 * 候选来自渠道原始目录，此时「统一名 == 实际模型」说明统一名就是该渠道真实模型名，
 * 恒等映射合法；非原生的同名目标仍返回 null，防止虚拟名透传上游（issue #145）。 */
function reverseAliasTarget(model, channel, cfg) {
  const entry = reverseAliasEntry(model, cfg);
  if (!entry) return null;
  const raw = entry[channel];
  if (typeof raw !== "string" || !raw.trim()) return null;
  const target = raw.trim();
  const same = target.toLowerCase() === String(model || "").trim().toLowerCase();
  return same && !nativeModel(channel, target) ? null : target;
}

function nativeModel(channel, model) {
  const ad = get(channel);
  const lower = String(model || "").trim().toLowerCase();
  return !!ad && lower !== "" && ad.models().some((item) => String(item).toLowerCase() === lower);
}

/** 模型在某渠道上的实际可转发名。
 * 该渠道显式配了反向映射时，只认映射结果；空映射/非原生自映射不得再回退成“原生模型”，
 * 否则历史脏目录里恰好混入统一名时，仍可能把虚拟名发给上游。
 * 原生模型的恒等映射是合法目标（统一名就是该渠道真实模型名，issue #145）。
 * 未配该渠道映射时，原生模型名可继续作为合法目标（保留 issue #78 的跨渠道备选）。 */
function resolveModelTarget(model, channel, cfg) {
  const normalized = String(model || "").trim();
  if (!normalized || !get(channel)) return null;
  const entry = reverseAliasEntry(normalized, cfg);
  if (entry && Object.prototype.hasOwnProperty.call(entry, channel)) {
    return reverseAliasTarget(normalized, channel, cfg);
  }
  return nativeModel(channel, normalized) ? normalized : null;
}

// ===== 刷新并发互斥（single-flight） =====
// 上游 refreshToken 是轮换语义（实测：旧 refreshToken 可能一次性失效）：
// 并发 401 各自拿同一个旧 token 刷，后发者必然失败并把好号误判 relogin。
// 按账号收敛为单飞——并发调用共享同一个 promise，成功者写库，其余复用结果
const refreshInflight = new Map();

function refreshTokenLocked(channel, account, secrets, extraOrigins) {
  const ad = get(channel);
  if (!ad) return Promise.resolve({ ok: false, message: `未知渠道 ${channel}` });
  const key = `${channel}:${(account && (account.id || account.uid)) || ""}`;
  const inflight = refreshInflight.get(key);
  if (inflight) return inflight;
  const p = Promise.resolve()
    .then(() => ad.refreshToken(account, secrets, extraOrigins))
    .finally(() => refreshInflight.delete(key));
  refreshInflight.set(key, p);
  return p;
}

/** 合并模型目录（/v1/models）：canonical id 归并 + 来源标记 + 反向映射融合 + 自定义参数覆盖 + 目录元数据（倍率/能力/上下文） */
function mergedModels(cfg) {
  const c = cfg || proxyConfig();
  const seen = new Map();
  const catMaps = {};
  for (const channel of Object.keys(ADAPTERS)) catMaps[channel] = catalogMap(channel);
  // 提供商的模型清单也铺成同一种 catalog 形状：下面那条共用的富化循环因此认得它们，
  // 不必为自建渠道再写第二套 name/rate/capabilities/上限的填法（抄第二遍必然漂）
  for (const row of store.channelList()) {
    if (row.kind === "builtin") continue;
    catMaps[row.id] = providerCatalogMap(row);
  }
  for (const [channel, ad] of Object.entries(ADAPTERS)) {
    for (const m of ad.models()) {
      const id = String(m);
      const cur = seen.get(id.toLowerCase());
      if (cur) {
        if (!cur.sources.includes(channel)) cur.sources.push(channel);
      } else {
        seen.set(id.toLowerCase(), { id, object: "model", created: 0, owned_by: channel, sources: [channel] });
      }
    }
  }

  // 反向映射：统一请求模型名注入合并目录，拥有各映射渠道的 sources
  const rev = c.modelReverseAliases || {};
  for (const [unifiedId, chMap] of Object.entries(rev)) {
    if (!unifiedId || !chMap || typeof chMap !== "object") continue;
    const lowerUnified = unifiedId.toLowerCase();
    const mappedSources = Object.keys(chMap).filter((ch) => ADAPTERS[ch] && reverseAliasTarget(unifiedId, ch, c));
    if (!mappedSources.length) continue;
    const existing = seen.get(lowerUnified);
    if (existing) {
      existing.id = unifiedId; // 使用用户定义的统一请求名字面形态
      for (const ch of mappedSources) {
        if (!existing.sources.includes(ch)) existing.sources.push(ch);
      }
    } else {
      seen.set(lowerUnified, {
        id: unifiedId,
        object: "model",
        created: 0,
        owned_by: mappedSources[0] || "custom",
        sources: [...mappedSources],
      });
    }
  }

  // 自定义提供商的模型**只以 slug/model 出现**，绝不列出裸名：这是防静默遮蔽的结构保证——
  // 用户建一个名叫 claude-sonnet-5 的提供商，也不会让 /v1/models 里多出第二条同名裸条目去顶掉内置池。
  // 元数据不在这里填，交给下面那条与内置渠道共用的富化循环（catMaps 里有它们的条目）。
  for (const row of store.channelList()) {
    if (row.kind === "builtin") continue;
    for (const e of compatModelEntries(row)) {
      const id = `${row.id}/${e.client}`;
      if (seen.has(id.toLowerCase())) continue;
      seen.set(id.toLowerCase(), { id, object: "model", created: 0, owned_by: row.id, sources: [row.id] });
    }
  }

  for (const entry of seen.values()) {
    entry.name = entry.id;
    entry.rate = null;
    entry.capabilities = {};
    entry.contextLength = 0;
    entry.maxOutputTokens = 0;
    // 多源模型按来源顺序取第一个有值条目（catalog 顺序即渠道优先级）
    for (const channel of entry.sources) {
      let lookupId = entry.id;
      let revMap = rev[entry.id];
      if (!revMap) {
        const lowerId = entry.id.toLowerCase();
        for (const [rk, rv] of Object.entries(rev)) {
          if (rk.toLowerCase() === lowerId) { revMap = rv; break; }
        }
      }
      if (revMap) {
        const mapped = reverseAliasTarget(entry.id, channel, c);
        if (mapped) lookupId = mapped;
      }
      const meta = catMaps[channel].get(lookupId.toLowerCase()) || catMaps[channel].get(entry.id.toLowerCase());
      if (!meta) continue;
      if (meta.name && meta.name !== entry.id && entry.name === entry.id) entry.name = String(meta.name);
      if (entry.rate == null && meta.rate != null && !Number.isNaN(Number(meta.rate))) entry.rate = Number(meta.rate);
      // images 走 OR（任一来源支持即支持），避免单渠道的 false 污染共享模型名；其余能力沿用后者覆盖
      entry.capabilities = mergeCapabilities(entry.capabilities, meta.capabilities);
      // 数值上限取各来源的**最大声明**：渠道的占位值不得压低另一渠道的真实声明。
      // 例：Trae 目录曾对所有模型硬编码占位 131072（v1.41.2 起改取目录真实限额 traeLimits），
      // 而 GLM-5.3 的真实窗口是 1000000（workbuddy / workbuddy_ai / zcode 均如此声明），
      // 按"先到先得"会被 Trae 顶成 131072。
      // 这两个字段只用于 /v1/models 展示，请求路径各适配器用自己的 meta 兜底，故取最大值安全。
      const ctxN = Number(meta.contextLength) || 0;
      if (ctxN > entry.contextLength) entry.contextLength = ctxN;
      const outN = Number(meta.maxOutputTokens) || 0;
      if (outN > entry.maxOutputTokens) entry.maxOutputTokens = outN;
    }
  }

  // 自定义参数（modelCustom）：覆写 contextLength、maxOutputTokens、reasoning 能力
  const customMap = c.modelCustom || {};
  for (const entry of seen.values()) {
    let cust = customMap[entry.id];
    if (!cust) {
      const lower = entry.id.toLowerCase();
      for (const [k, v] of Object.entries(customMap)) {
        if (k.toLowerCase() === lower) { cust = v; break; }
      }
    }
    if (cust && typeof cust === "object") {
      if (typeof cust.contextLength === "number" && cust.contextLength > 0) {
        entry.contextLength = cust.contextLength;
      }
      if (typeof cust.maxOutputTokens === "number" && cust.maxOutputTokens > 0) {
        entry.maxOutputTokens = cust.maxOutputTokens;
      }
      if (cust.reasoningEffort) {
        if (cust.reasoningEffort === "off") {
          entry.capabilities = { ...entry.capabilities, reasoning: false };
        } else {
          entry.capabilities = { ...entry.capabilities, reasoning: true };
        }
      }
    }
  }

  return [...seen.values()];
}

/** 模型 → 渠道归属：返回拥有该模型的渠道列表（模型完全不存在 → 空数组）。
 *  **只算内置渠道**（ADAPTERS 静态表）：自定义提供商的归属走 provider.parseModelRef() 的 slug/ 前缀
 *  （或 allowBareProviderModel 的兜底），两者都在本函数之外——把提供商掺进来就等于让一个裸名可能
 *  同时属于内置池和某个中转站，那时"谁赢"就必须靠优先级配置回答，而这里刻意不给它那个可能。
 *  反向映射命中的渠道**排在最前**，其后追加目录里同名 id 的渠道（去重、保序）：反向映射只表达
 *  「这个渠道上该用哪个模型名」，不该顺手把跨渠道自救的备选集合收窄成映射里写的那几个——
 *  原实现命中即 return，用户一旦给某模型配了反向映射，它的备选就只剩映射里的渠道（issue #78）。 */
function modelOwners(model, cfg) {
  const c = cfg || proxyConfig();
  const rev = c.modelReverseAliases || {};
  const lower = String(model || "").toLowerCase();
  const mapped = [];
  const entry = reverseAliasEntry(model, c);
  // channelOn 过滤（与目录循环 4114 同口径）：反向映射命中的已关闭渠道不算归属——
  // 否则统一请求名的唯一归属/固定策略可把请求强制打进已关闭渠道
  if (entry) mapped.push(...Object.keys(entry).filter((ch) => ADAPTERS[ch] && channelOn(ch, c) && reverseAliasTarget(model, ch, c)));
  const out = [];
  const seen = new Set();
  for (const ch of mapped) {
    if (seen.has(ch)) continue;
    seen.add(ch);
    out.push(ch);
  }
  for (const [channel, ad] of Object.entries(ADAPTERS)) {
    if (seen.has(channel)) continue;
    // 关闭的渠道不算归属：单源模型也判「不可用」（resolveChannel 拿到空列表 → 400 给可用模型提示），
    // 多源模型自动收窄到启用渠道（故障转移备选同步收窄，路由打分与备选队列全走这里）
    if (!channelOn(channel, c)) continue;
    if (ad.models().some((m) => String(m).toLowerCase() === lower)) {
      seen.add(channel);
      out.push(channel);
    }
  }
  return out;
}

/** /v1/models 对外可列模型：合并视图减去 disabledModels（口径与请求路径 400 拦截一致）。
 * 只供对外 HTTP 出口用；管理页 proxy_models 仍走 mergedModels 全量 + enabled 标志，否则停用模型无法恢复。 */
function listableModels(cfg) {
  const c = cfg || proxyConfig();
  const disabled = c.disabledModels || [];
  const off = new Set((disabled || []).map((s) => String(s).toLowerCase()));
  const on = (ch) => channelOn(ch, c);
  return mergedModels(c)
    .filter((m) => (m.sources || []).some(on)) // 全源渠道都被关闭的模型不对外暴露（客户端不再看到）
    .filter((m) => !off.has(m.id.toLowerCase()));
}

/** 双表一致性报告（CHANNELS ↔ ADAPTERS）：两向差集非空即自测失败（tools/proxy-smoke.cjs 断言）。
 *  只从 CHANNELS 移除而留 ADAPTERS，会让模型被判「双区共有」并路由到无账号的渠道；
 *  只加 ADAPTERS 不加 CHANNELS，会让渠道有适配器却不出现在任何 UI/健康检查/池同步校验里 */
function consistencyReport() {
  const chanIds = new Set(store.CHANNELS.map((c) => c.id));
  const adIds = new Set(Object.keys(ADAPTERS));
  return {
    channelsWithoutAdapter: [...chanIds].filter((id) => !adIds.has(id)),
    adaptersWithoutChannel: [...adIds].filter((id) => !chanIds.has(id)),
  };
}

module.exports = { get, ADAPTERS, channelModelIds, reverseAliasEntry, resolveModelTarget, mergedModels, listableModels, modelOwners, channelOn, httpJson, refreshTokenLocked, setPendingCaptcha, getPendingCaptcha,
  // 设备画像派生（供 discovery 的登录设备头共用同一套取值；用户可在 headers.json 覆盖）
  wbDeviceProfileFor,
  // 自定义提供商：动态实例化的通用 OpenAI 兼容适配器（provider.cjs 的探测与自测直用这一支）
  makeOpenaiCompat, compatUrl, statusFromCompatError, compatModelEntries,
  // 适配器契约（启动期校验 + 自测复验用）
  REQUIRED_ADAPTER_METHODS, assertAdapterContract, consistencyReport,
  // ModelScope 续期实现注入（避免 adapters ↔ discovery 循环依赖；由 index.cjs 启动时注入）
  setModelScopeRefresh,
  // 供自测校验 LobsterAI 的 <think> 思考链归一（MiniMax 系把思考塞在 content 里）
  __lobsterThink: { createThinkSplitter, splitThinkDelta },  // 供自测校验首字节预算随 prompt 规模增长（修"大 prompt 被 30s 误杀→熔断 30 分钟"）
  firstByteBudgetMs, estimateInputTokens, FIRST_BYTE_MS, FIRST_BYTE_MAX_MS,
  // 供自测校验模态识别（通用嗅探 / 能力合并 OR 语义）
  sniffImages, mergeCapabilities,
  // 供自测校验模型上限归一化（缺失/非法 → 0，绝不编造）与 trae 目录结构解析
  tokenLimit, traeLimits,
  // 供自测校验「逐包积分」的三条映射（到期日历的数据源）：都是纯函数，喂合成样本即可，不出网
  traeCredits, zcodeCreditPackages, lobsterCreditPackages, parseWbResource,
  // 供自测校验「首个 SSE 事件必须解除首字节预算」（issue #107：漏解除 → 长回答被 30s 掐断）：
  // 自测用真 fetchStream + 真 pumpSse + 缩短的 firstByteBudgetMs + 假上游复现现场
  fetchStream, pumpSse,
  // 设备指纹派生（discovery.cjs 的 OAuth/导入路径复用同一套熵更高的算法，避免弱独立实现）
  deviceIds };
