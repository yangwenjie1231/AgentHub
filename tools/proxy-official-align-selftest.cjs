/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-11-29
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 官方客户端对齐自测（2026-11-29 全部对齐 5.11.x）。
//
// 依据：yreidev/workbuddy2api-panel 的 docs/official-client.md——它靠**解包 macOS 安装包
// 逐函数比对**得出取值，是目前最可靠的一份对照（不是猜测、不是抓包个例）。
//
// 钉住四类容易反复出错的点：
//   ① CLI 段必须用**安装包内置**版本（2.176.0），不能用 npm 最新版——
//      npm 的 CLI 几乎每天发版，混用会凑出「官方不存在的组合」；
//   ② X-Client-Product 取 applicationName（国际 workbuddy-ai / 国内 WorkBuddy），
//      不是 productName、不是 ideName、更不是小写无后缀的 "workbuddy"；
//   ③ X-Client-Platform 是 normalizePlatform 映射值（win32→windows），不是原始值；
//   ④ 11140 需要「code + 文案」双判：该 code 也承载模型级限流文案，
//      只按 code 判会把临时限流的好号误封。
//
// 用法：node tools/proxy-official-align-selftest.cjs
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-align-"));
process.env.AGENTHUB_DATA_DIR = tmp;
process.env.AGENT_SKILLS_HOME = path.join(tmp, "Skills");

let pass = 0;
let fail = 0;
const failures = [];
function T(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { pass++; console.log(`  ok  ${name}`); })
    .catch((e) => { fail++; failures.push(`${name}: ${(e && e.message) || e}`); console.log(`FAIL  ${name}: ${(e && e.message) || e}`); });
}
function assert(cond, msg) { if (!cond) throw new Error("断言失败: " + msg); }

const rules = require("../electron/backend/proxy/rules.cjs");
const D = rules.DEFAULTS["headers.json"];

async function main() {
  const store = require("../electron/backend/proxy/store.cjs");
  const pool = require("../electron/backend/proxy/pool.cjs");
  store.open();
  rules.init();

  console.log("1. CLI 段 = 安装包内置版本（不是 npm 最新版）");
  // ⚠ 不在这里写死具体版本号（FORK.md 第十节教训：写死会让「上游换版本」变成「自测变红」，
  // 逼人改测试而不是改配置）。这里只校验**形状与内部自洽**，具体值由
  // tools/proxy-client-version-selftest.cjs 的在线自检盯。
  await T("两区 cliVersion 都是「安装包内置」的 2.x 形态（不是 npm 的 2.19x 最新版）", () => {
    for (const [name, cfg] of [["AI", D.workbuddy_ai], ["CN", D.workbuddy]]) {
      assert(/^2\.\d{3}\.\d+$/.test(cfg.cliVersion), `${name} CLI 版本形态不对: ${cfg.cliVersion}`);
      // npm 上 2.186+ 是桌面端尚未内置的版本；官方内置一直落后 npm 若干版
      assert(Number(cfg.cliVersion.split(".")[1]) < 195, `${name} CLI 疑似用了 npm 最新版: ${cfg.cliVersion}`);
    }
  });
  await T("UA 里的 CLI 段与 cliVersion 一致", () => {
    for (const [name, cfg] of [["AI", D.workbuddy_ai], ["CN", D.workbuddy]]) {
      assert(String(cfg.userAgent).includes(`CLI/${cfg.cliVersion}`), `${name} UA 缺 CLI 段: ${cfg.userAgent}`);
    }
  });
  await T("桌面端版本与 UA 自洽（5.1x 形态）", () => {
    for (const [name, cfg] of [["AI", D.workbuddy_ai], ["CN", D.workbuddy]]) {
      assert(/^5\.\d{1,2}\.\d+$/.test(cfg.clientVersion), `${name} clientVersion 形态不对: ${cfg.clientVersion}`);
      assert(String(cfg.userAgent).includes(cfg.clientVersion), `${name} UA 与 clientVersion 不一致`);
      assert(cfg.catalogUA === cfg.userAgent, `${name} catalogUA 应与 userAgent 同源`);
      assert(cfg.billingUA === `WorkBuddy/${cfg.clientVersion}`, `${name} billingUA 应为单段: ${cfg.billingUA}`);
    }
  });

  console.log("2. X-Client-Product / X-Client-Platform 取值");
  await T("clientProduct 取 applicationName：国际 workbuddy-ai / 国内 WorkBuddy", () => {
    assert(D.workbuddy_ai.clientProduct === "workbuddy-ai", "国际版应为 workbuddy-ai，实际 " + D.workbuddy_ai.clientProduct);
    assert(D.workbuddy.clientProduct === "WorkBuddy", "国内版应为 WorkBuddy，实际 " + D.workbuddy.clientProduct);
    // 回归：曾经写成小写无后缀的 "workbuddy"（错值）
    assert(D.workbuddy_ai.clientProduct !== "workbuddy", "不得用错值 workbuddy");
  });
  await T("clientPlatform 是映射值 windows（不是原始值 win32）", () => {
    for (const [name, cfg] of [["AI", D.workbuddy_ai], ["CN", D.workbuddy]]) {
      assert(cfg.clientPlatform === "windows", `${name} 应为映射值 windows，实际 ` + cfg.clientPlatform);
      assert(cfg.clientPlatform !== "win32", `${name} 不得发原始值 win32`);
    }
  });
  await T("clientProduct/clientPlatform 在强制同步字段里（否则改代码不生效）", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "proxy", "rules.cjs"), "utf8");
    const block = src.slice(src.indexOf("FORCE_IDENTITY_FIELDS"), src.indexOf("];", src.indexOf("FORCE_IDENTITY_FIELDS")));
    assert(/clientProduct/.test(block), "FORCE_IDENTITY_FIELDS 应含 clientProduct");
    assert(/clientPlatform/.test(block), "FORCE_IDENTITY_FIELDS 应含 clientPlatform");
  });

  console.log("3. 出站头实际取值（走 adapter 真代码）");
  const adapters = require("../electron/backend/proxy/adapters.cjs");
  await T("WorkBuddy AI 对话头：x-client-product = workbuddy-ai、platform = windows", () => {
    const ad = adapters.get("workbuddy_ai");
    const h = ad.headers({ uid: "u-align-1", channel: "workbuddy_ai" }, { token: "tk" });
    assert(h["x-client-product"] === "workbuddy-ai", "x-client-product 错: " + h["x-client-product"]);
    assert(h["x-client-platform"] === "windows", "x-client-platform 错: " + h["x-client-platform"]);
    assert(h["x-client-version"] === D.workbuddy_ai.clientVersion, "x-client-version 错: " + h["x-client-version"]);
    assert(h["x-product-version"] === D.workbuddy_ai.clientVersion, "x-product-version 错");
    assert(h["x-agent-runtime"] === "local-agent", "x-agent-runtime 错");
  });
  await T("WorkBuddy CN 对话头：x-client-product = WorkBuddy", () => {
    const ad = adapters.get("workbuddy");
    const h = ad.headers({ uid: "u-align-2", channel: "workbuddy" }, { token: "tk" });
    assert(h["x-client-product"] === "WorkBuddy", "CN x-client-product 错: " + h["x-client-product"]);
    assert(h["x-client-platform"] === "windows", "CN x-client-platform 错");
  });

  console.log("4. 请求体新增字段（5.11.x 内置 CLI 2.176.0）");
  await T("cache_retention 默认补 long，且保留客户端显式值", () => {
    const ad = adapters.get("workbuddy_ai");
    const acc = { uid: "u-align-3", channel: "workbuddy_ai" };
    const base = { model: "glm-5.3", messages: [{ role: "system", content: "s" }, { role: "user", content: "hi" }] };
    const b1 = ad.rewriteBody("glm-5.3", { ...base }, acc);
    assert(b1.cache_retention === "long", "应补 long，实际 " + b1.cache_retention);
    const b2 = ad.rewriteBody("glm-5.3", { ...base, cache_retention: "short" }, acc);
    assert(b2.cache_retention === "short", "应保留客户端显式 short，实际 " + b2.cache_retention);
  });
  await T("extra_vars.harnessMetadata 是 JSON 字符串且含 schemaVersion/harnessVersion/stepIndex/agent", () => {
    const ad = adapters.get("workbuddy_ai");
    const acc = { uid: "u-align-4", channel: "workbuddy_ai" };
    const b = ad.rewriteBody("glm-5.3", {
      model: "glm-5.3",
      messages: [{ role: "system", content: "s" }, { role: "user", content: "hi" }],
    }, acc);
    const ev = b.extra_vars || {};
    assert(typeof ev.harnessMetadata === "string", "harnessMetadata 必须是 JSON **字符串**（官方如此）");
    const m = JSON.parse(ev.harnessMetadata);
    assert(m.schemaVersion === 1, "schemaVersion 应为 1");
    assert(m.harnessVersion === D.workbuddy_ai.cliVersion, "harnessVersion 应等于 cliVersion，实际 " + m.harnessVersion);
    assert(m.stepIndex === 0, "首轮（system+user）stepIndex 应为 0，实际 " + m.stepIndex);
    assert(m.agent && m.agent.depth === 0, "agent.depth 应为 0");
  });
  // 5.13.x（官方 2026-12-26 对照）：末尾是 user 写 "user"，tool / assistant 等非 user 写 "agent"
  await T("extra_vars.initiator：末尾是 user 写 user，末尾是 tool 写 agent", () => {
    const ad = adapters.get("workbuddy_ai");
    const acc = { uid: "u-align-5", channel: "workbuddy_ai" };
    const b1 = ad.rewriteBody("glm-5.3", {
      model: "glm-5.3",
      messages: [{ role: "system", content: "s" }, { role: "user", content: "hi" }],
    }, acc);
    assert((b1.extra_vars || {}).initiator === "user", "末条 user 应写 initiator=user");
    const b2 = ad.rewriteBody("glm-5.3", {
      model: "glm-5.3",
      messages: [
        { role: "system", content: "s" },
        { role: "user", content: "hi" },
        { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "r" },
      ],
    }, acc);
    assert((b2.extra_vars || {}).initiator === "agent", "末条 tool 应写 initiator=agent");
  });
  await T("已有 extra_vars 的其它键被保留（官方是合并写入）", () => {
    const ad = adapters.get("workbuddy_ai");
    const acc = { uid: "u-align-6", channel: "workbuddy_ai" };
    const b = ad.rewriteBody("glm-5.3", {
      model: "glm-5.3",
      messages: [{ role: "system", content: "s" }, { role: "user", content: "hi" }],
      extra_vars: { userCustom: "keep-me" },
    }, acc);
    assert(b.extra_vars.userCustom === "keep-me", "必须保留客户端已有的 extra_vars 键");
    assert(typeof b.extra_vars.harnessMetadata === "string", "同时要补 harnessMetadata");
  });

  console.log("5. 11140 双判：封号 vs 限流（同一个 code 两种语义）");
  await T("账号级限制（displayMsg=账号存在异常行为）→ 判封号", () => {
    const ad = adapters.get("workbuddy_ai");
    const raw = '{"code":11140,"msg":"request illegal","displayMsg":{"zh":"账号存在异常行为，已被限制使用","en":"Your account has been restricted due to unusual activity"}}';
    const r = ad.classifyError({ status: 403, code: 11140, body: raw });
    assert(r && r.kind === "account_blocked", "应判 account_blocked，实际 " + (r && r.kind));
  });
  await T("11140 + rate-limiting 文案 → **不**判封号（否则误封好号）", () => {
    const ad = adapters.get("workbuddy_ai");
    const e = { status: 429, code: 11140, body: '{"code":11140,"msg":"The model provider is rate-limiting requests."}' };
    const r = ad.classifyError(e);
    assert(r === null, "限流形态不该判 account_blocked，实际 " + (r && r.kind));
  });
  await T("11-128（msg 同为 request illegal）不判封号", () => {
    const ad = adapters.get("workbuddy_ai");
    const e = { status: 400, code: 11-128, body: '{"code":11-128,"msg":"request illegal","displayMsg":{"zh":"请求被拦截，请重新发送"}}' };
    assert(ad.classifyError(e) === null, "11-128 不得判 account_blocked");
  });
  await T("只有 request illegal（无 11140）不判封号", () => {
    const ad = adapters.get("workbuddy_ai");
    assert(ad.classifyError({ status: 403, message: "request illegal" }) === null, "纯 request illegal 不得定性");
  });

  console.log("6. 大请求轮换");
  await T("holdLargeRequest 标记后 isLargeRequestHeld 命中，过期自动失效", () => {
    const id = "acc-large-1";
    const model = "glm-5.3";
    assert(pool.isLargeRequestHeld(id, model) === false, "初始不应处于跳过期");
    pool.holdLargeRequest(id, model, Date.now() + 60000);
    assert(pool.isLargeRequestHeld(id, model) === true, "标记后应命中");
    // 其他模型不受影响（账号×模型粒度）
    assert(pool.isLargeRequestHeld(id, "other-model") === false, "不应影响其它模型");
    // 拨到过期
    pool.holdLargeRequest(id, model, Date.now() - 1000);
    // 已过期的时间戳不该写入 → 仍保持上次的 until（未过期），这里直接验证过期语义
    const src = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "proxy", "pool.cjs"), "utf8");
    assert(/if \(until <= Date\.now\(\)\) return;/.test(src), "已过期的时间戳应直接忽略");
  });
  await T("配置默认：largeRequestTokens=200000 / largeRequestCooldownMs=90000", () => {
    const cfg = require("../electron/backend/config.cjs");
    const d = cfg.defaultConfig ? cfg.defaultConfig() : null;
    assert(d && d.proxy, "默认配置应含 proxy");
    assert(d.proxy.largeRequestTokens === 200000, "largeRequestTokens 默认应为 200000，实际 " + d.proxy.largeRequestTokens);
    assert(d.proxy.largeRequestCooldownMs === 90000, "largeRequestCooldownMs 默认应为 90000，实际 " + d.proxy.largeRequestCooldownMs);
  });

  console.log("");
  console.log(fail ? `RESULT: ${fail} failed` : "官方客户端对齐自测全过");
  if (fail) console.log(failures.join("\n"));
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("自测异常：", (e && e.stack) || e);
  process.exit(1);
});
