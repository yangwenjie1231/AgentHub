/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-31
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// WorkBuddy 会话生命期自测（5.13.2+ 官方 SessionPresenceService / DeviceSyncService）。
//
// 依据 yreidev/workbuddy2api-panel internal/upstream/session_presence.go（2026-12-27）：
//   POST /v2/plugin/auth/sessions/report    — 登录后上报（空体 + device-report 四头）
//   POST /v2/plugin/auth/sessions/heartbeat — 周期心跳（不带四头），读 next_heartbeat_seconds 夹 [10,3600]
//   GET  /v2/plugin/auth/sessions/status    — 只读吊销状态（reason === "session_revoked" …）
//
// 用法：node tools/proxy-wb-session-presence-selftest.cjs
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-wb-presence-"));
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
  const adapters = require("../electron/backend/proxy/adapters.cjs");
  store.open();
  rules.init();

  let mode = "ok";
  const seen = [];
  const fake = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ url: req.url, method: req.method, headers: { ...req.headers }, body });
      if (req.url.includes("/sessions/report")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"code":0,"data":{}}');
        return;
      }
      if (req.url.includes("/sessions/heartbeat")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { next_heartbeat_seconds: mode === "short" ? 5 : mode === "long" ? 99999 : mode === "mid" ? 900 : 0 } }));
        return;
      }
      if (req.url.includes("/sessions/status")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(mode === "revoked"
          ? { code: 0, data: { revoked: true, reason: "session_revoked", title: "会话已失效", content: "请重新登录", revokedAt: "2026-12-30T00:00:00Z" } }
          : { code: 0, data: { revoked: false, status: "active" } }));
        return;
      }
      res.writeHead(404); res.end("{}");
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${fake.address().port}`;

  const headersPath = path.join(rules.rulesDir(), "headers.json");
  const cfg = JSON.parse(fs.readFileSync(headersPath, "utf8"));
  cfg.workbuddy_ai.pluginBase = base;
  cfg.workbuddy_ai.billingBase = base;
  fs.writeFileSync(headersPath, JSON.stringify(cfg, null, 2));
  rules.reload("headers.json");

  const ad = adapters.get("workbuddy_ai");
  const account = { id: "p1", uid: "u-presence-1", channel: "workbuddy_ai", domain: "" };
  const secrets = { token: "tk-presence" };

  console.log("1. sessions/report（登录后上报）");
  await T("POST /v2/plugin/auth/sessions/report，带 device-report 四头 + 鉴权 + X-Client-*", async () => {
    seen.length = 0;
    const r = await ad.reportSession(account, secrets);
    assert(r && r.ok === true, "reportSession 应成功: " + JSON.stringify(r));
    const req = seen.find((x) => x.url.endsWith("/v2/plugin/auth/sessions/report"));
    assert(req && req.method === "POST", "应 POST sessions/report");
    const h = req.headers;
    assert(h["x-device-id"] && h["x-channel-device-id"] === h["x-device-id"], "应带同值 X-Device-Id / X-Channel-Device-Id");
    assert(!!h["x-device-name"] && decodeURIComponent(h["x-device-name"]).length > 0, "应带 X-Device-Name: " + h["x-device-name"]);
    assert(!/%[^0-9A-F]/i.test(h["x-device-name"]), "X-Device-Name 应 URL 编码: " + h["x-device-name"]);
    assert(h["x-client-platform-version"] && h["x-client-platform-version"].includes("/"), "应带 X-Client-Platform-Version: " + h["x-client-platform-version"]);
    assert(String(h.authorization || "").startsWith("Bearer tk-presence"), "应有 Bearer 鉴权");
    assert(h["x-client-version"] && h["x-client-product"] === "workbuddy-ai", "应带 X-Client-* 身份头");
    assert(h["x-domain"] === "www.workbuddy.ai", "国际版 X-Domain 应为 www.workbuddy.ai");
    assert(req.body === "", "应为空体（不发送 body）");
  });

  console.log("2. sessions/heartbeat（周期心跳）");
  await T("POST /sessions/heartbeat，不带 device-report 四头", async () => {
    seen.length = 0; mode = "mid";
    const r = await ad.heartbeatSession(account, secrets);
    assert(r.ok === true && r.intervalSeconds === 900, "心跳应解析 next_heartbeat_seconds: " + JSON.stringify(r));
    const req = seen.find((x) => x.url.endsWith("/v2/plugin/auth/sessions/heartbeat"));
    assert(req && req.method === "POST", "应 POST sessions/heartbeat");
    for (const k of ["x-device-id", "x-channel-device-id", "x-device-name", "x-client-platform-version"]) {
      assert(!(k in req.headers), "心跳不得带 " + k);
    }
  });
  await T("next_heartbeat_seconds 夹到 [10,3600]；缺失时为 0（由调用方用默认 1800）", async () => {
    mode = "short";
    const a = await ad.heartbeatSession(account, secrets);
    assert(a.nextSeconds === 5 && a.intervalSeconds === 10, "5 应夹到 10: " + JSON.stringify(a));
    mode = "long";
    const b = await ad.heartbeatSession(account, secrets);
    assert(b.nextSeconds === 99999 && b.intervalSeconds === 3600, "99999 应夹到 3600: " + JSON.stringify(b));
    mode = "none";
    const c = await ad.heartbeatSession(account, secrets);
    assert(c.ok === true && c.nextSeconds === 0 && c.intervalSeconds === 0, "缺失应 0: " + JSON.stringify(c));
  });

  console.log("3. sessions/status（只读吊销探测，不刷新令牌）");
  await T("GET /sessions/status，不带 device-report 四头；revoked 解析出 reason/title/content", async () => {
    seen.length = 0; mode = "revoked";
    const r = await ad.checkSessionStatus(account, secrets);
    assert(r.ok === true && r.revoked === true, "应解析为 revoked: " + JSON.stringify(r));
    assert(r.reason === "session_revoked", "reason 应对: " + r.reason);
    assert(r.title === "会话已失效" && r.content === "请重新登录", "title/content 应对: " + JSON.stringify(r));
    const req = seen.find((x) => x.url.endsWith("/v2/plugin/auth/sessions/status"));
    assert(req && req.method === "GET", "应 GET sessions/status");
    for (const k of ["x-device-id", "x-channel-device-id", "x-device-name", "x-client-platform-version"]) {
      assert(!(k in req.headers), "status 不得带 " + k);
    }
  });
  await T("未吊销时 revoked=false", async () => {
    mode = "ok";
    const r = await ad.checkSessionStatus(account, secrets);
    assert(r.ok === true && r.revoked === false, "应为 not revoked: " + JSON.stringify(r));
  });

  console.log("4. 接线：登录成功后自动上报；心跳调度已挂到 boot/tick");
  await T("discovery.saveWorkBuddyAccount 两个返回点都调用 reportWorkBuddySession", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "proxy", "discovery.cjs"), "utf8");
    const calls = (src.match(/reportWorkBuddySession\(channel, /g) || []).length;
    assert(calls >= 2, "两个保存路径都应 report: " + calls);
  });
  await T("index.cjs 有会话心跳调度，且在 boot/stopTimers 挂接", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "proxy", "index.cjs"), "utf8");
    assert(/function sessionHeartbeatTick\(/.test(src) && /function startSessionHeartbeat\(/.test(src), "应有心跳调度函数");
    assert(/function stopSessionHeartbeat\(/.test(src), "应有停止函数");
    assert(/startSessionHeartbeat\(\);/.test(src), "boot 应启动心跳");
    assert(/stopSessionHeartbeat\(\);/.test(src), "stopTimers 应停心跳");
  });

  await new Promise((r) => { fake.closeAllConnections && fake.closeAllConnections(); fake.close(r); setTimeout(r, 200); });
  console.log("");
  console.log(fail ? `RESULT: ${fail} failed` : "会话生命期自测全过");
  if (fail) console.log(failures.join("\n"));
  setTimeout(() => process.exit(fail ? 1 : 0), 150);
}

main().catch((e) => {
  console.error("自测异常：", (e && e.stack) || e);
  process.exit(1);
});
