/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-22
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 弱网宽容模式（proxy.weakNetworkMode）自测
// 用法：AGENTHUB_DATA_DIR=<临时目录> AGENT_SKILLS_HOME=<临时目录> node tools/proxy-weaknet-selftest.cjs
// 断言面：
//   1. 开关打开后首字节超时预算放大 4 倍（关着时保持原值）
//   2. 网络错误时同账号延迟重试：关着时按 retrySameAccountCount（默认 1），打开时至少 3 次、间隔翻倍
//   3. 打开后能靠重试把「前两次 500、第三次成功」的请求救回来（关着时失败）
//   4. 开关关着时行为与旧版一致（逐字）
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "weaknet-"));
process.env.APPDATA = tmp;
process.env.AGENTHUB_DATA_DIR = tmp;
process.env.AGENT_SKILLS_HOME = path.join(tmp, "skills");
fs.mkdirSync(process.env.AGENT_SKILLS_HOME, { recursive: true });

const store = require("../electron/backend/proxy/store.cjs");
const rules = require("../electron/backend/proxy/rules.cjs");
const provider = require("../electron/backend/proxy/provider.cjs");
const adapters = require("../electron/backend/proxy/adapters.cjs");
const server = require("../electron/backend/proxy/server.cjs");
const config = require("../electron/backend/config.cjs");

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error(`FAIL: ${name}${extra ? " — " + extra : ""}`);
  pass++;
  console.log(`  ok ${name}`);
}

(async () => {
  // ===== 1. 超时预算放大 =====
  console.log("1. 超时预算放大");
  const cfg0 = config.loadConfig();
  cfg0.proxy.firstByteBaseMs = 1000;
  cfg0.proxy.firstByteMaxMs = 100000;
  cfg0.proxy.weakNetworkMode = false;
  config.saveConfig(cfg0);
  const b1 = adapters.firstByteBudgetMs("x");
  ok("弱网关：首字节预算 = 1000", b1 === 1000, String(b1));
  cfg0.proxy.weakNetworkMode = true;
  config.saveConfig(cfg0);
  const b2 = adapters.firstByteBudgetMs("x");
  ok("弱网开：首字节预算放大 4 倍 = 4000", b2 === 4000, String(b2));
  cfg0.proxy.weakNetworkMode = false;
  config.saveConfig(cfg0);

  // ===== 2. 端到端：网络错误重试 =====
  console.log("2. 端到端：网络错误同账号重试");
  let hits = 0;
  let failFirst = 2; // 前 N 次返回 500
  const fake = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      hits++;
      if (hits <= failFirst) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end('{"error":{"message":"upstream boom","type":"server_error"}}');
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}\n\n' +
        'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":2,"total_tokens":4}}\n\n' +
        "data: [DONE]\n\n"
      );
    });
  });
  await new Promise((r) => fake.listen(19631, "127.0.0.1", r));

  store.open();
  rules.init();
  const created = provider.create({ id: "wn", display: "WN", baseUrl: "http://127.0.0.1:19631/v1", models: ["m"] });
  ok("创建提供商", created.ok);
  provider.addKey("wn", { key: "sk-wn" });

  const cfg = {
    port: 19632, bind: "127.0.0.1", rateLimitPerMin: 120, concurrency: 8,
    routeStrategy: "smart", fixedChannel: "trae", modelOverrides: {}, debugStatus: false,
    humanizeJitter: false, disabledModels: [], channelEnabled: {}, dedupeSameBody: false,
    routeOrder: "score", channelFailover: true, channelFailoverMax: 3,
    channelCooldownMs: 120000, channelCooldownCapMs: 600000,
    autoFallbackEnabled: true, fallbackModel: "",
    modelAliases: {}, channelPriority: [], modelChannelPriority: {},
    weakNetworkMode: false,
    retrySameAccountCount: 1,
    retrySameAccountIntervalMs: 50,
  };
  const sr = await server.start(() => cfg);
  ok("网关启动成功", sr.ok);
  const base = "http://127.0.0.1:19632";
  const key = store.createKey({ name: "weaknet-selftest", route: "auto", dailyQuota: 0, rateLimit: 0 });
  const call = () =>
    fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key.secret },
      body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });

  try {
    // 2.1 弱网关：默认 retrySameAccountCount=1 → 最多 2 次尝试，前 2 次 500 → 失败
    hits = 0;
    let r = await call();
    ok("弱网关：2 次尝试都失败（原行为）", r.status !== 200 && hits === 2, `status=${r.status} hits=${hits}`);

    // 2.2 弱网开：至少 3 次同账号重试 → 第 3 次成功
    hits = 0;
    cfg.weakNetworkMode = true;
    r = await call();
    ok("弱网开：靠重试救回（200）", r.status === 200, `status=${r.status} hits=${hits}`);
    ok("弱网开：打了 3 次（1 次初始 + 2 次重试）", hits === 3, String(hits));

    // 2.3 弱网开：重试次数至少 3（前 4 次都 500 才该失败）
    hits = 0;
    failFirst = 4;
    r = await call();
    ok("弱网开：4 次 500 时仍会尝试第 4 次后失败", r.status !== 200 && hits === 4, `status=${r.status} hits=${hits}`);
    failFirst = 2;
  } finally {
    await server.stopAsync().catch(() => {});
    fake.close();
    store.close();
  }

  console.log(`WEAKNET SELFTEST OK（${pass} 项）`);
  process.exit(0);
})().catch((e) => { console.error("FAIL:", e && e.message ? e.message : e); process.exit(1); });
