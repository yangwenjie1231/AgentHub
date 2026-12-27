/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-27
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 中转站模式（provider.relayMode）自测：上游自带大号池的中转站，403 先同号重试而不是立刻冷却本机 Key
// 用法：AGENTHUB_DATA_DIR=<临时目录> AGENT_SKILLS_HOME=<临时目录> node tools/proxy-relay-mode-selftest.cjs
// 断言面：
//   1. relayMode 字段能存能读（provider.create / update / store.getProvider 往返）
//   2. relayMode 开：上游 403 按 providerRateLimitRetryCount 同号重试 3 次 → 第 4 次成功（200）
//   3. relayMode 开 + 一直 403：4 次后 502 报错并落账号冷却
//   4. relayMode 关：同样的 403 直接 access_denied（1 次上游就换号/冷却，不重试）
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relay-mode-"));
process.env.APPDATA = tmp;
process.env.AGENTHUB_DATA_DIR = tmp;
process.env.AGENT_SKILLS_HOME = path.join(tmp, "skills");
fs.mkdirSync(process.env.AGENT_SKILLS_HOME, { recursive: true });

const store = require("../electron/backend/proxy/store.cjs");
const rules = require("../electron/backend/proxy/rules.cjs");
const provider = require("../electron/backend/proxy/provider.cjs");
const pool = require("../electron/backend/proxy/pool.cjs");
const server = require("../electron/backend/proxy/server.cjs");

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error(`FAIL: ${name}${extra ? " — " + extra : ""}`);
  pass++;
  console.log(`  ok ${name}`);
}

const SSE =
  'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}\n\n' +
  'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":2,"total_tokens":4}}\n\n' +
  "data: [DONE]\n\n";

const RATE_403 = '{"code":4011,"message":"access_rejected [U002]"}';

(async () => {
  let hits = 0;
  let failFirst = 0;
  const fake = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      hits++;
      if (hits <= failFirst) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(RATE_403);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(SSE);
    });
  });
  await new Promise((r) => fake.listen(19661, "127.0.0.1", r));

  store.open();
  rules.init();

  // ===== 1. relayMode 往返 =====
  console.log("1. relayMode 字段往返");
  const c1 = provider.create({ id: "rl", display: "RL", baseUrl: "http://127.0.0.1:19661/v1", models: ["m"], relayMode: true });
  ok("create 带 relayMode", c1.ok && c1.provider.relayMode === true, JSON.stringify(c1).slice(0, 200));
  ok("store.getProvider 读回 relayMode", store.getProvider("rl").relayMode === true);
  const upd = provider.update("rl", { ...store.getProvider("rl"), relayMode: false });
  ok("update 关 relayMode", upd.ok && upd.provider.relayMode === false);
  provider.update("rl", { ...store.getProvider("rl"), relayMode: true });
  ok("再开回来", store.getProvider("rl").relayMode === true);
  provider.addKey("rl", { key: "sk-rl-1" });
  const ids = store.listAccounts("rl").map((a) => a.id);
  ok("一个号", ids.length === 1);

  const cfg = {
    port: 19662, bind: "127.0.0.1", rateLimitPerMin: 120, concurrency: 8,
    routeStrategy: "smart", fixedChannel: "trae", modelOverrides: {}, debugStatus: false,
    humanizeJitter: false, disabledModels: [], channelEnabled: {}, dedupeSameBody: false,
    routeOrder: "score", channelFailover: true, channelFailoverMax: 3,
    channelCooldownMs: 120000, channelCooldownCapMs: 600000,
    autoFallbackEnabled: true, fallbackModel: "",
    modelAliases: {}, channelPriority: [], modelChannelPriority: {},
    weakNetworkMode: false,
    retrySameAccountCount: 1,
    retrySameAccountIntervalMs: 20,
    rateRetryDelayMs: 20,
    providerRateLimitRetryCount: 3,
  };
  const sr = await server.start(() => cfg);
  ok("网关启动成功", sr.ok);
  const base = "http://127.0.0.1:19662";
  const key = store.createKey({ name: "relay-mode-selftest", route: "auto", dailyQuota: 0, rateLimit: 0 });
  const call = () =>
    fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key.secret },
      body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });

  try {
    // ===== 2. relayMode 开：403 → 同号重试 3 次 → 第 4 次成功 =====
    console.log("2. relayMode 开：403 同号重试");
    hits = 0; failFirst = 3;
    let r = await call();
    ok("relayMode 开：403 重试后成功（200）", r.status === 200, `status=${r.status}`);
    ok("relayMode 开：上游共被打 4 次（1 初始 + 3 重试）", hits === 4, `hits=${hits}`);

    // ===== 3. relayMode 开 + 一直 403：4 次后 502 =====
    console.log("3. relayMode 开：重试用尽");
    pool.releaseCool(ids[0]);
    hits = 0; failFirst = 99;
    r = await call();
    ok("一直 403：最终 502（不是 403）", r.status === 502, `status=${r.status}`);
    ok("一直 403：恰好 4 次上游请求", hits === 4, `hits=${hits}`);
    ok("一直 403：用尽后落账号冷却", store.listAccounts("rl")[0].status === "cooling");

    // ===== 4. relayMode 关：403 直接 access_denied（不重试） =====
    console.log("4. relayMode 关：不重试");
    pool.releaseCool(ids[0]);
    provider.update("rl", { ...store.getProvider("rl"), relayMode: false });
    // 注意：relayMode 改的是 providers 视图（channelsMemo 缓存以 updated_at 为键，saveProvider 已 invalidate）
    hits = 0; failFirst = 99;
    r = await call();
    ok("relayMode 关：403 只打 1 次上游（直接冷却）", hits === 1, `hits=${hits}`);
    ok("relayMode 关：最终 502", r.status === 502, `status=${r.status}`);
  } finally {
    await server.stopAsync().catch(() => {});
    fake.close();
    store.close();
  }

  console.log(`RELAY-MODE SELFTEST OK（${pass} 项）`);
  process.exit(0);
})().catch((e) => { console.error("FAIL:", e && e.message ? e.message : e); process.exit(1); });
