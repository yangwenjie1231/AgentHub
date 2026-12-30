/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-10-22
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 反代网关 · 号池服务：账号状态机 + 池内调度 + 错误分类冷却
// 状态机五态：online / cooling / exhausted / relogin / disabled；调度只挑 online
"use strict";
const store = require("./store.cjs");

/** 「即将到期」窗口（天）：设置页可调，index.cjs 出号池视图前按 settings().expiringSoonDays 灌入。
 *  放本模块的模块级变量（仿 store.usageRetentionDays），避免让热路由模块依赖 config。
 *  默认 1 = 与本改动前 poolSummary 里那个硬编码 86400000 完全等价，不改变任何人的现有观感。
 *  账号级聚合（poolSummary.expiringSoon）与逐包（decoratePackageStates）共用这一个值。 */
let expiringSoonDays = 1;
function setExpiringSoonDays(n) {
  // 只认「数字」和「非空数字串」。不能写成 Number(n) 一把梭：Number(null) 和 Number("")
  // 都是合法的 0，会被下面这段当成「用户主动把预警调到 0=关闭」，于是缺字段 / 清空输入框
  // 会静默关掉预警，而且界面上一点痕迹都没有。
  const v = typeof n === "number" ? n
    : (typeof n === "string" && n.trim() !== "" ? Number(n) : NaN);
  if (Number.isFinite(v) && v >= 0 && v <= 3650) expiringSoonDays = v;
}
function expiringSoonMs() { return expiringSoonDays * 86400000; }

/**
 * 由积分包集派生账号级额度（包集是单一事实源时调用；无包则返回 null，调用方保留既有聚合值）。
 *  - 任一包 remaining = -1（上游「不限」哨兵）→ credits = -1（无限额度）
 *    ⚠ total = -1 **不**算不限——它表示「上游不给这一包的总额」，与「额度无限」是两回事。
 *    两者混为一谈时，producer 只要按「不知道总额」的口径写 total:-1，该号余额就会被
 *    派生成无限并绕开 cost-first 路由，所以这里只认 remaining。
 *  - 剩余 = Σ未过期包剩余；最近到期 = min(剩余>0 且未过期 的包到期)
 */
function deriveAccountCredits(packages, now) {
  if (!Array.isArray(packages) || !packages.length) return null;
  now = now || Date.now();
  const unlimited = packages.some((p) => Number(p.remaining) === -1);
  const valid = packages.filter((p) => !(Number(p.expiresAt) > 0 && Number(p.expiresAt) <= now));
  const credits = unlimited ? -1 : valid.reduce((s, p) => s + Math.max(0, Number(p.remaining) || 0), 0);
  const withRemain = valid.filter((p) => (Number(p.remaining) || 0) > 0 && Number(p.expiresAt) > 0);
  const expiresAt = withRemain.length ? Math.min(...withRemain.map((p) => Number(p.expiresAt))) : 0;
  return { credits, expiresAt };
}

/**
 * 逐包时间态：给包集附 expired/expiringSoon。
 * 两个量故意不落库——把"今天"写进库就被刷新时刻冻结了，隔天再看全是旧的；每次出视图重算。
 * expiresAt = 0 是「长期有效」（normalizeExpiryMs 把远未来脏值归 0），既不算已过期也不算即将到期。
 */
function decoratePackageStates(packages, now) {
  const t = now || Date.now();
  const soonMs = expiringSoonMs();
  return (packages || []).map((p) => ({
    ...p,
    expired: p.expiresAt > 0 && p.expiresAt <= t,
    expiringSoon: p.expiresAt > t && p.expiresAt - t < soonMs,
  }));
}

/** 派生有效状态：cooling 到期自动回 online；exhausted 到次日 04:00 后给复活机会。
 *  ⚠ **restricted 不在复活规则里，这是刻意的**：上游 11140 是账号级限制，
 *  它不会因为本地计时到了就解除（实测停 12 小时仍未恢复；官方报错体自带
 *  retry_policy:{retry:false}）。旧实现把它当 cooling 2h，到期后账号被自动放回池子、
 *  请求照撞 403——看起来「冷却好了」，其实上游还在拦，界面也在撒谎。
 *  解封只认一件事：**该账号真的成功一次**（见 noteSuccess → clearRestricted）。
 *  只有返回派生状态，不落库——落库时机由调用方 poolAccounts 统一收，避免双写 */
function effectiveStatus(acc, now) {
  now = now || Date.now();
  if (acc.status === "restricted") return "restricted"; // 只能由真实成功解除
  if (acc.status === "cooling" && acc.cool_until && acc.cool_until <= now) return "online";
  if (acc.status === "exhausted" && acc.cool_until && acc.cool_until <= now) return "online";
  return acc.status;
}

const memLastUsed = new Map(); // accId → 内存最近选号时间戳，消除选号高频同步写放大

/** 渠道号池视图（账号明细 + 派生状态 + 内存最新 lastUsed）。
 *  派生复活（cooling/exhausted 到期回 online）统一在这里落库，调度与视图读同一口径；
 *  必须保持「状态确实变化才写」，否则每轮 pickAccount 都对全池写一遍，SQLite 锁竞争放大 */
function poolAccounts(channel) {
  return store.listAccounts(channel).map((a) => {
    const eff = effectiveStatus(a);
    const before = a.status;
    if (before !== eff) {
      // cooling 到期的复活清冷却字段；exhausted 到期只回 online，保留 coolUntil（次日 04:00 锚点）
      store.updateAccount(a.id, before === "cooling" ? { status: "online", coolUntil: 0, coolReason: "" } : { status: "online" });
    }
    const latestUsed = Math.max(a.lastUsed || 0, memLastUsed.get(a.id) || 0);
    return { ...a, status: eff, lastUsed: latestUsed };
  });
}

/** 渠道是否声明「余额 0 不是硬门禁」（Cline：上游允许余额记负——实测欠费 -0.02 仍可用，
 *  真实门禁是每日额度的 429（带重置时间）与订阅 403，都已由错误分类按账号处置）。
 *  对这类渠道，「余额 0 → exhausted」会把免费池账号锁死：store 入库层把两位小数舍入后的
 *  0 与 < -1 的负值都归 0，复活条件 credits > 0 在余额恒 0 时永不满足。
 *  惰性 require：adapters.cjs 装配重，避免顶层 require 改变加载顺序（本仓反代依赖惯例） */
function zeroBalanceUsable(channel) {
  try {
    const ad = require("./adapters.cjs").get(channel);
    return !!(ad && ad.zeroBalanceUsable);
  } catch { return false; }
}

// ===== 积分保底（credit floor）与「免费模型不被连坐」=====
// 背景（issue #157：WorkBuddy AI 国际版若额度耗尽，无法继续使用免费的模型）：
// 旧实现把「余额为 0」直接判成整号 exhausted，于是付费额度耗尽后，**免费模型也一起不可用**。
// 但 402（积分不足）是「模型级收费门槛」，不是「账号失效」——免费模型本来就不扣费。
// 本次修正按「模型是否确认收费」分流，语义对齐 workbuddy2api 的 credit floor：
//   · 余额为 0 / 已被积分耗尽冷却的账号 → 仍可服务**非收费**模型（免费/未观测）；
//   · 余额低于 creditFloor 的账号 → 不接**确认收费**的模型，避免最后一点余额被打穿；
//   · creditFloor = 0（默认）时保底关闭，行为与引入前一致，只保留免费模型放行修正。
let creditFloor = 0;

/** 设置积分保底阈值（<=0 / 非数字 = 关闭）。默认 0 关闭。 */
function setCreditFloor(n) {
  const v = Number(n);
  creditFloor = Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  return creditFloor;
}

/** 当前保底阈值（0 = 关闭） */
function getCreditFloor() {
  return creditFloor;
}

/** 该渠道该模型的上游目录倍率（catalog.json 的 rate）。
 *  返回 null = 目录未覆盖或倍率未知（**放行**，不据此惩罚账号）。
 *  0 = 免费（不扣费）；>0 = 收费。惰性 require rules 避免顶层循环依赖。 */
function modelRateOf(channel, model) {
  const id = String(model || "").trim().toLowerCase();
  if (!id) return null;
  try {
    const cat = require("./rules.cjs").get("catalog.json") || {};
    const sec = cat[channel] || {};
    for (const m of Array.isArray(sec.models) ? sec.models : []) {
      if (m && String(m.id || "").toLowerCase() === id) {
        const r = m.rate;
        if (r == null || r === "") return null;
        const v = Number(r);
        return Number.isFinite(v) ? v : null;
      }
    }
  } catch { /* 规则不可用：按未知处理（放行） */ }
  return null;
}

/** 该模型是否「确认收费」：仅当目录倍率明确 > 0。
 *  免费（0）与未知（null）都返回 false —— 宁可放行让它撞一次 402，
 *  也不要把未知模型一律判成收费、把免费额度也锁死。 */
function modelConfirmedPaid(channel, model) {
  const rate = modelRateOf(channel, model);
  return rate !== null && rate > 0;
}

/** 该账号的 exhausted 是否由「积分/余额」造成（这类账号仍可服务免费模型）。 */
function isCreditExhausted(a) {
  if (!a || a.status !== "exhausted") return false;
  const why = String(a.coolReason || "");
  if (/余额|积分/.test(why)) return true;
  // 无原因文本时按余额判：观测到余额为 0 且非无限额度哨兵
  return a.creditsAt > 0 && a.credits === 0;
}

/**
 * 池内选号：expire_first（默认，积分先到期先用）/ credit_first / round_robin
 * 两种自动切换（不发请求、调度期前置生效）：
 *  ① 余额不足自动切换——已查到余额为 0 的账号直接标记耗尽并跳过，不再浪费一次上游 402
 *     （声明 zeroBalanceUsable 的渠道豁免——余额 0 不是它的硬门禁，判定见上）；
 *  ② 余额到期自动切换——到期时间已过的账号余额视为失效，标记并跳过；
 *     搭配默认 expire_first 策略：快到期账号永远排在最前优先消耗（到期前榨干），过期即自动切走。
 * 被跳过的账号等下次额度刷新拿到新余额/新到期时间后自动复活（credits.cjs）。
 * maxInFlight > 0 时在途数已达上限的账号不参与候选（租约语义），
 * 全部忙时降级取在途最小者（不过载拒绝）；100ms 内刚选中过的账号让位给其他候选（防惊群）。
 *
 * model（可选）：传入本次要调的模型后启用两层「模型级」判定——
 *  ③ 积分耗尽不连坐免费模型（#157）：余额耗尽/已因积分冷却的账号仍可服务**非确认收费**的模型；
 *  ④ 积分保底：余额低于 creditFloor 的账号不接**确认收费**的模型（防最后一点余额被打穿）。
 *  只有能确认「该模型收费」（目录倍率 > 0）时才拦；免费与未知倍率一律放行。
 */
function pickAccount(channel, strategy, excludeIds, maxInFlight, model) {
  const now = Date.now();
  const exclude = new Set(excludeIds || []);
  const paidModel = modelConfirmedPaid(channel, model);
  const allowZeroForPaid = false; // 文字占位：确认收费的模型绝不允许 0 余额账号接
  const candidates = [];
  for (const a of poolAccounts(channel)) {
    if (!a.hasToken || exclude.has(a.id)) continue;
    // 积分耗尽账号的豁免判定（ⓘ 必须在 status 过滤之前算）：
    // 非收费模型 → 放行；收费模型 → 不放行（等于旧行为）
    const creditExhausted = isCreditExhausted(a);
    const usableForThisModel = creditExhausted ? !paidModel : true;
    if (a.status !== "online") {
      if (!(a.status === "exhausted" && usableForThisModel)) continue;
    }
    // credits === -1 = 企业版无限额度哨兵，不参与耗尽判定；
    // 声明 zeroBalanceUsable 的渠道（Cline）同样豁免——余额 0 不是它的硬门禁，
    // 真实门禁（每日额度 429）由错误分类落冷却处置，这里误标只会把账号锁死在调度外
    if (a.creditsAt > 0 && a.credits === 0 && !zeroBalanceUsable(channel)) {
      if (paidModel) {
        // ① 已知余额不足 + 该模型确认收费：标记耗尽（次日 04:00 给复活机会），切换下一账号
        store.updateAccount(a.id, { status: "exhausted", coolUntil: nextDay4AM(), coolReason: "余额不足，已自动切换" });
        continue;
      }
      // ② 余额不足但该模型非收费（免费/未知）：**照常参与**。
      //    免费模型不扣额度，把账号判死会让「额度耗尽后免费模型也用不了」（issue #157）。
      //    收费请求仍由上面 ① 拦；未知倍率的请求允许撞一次 402，由错误分类落模型级冷却。
    }
    if (a.expiresAt > 0 && a.expiresAt <= now) {
      // ③ 余额已到期：标记失效（靠额度刷新复活），自动切换下一账号。
      //    coolUntil 不能写 0：effectiveStatus 的派生复活判据要求 cool_until 非 0，写 0 会让
      //    这类 exhausted 永远失去「次日 04:00 复活」兜底，只剩余额刷新一条独木桥（#152）
      store.updateAccount(a.id, { status: "exhausted", coolUntil: nextDay4AM(), coolReason: "余额已到期，已自动切换" });
      continue;
    }
    // ④ 积分保底：余额低于阈值且该模型确认收费 → 不接（保留余额给免费模型）
    if (paidModel && creditFloor > 0 && a.credits !== -1 && a.credits < creditFloor) {
      continue;
    }
    candidates.push(a);
  }
  if (!candidates.length) return null;
  // 并发租约：在途数达上限的账号让位；全忙时取在途最小者（不过载拒绝）
  let pool2 = candidates;
  const limit = Number(maxInFlight) > 0 ? Number(maxInFlight) : 0;
  if (limit) {
    const idle = candidates.filter((a) => (inFlight.get(a.id) || 0) < limit);
    if (idle.length) {
      pool2 = idle;
    } else {
      let min = Infinity;
      for (const a of candidates) {
        const c = inFlight.get(a.id) || 0;
        if (c < min) { min = c; pool2 = [a]; }
      }
    }
  }
  switch (strategy) {
    case "credit_first":
      pool2.sort((a, b) => b.credits - a.credits);
      break;
    case "round_robin":
      pool2.sort((a, b) => a.lastUsed - b.lastUsed);
      break;
    case "expire_first":
    default:
      // 先到期的先用；没查过到期时间的排最后（不失效优先消耗快过期的）
      pool2.sort((a, b) => (a.expiresAt || Number.MAX_SAFE_INTEGER) - (b.expiresAt || Number.MAX_SAFE_INTEGER));
      break;
  }
  let picked = pool2[0];
  // 防惊群：100ms 内刚选中过同一账号且还有其他候选 → 让位重选（并发突发不再集中打一个号）
  if (pool2.length > 1 && now - (lastPickAt.get(picked.id) || 0) < 100) {
    const alt = pool2.find((a) => now - (lastPickAt.get(a.id) || 0) >= 100);
    if (alt) picked = alt;
  }
  lastPickAt.set(picked.id, now);
  memLastUsed.set(picked.id, now);
  picked.lastUsed = now;
  return picked;
}

/** 次日 04:00（402 积分耗尽的长冷却点，对齐 HardCredit） */
function nextDay4AM() {
  const d = new Date();
  d.setHours(4, 0, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}

// ===== 模型级负缓存（账号×模型，内存态 + 落库持久化）=====
// 实测：6004 = 模型级限流（换模型即豁免）、11102 = 该账号不支持此模型。
// 这两类错误罚"账号×模型"组合而不是整个账号——账号对其他模型仍可用。
// 6004 对齐墙钟可达数小时、11102 封顶 24h，纯内存态重启即丢 → 每次重启都白撞一次
// 上游 429 才能重建负缓存（2026-09-21 实测），故写穿 model_cooldowns 表
const modelCool = new Map(); // `${accId}∥${modelId小写}` → untilMs

function modelCoolKey(accId, model) {
  return `${accId}∥${model}`.toLowerCase();
}

/** 惰性从库恢复未过期的模型级冷却（首次访问时一次）；库不可用时纯内存降级 */
let modelCoolHydrated = false;
function ensureModelCoolHydrated() {
  if (modelCoolHydrated) return;
  modelCoolHydrated = true;
  try {
    for (const row of store.listModelCooldowns()) {
      // 与 modelCoolKey 同口径：整个 key（含 accId）小写，避免非 UUID 账号 id 大小写错位
      modelCool.set(`${row.accId}∥${row.model}`.toLowerCase(), { until: row.until, reason: row.reason || "" });
    }
  } catch { /* 库不可用：降级为纯内存 */ }
}

/** 模型级冷却/负缓存：untilMs 之后自动豁免；定期清扫防内存膨胀。
 *  opts.backoff = 11102 指数退避（BlockModelBackoff）：命中次数递增，base→cap 封顶 */
function coolAccountModel(accId, model, untilMs, reason, opts) {
  ensureModelCoolHydrated();
  if (modelCool.size > 20000) {
    const now = Date.now();
    for (const [k, v] of modelCool) if (v.until <= now) modelCool.delete(k);
  }
  const key = modelCoolKey(accId, model);
  const lowerModel = String(model).toLowerCase();
  if (opts && opts.backoff) {
    const now = Date.now();
    const cur = modelCool.get(key);
    const hits = cur && cur.until > now ? (cur.hits || 0) + 1 : 0;
    const base = Number(opts.baseMs) > 0 ? Number(opts.baseMs) : untilMs;
    const cap = Number(opts.capMs) > 0 ? Number(opts.capMs) : base * 4;
    const until = Math.min(base * Math.pow(2, hits), cap);
    modelCool.set(key, { until, reason: reason || "", hits });
    store.upsertModelCooldown(accId, lowerModel, until, reason);
    return;
  }
  modelCool.set(key, { until: untilMs, reason: reason || "" });
  store.upsertModelCooldown(accId, lowerModel, untilMs, reason);
}

/** 该账号此模型是否在负缓存中 */
function isModelCooled(accId, model) {
  ensureModelCoolHydrated();
  const hit = modelCool.get(modelCoolKey(accId, model));
  if (!hit) return false;
  if (hit.until <= Date.now()) {
    modelCool.delete(modelCoolKey(accId, model));
    store.deleteModelCooldowns(accId, String(model).toLowerCase());
    return false;
  }
  return true;
}

/** 错误分类冷却：402→exhausted 至次日 04:00；429→60s；5xx→10min；401→relogin */
function coolAccount(id, kind, detail) {
  const now = Date.now();
  switch (kind) {
    case "credit": // 402 积分耗尽
      store.updateAccount(id, { status: "exhausted", coolUntil: nextDay4AM(), coolReason: detail || "积分耗尽" });
      break;
    case "rate": // 429 限流
      store.updateAccount(id, { status: "cooling", coolUntil: now + 60000, coolReason: detail || "上游限流" });
      break;
    case "server": // 5xx / 网络异常
      store.updateAccount(id, { status: "cooling", coolUntil: now + 600000, coolReason: detail || "上游异常" });
      break;
    case "relogin": // 401 刷新失败
      store.updateAccount(id, { status: "relogin", coolUntil: 0, coolReason: detail || "凭证失效，需重新登录" });
      break;
    case "account_blocked": // 11140 账号级风控拦截（WB）：**不按时间复活**，只能靠真实成功解除
      // 档位不能取默认的 60s——风控状态不会自己好，1 分钟后被重新选中又是一次白撞；
      // 也不学 relogin 直接判死：社区实测申诉也可能解不开，但确实有账号恢复的个例。
      // 因此用独立状态 restricted：不进调度、不自动复活、界面如实显示「上游限制中」，
      // 唯一出路是它真的成功一次（noteSuccess → online）。
      // coolUntil 只作展示参考（2h），**不参与**复活判定（effectiveStatus 里 restricted 直接短路）
      store.updateAccount(id, { status: "restricted", coolUntil: now + 2 * 3600000, coolReason: detail || "账号被上游风控拦截" });
      break;
    default:
      store.updateAccount(id, { status: "cooling", coolUntil: now + 60000, coolReason: detail || "" });
  }
}

/** 按绝对时刻冷却（429 对齐上游重置墙钟 / Retry-After / 指数退避等场景需要精确 until） */
function coolAccountMs(id, untilMs, detail) {
  store.updateAccount(id, { status: "cooling", coolUntil: Math.max(Number(untilMs) || 0, Date.now() + 1000), coolReason: detail || "" });
}

// ===== 账号级风控（11140）的「整池连坐暂停」=====
// 事实（2026-10 社区多份实测，见 FORK.md 第九节）：
//   · 11140 是**账号级**风控状态，与提问内容 / 请求头 / 版本号都无关（换 body 仍拦、换号立刻 200）；
//   · 它带**设备连带**性质：同一台机器在短时间内连续把多个号打到 11140，会显著加重连坐
//     （workbuddy2api-hub #422 用户实测「一个任务里 7 个号全被封」——正是"被拦之后立刻换号继续打"）；
//   · 重新登录 / 申诉工单 / 注销重注册**都解不开**（#659 实测），只有上游限制窗口自然到期。
// 所以正确反应是**停手**：单个请求内不再换号试探（策略见 server.cjs 的 accountBlockedStop），
// 且**该渠道被拦下第一个账号就整渠道暂停派发**——期间一个上游请求都不发。
// ⚠ 阈值默认 1（2026-11-11 定）：上游这一波是按「设备/出口」连带判定的，等到第 2 个号才停
// 已经迟了——第一个号被拦就是「这台机器已经被盯上」的信号，继续派发只会把其余好号一起带走。
// 代价是单渠道池会整段不可用（默认 30 分钟），这是刻意的：宁可暂停，不要批量封号。
// 内存态：账号本身的冷却已随 coolAccount 落库（cool_until），重启后这些号照样选不中；
// 这里记的只是「这一波」的聚合节奏，丢了最多让重启后多撞一次，不会把坏号误放回池。
const RESTRICTED_WAVE_DEF = { windowMs: 15 * 60000, min: 1, holdMs: 30 * 60000 };
const restrictedWaves = new Map(); // channel → { hits: number[], holdUntil: number, count: number }

/** 记一次「账号被 11140 拦」并判定是否触发整池暂停。
 *  settings 取 proxy 段：wbRestrictedWaveWindowMs / wbRestrictedWaveMin / wbRestrictedHoldMs。
 *  返回 { hold, until, count, windowMs, min }：hold=true 表示该渠道现在应暂停派发 */
function noteAccountRestricted(channel, settings) {
  const s = settings || {};
  const num = (v, def) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : def);
  const windowMs = num(s.wbRestrictedWaveWindowMs, RESTRICTED_WAVE_DEF.windowMs) || RESTRICTED_WAVE_DEF.windowMs;
  const min = Math.max(1, num(s.wbRestrictedWaveMin, RESTRICTED_WAVE_DEF.min) || RESTRICTED_WAVE_DEF.min);
  // holdMs = 0 显式关闭暂停（与 creditFloor 同款「0 = 关闭」约定）
  const holdMs = s.wbRestrictedHoldMs != null ? num(s.wbRestrictedHoldMs, RESTRICTED_WAVE_DEF.holdMs) : RESTRICTED_WAVE_DEF.holdMs;
  const now = Date.now();
  const cur = restrictedWaves.get(channel) || { hits: [], holdUntil: 0, count: 0 };
  cur.hits = cur.hits.filter((t) => now - t < windowMs);
  cur.hits.push(now);
  cur.count = cur.hits.length;
  let hold = false;
  if (holdMs > 0 && cur.count >= min) {
    cur.holdUntil = Math.max(cur.holdUntil || 0, now + holdMs);
    hold = cur.holdUntil > now;
  }
  restrictedWaves.set(channel, cur);
  return { hold, until: cur.holdUntil || 0, count: cur.count, windowMs, min };
}

/** 该渠道是否处于「风控连坐暂停」中：返回 { until, count } 或 null（到期即失效，不删条目） */
function channelRestricted(channel) {
  const cur = restrictedWaves.get(channel);
  if (!cur || !cur.holdUntil || cur.holdUntil <= Date.now()) return null;
  return { until: cur.holdUntil, count: cur.count || 0 };
}

/** 账号真的成功一次 → 说明上游已解除该渠道的限制，本波计数与暂停一并清掉 */
function clearRestrictedWave(channel) {
  restrictedWaves.delete(channel);
}

// ===== 12153 会话吊销：短窗连续多号止损熔断门（上游 session_dead_gate.go） =====
// 背景：外部 X-Device-Token 过期/离线降级、或同出口触发上游实时设备风控时，可能出现
// 「发一个号即当场 401 并同步吊销 RT（12153）」的连环掉号。已有换号逻辑在一个号被禁用后
// 立即换下一个号重发，叠加客户端自动重试波，会在 1 分钟内把整池本来健康的账号逐个送去作废。
// 策略：同渠道 60s 内出现 2 个**不同**账号的新 12153 → 暂停该渠道派发 2 分钟（激活期内不续期，
// 到期自然解除）；期间后续请求零上游调用直接 503；任意同渠道成功（含单号测活）提前解除。
// 注意：这里的「同渠道」≈ 上游的「域 + 出口」——Electron 网关没有按号分出口池，
// 同渠道共用一个出口，因此以 channel 为 key。
const SESSION_DEAD_DEF = { windowMs: 60000, min: 2, holdMs: 120000 };
const sessionDeadWaves = new Map(); // channel → { hits: Map<uid, ts>, holdUntil }

/**
 * 记一次账号的 12153 会话吊销并判定是否触发渠道级止损熔断。
 * settings 取 proxy 段：wbSessionDeadWindowMs / wbSessionDeadMin / wbSessionDeadHoldMs。
 * 返回 { hold, until, count, windowMs, min }：hold=true 表示该渠道现在应暂停派发。
 */
function noteSessionDeadBurst(channel, uid, settings) {
  const s = settings || {};
  const num = (v, def) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : def);
  const windowMs = num(s.wbSessionDeadWindowMs, SESSION_DEAD_DEF.windowMs) || SESSION_DEAD_DEF.windowMs;
  const min = Math.max(1, num(s.wbSessionDeadMin, SESSION_DEAD_DEF.min) || SESSION_DEAD_DEF.min);
  // holdMs = 0 显式关闭熔断（与 creditFloor 同款「0 = 关闭」约定）
  const holdMs = s.wbSessionDeadHoldMs != null ? num(s.wbSessionDeadHoldMs, SESSION_DEAD_DEF.holdMs) : SESSION_DEAD_DEF.holdMs;
  const now = Date.now();
  let cur = sessionDeadWaves.get(channel);
  if (!cur) { cur = { hits: new Map(), holdUntil: 0 }; sessionDeadWaves.set(channel, cur); }
  // 激活期内：不续期、不重复记账（保守自然解除）
  if (cur.holdUntil > now) {
    return { hold: true, until: cur.holdUntil, count: cur.hits.size, windowMs, min };
  }
  if (cur.holdUntil) { cur.holdUntil = 0; cur.hits.clear(); }
  for (const [u, t] of cur.hits) if (now - t > windowMs) cur.hits.delete(u);
  cur.hits.set(String(uid || ""), now);
  if (holdMs > 0 && cur.hits.size >= min) {
    cur.holdUntil = now + holdMs;
    const count = cur.hits.size;
    cur.hits.clear();
    return { hold: true, until: cur.holdUntil, count, windowMs, min };
  }
  return { hold: false, until: 0, count: cur.hits.size, windowMs, min };
}

/** 该渠道当前是否处于 12153 止损熔断中：返回 { until } 或 null（到期即失效） */
function sessionDeadHeld(channel) {
  const cur = sessionDeadWaves.get(channel);
  if (!cur || !cur.holdUntil || cur.holdUntil <= Date.now()) return null;
  return { until: cur.holdUntil };
}

/** 同渠道任意请求成功 → 提前解除 12153 止损熔断并清空窗口计数 */
function clearSessionDeadWave(channel) {
  sessionDeadWaves.delete(channel);
}

// ===== 大请求轮换（11140 封号画像的防御）=====
// 依据 ithtelab/workbuddy-manager #387：5 个号同批被 11140 封禁，封禁前最后成功的请求是
// 58.6 万~60.7 万 token，与 #384 的 61~65 万 token 画像吻合，现场还有 70 万 token 级请求在跑。
// 该项目的对策是 large_request_bytes + large_request_cooldown：大请求不给同一个号连打。
//
// 本仓库实测 4 个 AI 号的最大请求 70 万~89 万 token，全部高于该画像 → 必须做这条。
// 语义刻意做得**最轻**：只做「短时间内跳过该账号×模型」，不罚号、不改状态、不落库——
// 大请求本身不是错误，只是不该反复落在同一个号上。到期自动失效，重启即清（无害）。
const largeReqHold = new Map(); // `${accId}∥${model}` → untilMs

/** 标记「该账号×模型刚发过大请求」，untilMs 之前优先换号 */
function holdLargeRequest(accId, model, untilMs) {
  if (!accId || !model) return;
  const until = Number(untilMs) || 0;
  if (until <= Date.now()) return;
  if (largeReqHold.size > 20000) {
    const now = Date.now();
    for (const [k, v] of largeReqHold) if (v <= now) largeReqHold.delete(k);
  }
  largeReqHold.set(modelCoolKey(accId, model), until);
}

/** 该账号×模型是否处于「刚发过大请求」的跳过期 */
function isLargeRequestHeld(accId, model) {
  const k = modelCoolKey(accId, model);
  const until = largeReqHold.get(k);
  if (!until) return false;
  if (until <= Date.now()) {
    largeReqHold.delete(k);
    return false;
  }
  return true;
}

// ===== 并发租约 / 防惊群 / 软限流指数 / 会话判定计数（内存态） =====



const inFlight = new Map(); // accId → 在途请求数
const lastPickAt = new Map(); // accId → 上次被 pickAccount 选中的时间戳
const softStreaks = new Map(); // accId → 连续 429（无明示重置时间）次数
const sessionDeadFails = new Map(); // accId → 连续凭证失效次数（3 次才判废）
const serverFails = new Map(); // accId → 连续 5xx/网络失败次数（熔断器：3 次起 30m 指数封顶 6h）

function acquireAccount(id) { inFlight.set(id, (inFlight.get(id) || 0) + 1); }
function releaseAccount(id) {
  const n = (inFlight.get(id) || 1) - 1;
  if (n <= 0) inFlight.delete(id);
  else inFlight.set(id, n);
}
function inFlightCount(id) {
  return inFlight.get(id) || 0;
}

/** 429 无明示重置时间时的有界指数退避：60s 基数翻倍封顶 2h（CooldownSoftRate 语义） */
function softBackoffMs(id) {
  const n = softStreaks.get(id) || 0;
  softStreaks.set(id, n + 1);
  return Math.min(60000 * Math.pow(2, Math.min(n, 7)), 2 * 3600000);
}

/** 凭证失效计数：返回是否已达判废阈值（连续 3 次，sessionDeadThreshold=3） */
function noteSessionDead(id) {
  const n = (sessionDeadFails.get(id) || 0) + 1;
  sessionDeadFails.set(id, n);
  return n >= 3;
}

/** 5xx/网络熔断（breaker：连续 3 次起 30m 指数封顶 6h）。
 *  返回冷却截止时刻；未达触发阈值返回 0（调用方走基础冷却） */
function noteServerError(id) {
  const n = (serverFails.get(id) || 0) + 1;
  serverFails.set(id, n);
  if (n < 3) return 0;
  return Date.now() + Math.min(30 * 60000 * Math.pow(2, Math.min(n - 3, 3)), 6 * 3600000);
}

/** 成功收尾：清软限流 streak / 凭证失效计数 / 熔断计数 / 该账号该模型的负缓存（NoteSuccess 语义）。
 *  同时是 **restricted（11140）唯一的解封通道**：能真实成功一次，才证明上游已经放行。
 *  这里不做「到期自动复活」——上游不给时间，本地猜一个只会骗自己。 */
function noteSuccess(id, model) {
  if (id == null) return;
  softStreaks.delete(id);
  sessionDeadFails.delete(id);
  serverFails.delete(id);
  if (model) {
    modelCool.delete(modelCoolKey(id, model));
    store.deleteModelCooldowns(id, String(model).toLowerCase());
  }
  // 11140 限制：只有真实成功才解除（并清掉当初的证据留痕）
  try {
    const acc = store.getAccount(id);
    if (acc && acc.status === "restricted") {
      store.updateAccount(id, { status: "online", coolUntil: 0, coolReason: "" });
    }
  } catch { /* 读库失败不影响成功路径 */ }
}

/** 手动解除冷却（号池页「解冷却」按钮）：账号级清状态立即回 online；
    该账号的模型级负缓存一并豁免——只解账号级的话调度照样跳过，等于没解 */
function releaseCool(id) {
  ensureModelCoolHydrated();
  const acc = store.getAccount(id);
  if (!acc) return { ok: false, message: "账号不存在" };
  // 手动解除 = 用户明确要求给这个号一次干净的重来：把内存里的「连续失败」熔断计数一并清零。
  // 不清的话下一次同类错立刻按更高档再冷（serverFails 3→30min、4→60min…，实测踩过），
  // 而且「解冷却」按钮看起来像没生效。
  serverFails.delete(id);
  softStreaks.delete(id);
  sessionDeadFails.delete(id);
  // key 存的是 toLowerCase 后的 `${accId}∥${model}`，前缀匹配同样 lower
  const prefix = `${String(id).toLowerCase()}∥`;
  let releasedModels = 0;
  for (const k of modelCool.keys()) {
    if (k.startsWith(prefix)) {
      modelCool.delete(k);
      releasedModels++;
    }
  }
  store.deleteModelCooldowns(id, null); // 库里的模型级负缓存一并清（重启后不复活）
  if (acc.status === "cooling" || acc.status === "restricted") {
    // restricted（11140）也给手动出口：上游到底有没有放行，用户比本地计时更可能知道
    // （比如他刚在官方客户端试过能用）。放回 online 后若仍被拦，会再撞一次并被重新标记，
    // 代价只有一次请求——但绝不替用户永久锁死。
    store.updateAccount(id, { status: "online", coolUntil: 0, coolReason: "" });
    return { ok: true, releasedModels, wasRestricted: acc.status === "restricted" };
  }
  // 账号级不 cooling 但存在模型级负缓存（6004/11102 只罚"账号×模型"，不落账号状态）：
  // 同样允许解除，否则墙钟冷却期间用户没有手动出口（持久化后负缓存跨重启存活）
  if (releasedModels > 0) return { ok: true, releasedModels };
  return { ok: false, message: "该账号不在冷却中" };
}

/** 该账号当前生效的模型级负缓存列表（号池页展示 + 解冷却入口判断）：
    6004/11102 只罚"账号×模型"不落账号状态，前端靠它才能看见并手动解除 */
function accountModelCool(id) {
  ensureModelCoolHydrated();
  const prefix = `${String(id).toLowerCase()}∥`;
  const now = Date.now();
  const out = [];
  for (const [k, v] of modelCool) {
    if (!k.startsWith(prefix)) continue;
    if (v.until <= now) continue;
    out.push({ model: k.slice(prefix.length), until: v.until, reason: v.reason || "" });
  }
  return out;
}

/** 号池聚合视图（号池卡片顶部：总余额/账号数/可用/最早到期/今日消耗，单一数据源实时推导） */
function poolSummary(channel) {
  const accs = poolAccounts(channel);
  const now = Date.now();
  const online = accs.filter((a) => a.status === "online" && a.hasToken);
  const expires = accs.map((a) => a.expiresAt).filter((t) => t > 0);
  return {
    channel,
    // -1 = 无限额度哨兵：不进总量（不是负数也不是真余额）
    totalCredits: online.reduce((s, a) => s + (a.credits > 0 ? a.credits : 0), 0),
    // 池内存在 -1 无限账号：cost-first 路由排序把它按超大余额参与（现状 totalCredits 不含 -1，
    // 全无限账号的渠道打分恒为 1 会垫底，付费反而排在免费后面）
    unlimited: online.some((a) => a.credits === -1),
    accountCount: accs.length,
    onlineCount: online.length,
    earliestExpire: expires.length ? Math.min(...expires) : 0,
    expiringSoon: accs.some((a) => a.expiresAt > 0 && a.expiresAt - now < expiringSoonMs()),
    todayReq: accs.reduce((s, a) => s + a.todayReq, 0),
    todayTokens: accs.reduce((s, a) => s + a.todayTokens, 0),
    lastCreditsAt: accs.reduce((m, a) => Math.max(m, a.creditsAt || 0), 0),
  };
}

module.exports = {
  effectiveStatus, deriveAccountCredits, decoratePackageStates, setExpiringSoonDays, expiringSoonMs, poolAccounts, pickAccount, coolAccount, coolAccountMs,
  coolAccountModel, isModelCooled, accountModelCool, poolSummary, nextDay4AM,
  acquireAccount, releaseAccount, inFlightCount, softBackoffMs, noteSessionDead, noteServerError, noteSuccess,
  releaseCool, zeroBalanceUsable,
  setCreditFloor, getCreditFloor, modelRateOf, modelConfirmedPaid, isCreditExhausted,
  // 账号级风控（11140）连坐暂停：记波次 / 查暂停 / 成功后清
  noteAccountRestricted, channelRestricted, clearRestrictedWave, RESTRICTED_WAVE_DEF,
  // 12153 会话吊销短窗多号止损熔断门
  noteSessionDeadBurst, sessionDeadHeld, clearSessionDeadWave,
  // 大请求轮换（11140 封号画像防御）：标「刚发过大请求」/ 查跳过期
  holdLargeRequest, isLargeRequestHeld,
};
