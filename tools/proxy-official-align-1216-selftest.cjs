/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-16
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 官方 5.12/5.13 对齐自测（2026-12-16）。
//
// 依据 yreidev/workbuddy2api-panel（2026-12-14 解包 5.13.1 / 5.12.4 逐函数比对）。
//
// 钉住这一轮新增的五件事：
//   ① OpenAI SDK 6.25.0 → 7.39.0（X-Stainless-Package-Version）；
//   ② X-Agent-Core: agent-cli **只国内版**发（国际版 CLI 2.181.0 尚未引入）；
//   ③ 业务码 14022/14023 = 额度耗尽（次日 04:00）、14024 = 模型池限额（只摘该模型）；
//   ④ 国内版登录 auth/state 带 X-Device-Id / X-Channel-Device-Id / X-Device-Name，国际版不带；
//   ⑤ 版本三件套按域成对（国内 5.13.1+2.185.0、国际 5.12.5+2.181.0）。
//
// 用法：node tools/proxy-official-align-1216-selftest.cjs
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-1216-"));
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

const RULES_SRC = path.join(__dirname, "..", "electron", "backend", "proxy", "rules.cjs");
const ADAPTERS_SRC = path.join(__dirname, "..", "electron", "backend", "proxy", "adapters.cjs");
const SERVER_SRC = path.join(__dirname, "..", "electron", "backend", "proxy", "server.cjs");
const DISCOVERY_SRC = path.join(__dirname, "..", "electron", "backend", "proxy", "discovery.cjs");

async function main() {
  const rules = require("../electron/backend/proxy/rules.cjs");
  rules.init();
  const adapters = require("../electron/backend/proxy/adapters.cjs");
  const D = rules.DEFAULTS["headers.json"];

  console.log("1. 版本三件套（按域成对，CLI 用安装包内置版本）");
  await T("国内版 5.13.x + CLI 2.185.0", () => {
    assert(/^5\.13\.\d+$/.test(D.workbuddy.clientVersion), "国内版 clientVersion 应 5.13.x，实际 " + D.workbuddy.clientVersion);
    assert(/^2\.\d{3}\.\d+$/.test(D.workbuddy.cliVersion), "国内版 CLI 形态错: " + D.workbuddy.cliVersion);
    assert(
      D.workbuddy.userAgent === `WorkBuddy/${D.workbuddy.clientVersion} WorkBuddy/${D.workbuddy.clientVersion} CLI/${D.workbuddy.cliVersion}`,
      "国内版 UA 形状错: " + D.workbuddy.userAgent
    );
  });
  await T("国际版 5.1x + 安装包内置 CLI（形状自洽，不写死具体版本）", () => {
    assert(/^5\.1[0-9]\.\d+$/.test(D.workbuddy_ai.clientVersion), "国际版 clientVersion 形态错: " + D.workbuddy_ai.clientVersion);
    assert(/^2\.\d{3}\.\d+$/.test(D.workbuddy_ai.cliVersion), "国际版 CLI 形态错: " + D.workbuddy_ai.cliVersion);
    assert(
      D.workbuddy_ai.userAgent === `WorkBuddy/${D.workbuddy_ai.clientVersion} workbuddy-ai/${D.workbuddy_ai.clientVersion} CLI/${D.workbuddy_ai.cliVersion}`,
      "国际版 UA 形状错: " + D.workbuddy_ai.userAgent
    );
  });
  await T("UA / catalogUA / billingUA 三者与版本号自洽（防版本号各写各的）", () => {
    for (const [n, c] of [["CN", D.workbuddy], ["AI", D.workbuddy_ai]]) {
      assert(String(c.userAgent).includes(`CLI/${c.cliVersion}`), `${n} UA 缺 CLI 段`);
      assert(String(c.userAgent).includes(c.clientVersion), `${n} UA 缺桌面端版本`);
      assert(c.catalogUA === c.userAgent, `${n} catalogUA 应与 UA 同源`);
      assert(c.billingUA === `WorkBuddy/${c.clientVersion}`, `${n} billingUA 应为单段`);
      // 禁止出现 npm 上的 CLI 版本（2.18x/2.19x）
      assert(!/CLI\/2\.(18[6-9]|19)/.test(String(c.userAgent)), `${n} UA 混入 npm CLI 版本: ${c.userAgent}`);
    }
  });

  console.log("2. OpenAI SDK 7.39.0");
  await T("两域 stainlessPackageVersion 都是 7.39.0", () => {
    assert(D.workbuddy.stainlessPackageVersion === "7.39.0", "国内版应为 7.39.0，实际 " + D.workbuddy.stainlessPackageVersion);
    assert(D.workbuddy_ai.stainlessPackageVersion === "7.39.0", "国际版应为 7.39.0，实际 " + D.workbuddy_ai.stainlessPackageVersion);
  });
  await T("出站头实际发 X-Stainless-Package-Version: 7.39.0（不是 6.25.0）", () => {
    const ad = adapters.get("workbuddy_ai");
    const h = ad.headers({ uid: "u1", channel: "workbuddy_ai" }, { token: "tk" });
    assert(h["x-stainless-package-version"] === "7.39.0", "实际 " + h["x-stainless-package-version"]);
    assert(h["x-stainless-runtime-version"] === "v22.21.1", "runtime 应 v22.21.1");
  });

  console.log("3. X-Agent-Core（5.13.4 起两域都发）");
  await T("国内版对话头带 x-agent-core: agent-cli", () => {
    const h = adapters.get("workbuddy").headers({ uid: "u2", channel: "workbuddy" }, { token: "tk" });
    assert(h["x-agent-core"] === "agent-cli", "国内版应带 agent-cli，实际 " + h["x-agent-core"]);
  });
  await T("国际版 5.13.4 起也带 x-agent-core: agent-cli", () => {
    const h = adapters.get("workbuddy_ai").headers({ uid: "u3", channel: "workbuddy_ai" }, { token: "tk" });
    assert(h["x-agent-core"] === "agent-cli", "国际版应带 agent-cli，实际 " + h["x-agent-core"]);
  });
  await T("X-Agent-Core 在强制同步字段里（否则旧磁盘配置锁死空值）", () => {
    const src = fs.readFileSync(RULES_SRC, "utf8");
    const blk = src.slice(src.indexOf("FORCE_IDENTITY_FIELDS"), src.indexOf("];", src.indexOf("FORCE_IDENTITY_FIELDS")));
    assert(/agentCore/.test(blk), "FORCE_IDENTITY_FIELDS 应含 agentCore");
  });

  console.log("4. 业务码 14022 / 14023 / 14024");
  await T("14022/14023（部门/企业资源包额度用完）→ credit（次日 04:00）", () => {
    const src = fs.readFileSync(SERVER_SRC, "utf8");
    assert(/\\b1402\[23\]\\b/.test(src), "应有 14022/14023 的判定");
    const seg = src.slice(src.indexOf("1402[23]"), src.indexOf("1402[23]") + 300);
    assert(/kind: "credit"/.test(seg), "应归 credit: " + seg.slice(0, 200));
  });
  await T("14024（模型池限额）→ model_rate（只摘该模型，换模型可用）", () => {
    const src = fs.readFileSync(SERVER_SRC, "utf8");
    const i = src.indexOf("\\b14024\\b");
    assert(i > 0, "应有 14024 的判定");
    const seg = src.slice(i, i + 400);
    assert(/kind: "model_rate"/.test(seg), "应归 model_rate: " + seg.slice(0, 240));
    // 绝不能归 credit（那会把还有免费模型的号锁到次日）
    assert(!/kind: "credit"/.test(seg), "14024 不得归 credit（会误锁整号）");
  });
  await T("流内错误帧的 message 带上业务码（否则 server 侧认不到 14024）", () => {
    const src = fs.readFileSync(ADAPTERS_SRC, "utf8");
    assert(/const label = codeNum \?/.test(src), "流内错误应把 code 写进 message");
    assert(/codeNum === 14024/.test(src), "流内映射应含 14024 → 429");
    assert(/codeNum === 14022/.test(src), "流内映射应含 14022 → 402");
  });

  console.log("5. 登录 auth/state 设备头（5.13.4 起两域都发）");
  await T("wbLoginDeviceHeaders：两域都给三项", () => {
    const src = fs.readFileSync(DISCOVERY_SRC, "utf8");
    assert(/function wbLoginDeviceHeaders/.test(src), "应有 wbLoginDeviceHeaders");
    const seg = src.slice(src.indexOf("function wbLoginDeviceHeaders"), src.indexOf("function wbLoginDeviceHeaders") + 400);
    assert(/channel !== "workbuddy" && channel !== "workbuddy_ai"/.test(seg), "两域都应给设备头");
  });
  await T("设备 id 是小写 UUID v4 形状，且 Name 做了 URL 编码", () => {
    const src = fs.readFileSync(DISCOVERY_SRC, "utf8");
    const seg = src.slice(src.indexOf("function wbLoginDeviceHeaders"), src.indexOf("function wbLoginDeviceHeaders") + 2000);
    assert(/0x40/.test(seg), "UUID 版本位应置 4");
    assert(/0x80/.test(seg), "UUID variant 位应置 10");
    assert(/encodeURIComponent/.test(seg), "设备名应 URL 编码");
    assert(/x-channel-device-id/.test(seg), "应带 X-Channel-Device-Id（与 X-Device-Id 同值）");
  });
  await T("auth/state 调用点已接入设备头", () => {
    const src = fs.readFileSync(DISCOVERY_SRC, "utf8");
    assert(/wbHeaders\(channel, wbLoginDeviceHeaders\(channel\)\)/.test(src), "auth/state 应传设备头");
  });

  console.log("");
  console.log(fail ? `RESULT: ${fail} failed` : "5.12/5.13 对齐自测全过");
  if (fail) console.log(failures.join("\n"));
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("自测异常：", (e && e.stack) || e);
  process.exit(1);
});
