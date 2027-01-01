/**
 * ============================================================
 *  作者：沐晖
 *  日期：2027-01-01
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 2026-12-30 上游两处加固的自测（yreidev/workbuddy2api-panel）：
//   A. 617cc24a：模型级限流按上游重置墙钟冷却（不截断），但对 >7 天的极端异常值兜底回 10min；
//   B. 043d8aa7：目录刷新拿到 12153 时把会话失效信号透出、隔离账号并轮换下一个。
//
// 用法：node tools/proxy-wb-catalog-12153-reset-selftest.cjs
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-wb-reset-catalog-"));
if (!process.env.AGENTHUB_DATA_DIR) process.env.AGENTHUB_DATA_DIR = path.join(tmp, "data");
process.env.APPDATA = tmp;
process.env.LOCALAPPDATA = path.join(tmp, "LocalAppData");

let pass = 0;
let fail = 0;
const failures = [];
function T(name, fn) {
  return Promise.resolve().then(fn)
    .then(() => { pass++; console.log(`  ok  ${name}`); })
    .catch((e) => { fail++; failures.push(`${name}: ${(e && e.message) || e}`); console.log(`FAIL  ${name}: ${(e && e.message) || e}`); });
}
function assert(cond, msg) { if (!cond) throw new Error("断言失败: " + msg); }

async function main() {
  const store = require("../electron/backend/proxy/store.cjs");
  const rules = require("../electron/backend/proxy/rules.cjs");
  const pool = require("../electron/backend/proxy/pool.cjs");
  const server = require("../electron/backend/proxy/server.cjs");
  const adapters = require("../electron/backend/proxy/adapters.cjs");
  store.open();
  rules.init();

  console.log("A. 模型级限流：上游重置墙钟优先 + >7 天兜底");
  const accId = store.addAccount({
    channel: "workbuddy_ai", uid: "u-reset-mrate", name: "限流号", token: "tk-reset",
    source: "paste", expiresAt: Date.now() + 7200000,
  });
  await T("2 小时后的上游重置时间被直接采用（不截断到软冷却上限）", () => {
    const target = Date.now() + 2 * 3600000;
    server.applyCool(accId, "m-normal", { kind: "model_rate", resetMs: target }, "code 6004：usage exceeds frequency limit ... will reset at");
    const row = pool.accountModelCool(accId).find((x) => x.model === "m-normal");
    assert(row, "应有 m-normal 的模型冷却记录");
    assert(Math.abs(row.until - target) < 5000, "冷却截止应≈上游墙钟: " + Math.round((row.until - Date.now()) / 60000) + "min");
  });
  await T(">7 天的极端异常重置时间不采信 → 兜底约 10min", () => {
    const target = Date.now() + 10 * 86400000;
    server.applyCool(accId, "m-extreme", { kind: "model_rate", resetMs: target }, "code 6004：... will reset at 10 days later");
    const row = pool.accountModelCool(accId).find((x) => x.model === "m-extreme");
    assert(row, "应有 m-extreme 的模型冷却记录");
    const left = row.until - Date.now();
    assert(left > 9 * 60000 && left < 11 * 60000, "10 天异常值应退回 ~10min: " + Math.round(left / 60000) + "min");
  });
  await T("无重置时间的 6004 仍缺省 10min", () => {
    server.applyCool(accId, "m-plain", { kind: "model_rate", resetMs: 0 }, "code 6004");
    const row = pool.accountModelCool(accId).find((x) => x.model === "m-plain");
    assert(row, "应有 m-plain 的模型冷却记录");
    const left = row.until - Date.now();
    assert(left > 9 * 60000 && left < 11 * 60000, "缺省应 ~10min: " + Math.round(left / 60000) + "min");
  });

  console.log("B. fetchModels 的 12153 sessionDead 信号");
  let mode = "12153";
  const fake = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (mode === "12153") { res.writeHead(401, { "content-type": "application/json" }); res.end('{"code":12153,"msg":"Offline user session not found"}'); return; }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: { models: [{ id: "glm-5.3", name: "GLM-5.3", credits: "1", maxInputTokens: 128000, maxOutputTokens: 8192 }] } }));
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${fake.address().port}`;
  const headersPath = path.join(rules.rulesDir(), "headers.json");
  const cfg = JSON.parse(fs.readFileSync(headersPath, "utf8"));
  const oldModelsUrl = cfg.workbuddy_ai.modelsUrl;
  const oldV3 = cfg.workbuddy_ai.modelsV3Url;
  cfg.workbuddy_ai.modelsUrl = base + "/models";
  cfg.workbuddy_ai.modelsV3Url = base + "/v3";
  fs.writeFileSync(headersPath, JSON.stringify(cfg, null, 2));
  rules.reload("headers.json");

  const ad = adapters.get("workbuddy_ai");
  try {
    await T("两路目录接口都 401+12153 → fetchModels 返回 ok:false 且 sessionDead:true", async () => {
      mode = "12153";
      const r = await ad.fetchModels({ id: "cat1", uid: "u-cat-1", channel: "workbuddy_ai" }, { token: "tk" });
      assert(r && r.ok === false, "应失败: " + JSON.stringify(r));
      assert(r.sessionDead === true, "应透出 sessionDead: " + JSON.stringify(r));
    });
    await T("目录正常返回 → ok:true（不误判 sessionDead）", async () => {
      mode = "ok";
      const r = await ad.fetchModels({ id: "cat1", uid: "u-cat-1", channel: "workbuddy_ai" }, { token: "tk" });
      assert(r && r.ok === true && Array.isArray(r.models) && r.models.length > 0, "应成功: " + JSON.stringify(r).slice(0, 120));
      assert(!r.sessionDead, "正常时不应带 sessionDead");
    });
  } finally {
    cfg.workbuddy_ai.modelsUrl = oldModelsUrl;
    cfg.workbuddy_ai.modelsV3Url = oldV3;
    fs.writeFileSync(headersPath, JSON.stringify(cfg, null, 2));
    rules.reload("headers.json");
    fake.closeAllConnections && fake.closeAllConnections();
    await new Promise((r) => { fake.close(r); setTimeout(r, 100); });
  }

  console.log("C. 目录同步接线（index.cjs）");
  await T("proxy_models_sync：遇到 sessionDead → coolAccount relogin + 轮换下一个账号（最多 5 个）", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "proxy", "index.cjs"), "utf8");
    assert(/cands\.slice\(0, 5\)/.test(src), "应限制最多轮换 5 个账号");
    assert(/r\.sessionDead/.test(src), "应检查 sessionDead");
    assert(/pool\.coolAccount\(cand\.id, "relogin"/.test(src), "应把该账号置 relogin");
    assert(/adapter\.fetchModels\(cand, secrets\)/.test(src), "应按候选账号轮换调用 fetchModels");
  });

  console.log("");
  console.log(fail ? `RESULT: ${fail} failed` : "模型限流重置时间与目录 12153 隔离自测全过");
  if (fail) console.log(failures.join("\n"));
  setTimeout(() => process.exit(fail ? 1 : 0), 150);
}

main().catch((e) => {
  console.error("自测异常：", (e && e.stack) || e);
  process.exit(1);
});
