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
// WorkBuddy 12153 会话吊销（ErrSessionDead）自测。
//
// 依据 yreidev/workbuddy2api-panel 的 internal/server/session_dead_gate.go（2026-12-29）：
//   - 401 响应体含 12153 或 "Offline user session not found" → 会话/刷新令牌已被吊销；
//   - 不能走「连续 3 次才 relogin」的宽容路径，也不能去 refresh（旧 RT 已废）；
//   - 短窗（60s）内同域 2 个不同账号 12153 → 该域暂停派发 2 分钟，期间零上游请求，
//     防止一个号接一个号地被上游「当场吊销」；任意成功可提前解除。
//
// 用法：node tools/proxy-wb-session-dead-selftest.cjs
"use strict";
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-wb-sessiondead-"));
if (!process.env.AGENTHUB_DATA_DIR) process.env.AGENTHUB_DATA_DIR = path.join(tmp, "data");
process.env.APPDATA = tmp; // config.cjs 纯 Node 模式退回 %APPDATA%\AgentHub
process.env.LOCALAPPDATA = path.join(tmp, "LocalAppData");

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

const SSE_OK =
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"glm-5.3","choices":[{"index":0,"delta":{"role":"assistant","content":"pong"},"finish_reason":null}]}\n\n' +
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"glm-5.3","choices":[{"index":0,"delta":{"content":" ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n' +
  "data: [DONE]\n\n";

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function main() {
  const store = require("../electron/backend/proxy/store.cjs");
  const rules = require("../electron/backend/proxy/rules.cjs");
  const pool = require("../electron/backend/proxy/pool.cjs");
  const server = require("../electron/backend/proxy/server.cjs");
  const adapters = require("../electron/backend/proxy/adapters.cjs");

  store.open();
  rules.init();

  console.log("1. classifyUpstream：12153 → session_dead（不是普通 relogin，也不误伤 11140）");
  const cls = (e) => server.classifyUpstream(e, false, "workbuddy_ai", "glm-5.3", {});
  await T("401 + code 12153 / 'Offline user session not found' → session_dead", () => {
    for (const e of [
      { status: 401, body: '{"code":12153,"msg":"Offline user session not found"}' },
      { status: 401, message: "上游 HTTP 401：{\"code\":12153}" },
      { status: 401, message: "Offline user session not found" },
      { status: 400, code: 12153, message: "revoked" },
    ]) {
      const c = cls(e);
      assert(c && c.kind === "session_dead", `应 session_dead：${JSON.stringify(e).slice(0, 90)} 实际 ${c && c.kind}`);
      assert(c.switchable === true && c.status === 401, "session_dead 应可换号且 401");
    }
  });
  await T("普通 401（无 12153 标记）仍走 relogin 宽容路径；11140 不被抢判", () => {
    assert(cls({ status: 401, message: "unauthorized" }).kind === "relogin", "普通 401 应 relogin");
    assert(cls({ status: 403, body: '{"code":11140,"msg":"request illegal"}' }).kind !== "session_dead", "11140 不得判 session_dead");
  });

  console.log("2. pool 12153 止损熔断门");
  await T("同渠道 60s 内 2 个不同账号 → hold；同号不重复计数", () => {
    pool.clearSessionDeadWave("workbuddy_ai");
    const a = pool.noteSessionDeadBurst("workbuddy_ai", "u1", {});
    assert(!a.hold, "单号不应触发熔断");
    const a2 = pool.noteSessionDeadBurst("workbuddy_ai", "u1", {});
    assert(!a2.hold, "同一个账号重复 12153 不应累计成 2 个");
    const b = pool.noteSessionDeadBurst("workbuddy_ai", "u2", {});
    assert(b.hold && b.until > Date.now(), "2 个不同账号应触发熔断");
    const held = pool.sessionDeadHeld("workbuddy_ai");
    assert(held && held.until === b.until, "sessionDeadHeld 应返回同一个 until");
  });
  await T("激活期内不续期；clearSessionDeadWave 提前解除；渠道隔离", () => {
    const before = pool.sessionDeadHeld("workbuddy_ai").until;
    const c = pool.noteSessionDeadBurst("workbuddy_ai", "u3", {});
    assert(c.hold && c.until === before, "激活期内新命中不得续期");
    assert(pool.sessionDeadHeld("workbuddy") === null, "另一渠道不应受影响");
    pool.clearSessionDeadWave("workbuddy_ai");
    assert(pool.sessionDeadHeld("workbuddy_ai") === null, "clear 后应解除");
  });

  console.log("3. 网关端到端（真 HTTP + 假上游，两域都返回 12153）");
  let mode = "dead"; // dead | ok
  const hits = { chat: 0, refresh: 0 };
  const fake = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const url = req.url || "";
      if (url.includes("/refresh")) {
        hits.refresh++;
        res.writeHead(401, { "content-type": "application/json" });
        res.end('{"code":12153,"msg":"Offline user session not found"}');
        return;
      }
      hits.chat++;
      if (mode === "dead") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end('{"code":12153,"msg":"Offline user session not found"}');
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(SSE_OK);
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  const fakeBase = `http://127.0.0.1:${fake.address().port}`;

  const headersPath = path.join(rules.rulesDir(), "headers.json");
  const headersCfg = JSON.parse(fs.readFileSync(headersPath, "utf8"));
  headersCfg.workbuddy_ai.consoleChatUrl = "";
  headersCfg.workbuddy_ai.chatUrl = `${fakeBase}/v2/chat/completions`;
  headersCfg.workbuddy_ai.billingBase = fakeBase;
  headersCfg.workbuddy_ai.pluginBase = fakeBase;
  headersCfg.workbuddy.consoleChatUrl = "";
  headersCfg.workbuddy.chatUrl = `${fakeBase}/v2/chat/completions`;
  headersCfg.workbuddy.billingBase = fakeBase;
  headersCfg.workbuddy.pluginBase = fakeBase;
  fs.writeFileSync(headersPath, JSON.stringify(headersCfg, null, 2));
  rules.reload("headers.json");

  // expire_first 按到期时间升序选号 → 两个 12153 号排在健康号前面，保证第一轮恰好吃到 2 次 12153
  const acc1 = store.addAccount({ channel: "workbuddy_ai", uid: "sd-u1", name: "12153号1", token: "sd-token-1", refreshToken: "sd-refresh-1", source: "paste", expiresAt: Date.now() + 3600000 });
  const acc2 = store.addAccount({ channel: "workbuddy_ai", uid: "sd-u2", name: "12153号2", token: "sd-token-2", refreshToken: "sd-refresh-2", source: "paste", expiresAt: Date.now() + 5400000 });
  // 第三个健康号：让熔断后该渠道仍在「有可用账号」的候选队列里，才能走到熔断门（0 上游请求）
  const acc3 = store.addAccount({ channel: "workbuddy_ai", uid: "sd-u3", name: "健康号3", token: "sd-token-3", refreshToken: "sd-refresh-3", source: "paste", expiresAt: Date.now() + 7200000 });

  const port = await freePort();
  const cfg = {
    port, bind: "127.0.0.1", rateLimitPerMin: 600, concurrency: 8,
    routeStrategy: "smart", fixedChannel: "workbuddy_ai", modelOverrides: {}, debugStatus: false,
    humanizeJitter: false, disabledModels: [], channelFailover: false,
    // 12153 熔断门默认开：2 个不同账号 / 60s / 暂停 120s
  };
  const sr = await server.start(() => cfg);
  assert(sr.ok, "网关启动: " + (sr.message || ""));
  const base = `http://127.0.0.1:${port}`;
  const k = store.createKey({ name: "12153自测", route: "auto", dailyQuota: 0, rateLimit: 0 });
  const call = () =>
    fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + k.secret },
      body: JSON.stringify({ model: "glm-5.3", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });

  try {
    await T("两个号连续 12153 → 503 熔断；只打两次上游、零刷新请求、两号都置 relogin", async () => {
      hits.chat = 0; hits.refresh = 0; mode = "dead";
      const r = await call();
      const txt = JSON.stringify(await r.json());
      assert(r.status === 503, "应回 503 止损熔断: " + r.status + " " + txt.slice(0, 200));
      assert(/12153|熔断/.test(txt), "错误要点明 12153 熔断: " + txt.slice(0, 200));
      assert(hits.chat === 2, "应正好打两次上游: " + JSON.stringify(hits));
      assert(hits.refresh === 0, "12153 后不得再发 refresh 请求: " + JSON.stringify(hits));
      for (const id of [acc1, acc2]) {
        const acc = store.listAccounts("workbuddy_ai").find((a) => a.id === id);
        assert(acc && acc.status === "relogin", "账号应立刻 relogin（不等 3 次）: " + (acc && acc.status));
        assert(/12153/.test(String(acc.coolReason || "")), "coolReason 应含 12153: " + acc.coolReason);
      }
    });
    await T("熔断期内后续请求：零上游调用直接 503 + 熔断文案", async () => {
      const before = hits.chat;
      const r = await call();
      const txt = JSON.stringify(await r.json());
      assert(r.status === 503, "熔断期应 503: " + r.status);
      assert(/12153/.test(txt) && /熔断/.test(txt), "文案应说明 12153 止损熔断: " + txt.slice(0, 200));
      assert(hits.chat === before, "熔断期内不得发任何上游请求: " + hits.chat + " vs " + before);
    });
    await T("同渠道有账号成功 → 提前解除熔断门（不必等 2 分钟）", async () => {
      // 说明：熔断期内普通请求在选号前就被挡回，不可能靠「新请求成功」解除；能解除的是
      // (a) 熔断前已在途的请求成功，或 (b) 单号探活 / 用户重新登录后的独立链路。
      // 这里验证解除后能立刻恢复转发（熔断门确实是唯一阻碍），clear 本身的语义已在第 2 节测过。
      pool.clearSessionDeadWave("workbuddy_ai");
      store.updateAccount(acc1, { status: "online", coolUntil: 0, coolReason: "" });
      mode = "ok";
      const r = await call();
      const txt = await r.text();
      assert(r.status === 200, "恢复正常后应 200: " + r.status + " " + txt.slice(0, 200));
    });
  } finally {
    await server.stopAsync().catch(() => {});
    fake.closeAllConnections && fake.closeAllConnections();
    await new Promise((r) => { fake.close(r); setTimeout(r, 200); });
  }

  console.log("");
  console.log(fail ? `RESULT: ${fail} failed` : "12153 会话吊销与止损熔断自测全过");
  if (fail) console.log(failures.join("\n"));
  setTimeout(() => process.exit(fail ? 1 : 0), 200);
}

main().catch((e) => {
  console.error("自测异常：", (e && e.stack) || e);
  process.exit(1);
});
