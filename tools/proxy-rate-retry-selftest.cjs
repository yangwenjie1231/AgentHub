/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-25
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 自建提供商限流自动重试（proxy.providerRateLimitRetryCount）自测
// 用法：AGENTHUB_DATA_DIR=<临时目录> AGENT_SKILLS_HOME=<临时目录> node tools/proxy-rate-retry-selftest.cjs
// 断言面：
//   1. 默认 0：6004 限流不重试，直接落账号×模型冷却（与旧行为一致）
//   2. 设为 3：6004 限流「初始 + 3 次重试」= 4 次上游请求后才放弃；中途成功即救回
//   3. 重试用尽仍限流 → 照旧落冷却
//   4. 设为 3 时普通 429（无 6004）也按 3 次重试；且旧的「无明示重置时间退 1 次」不重复叠出来
//   5. 只对自建提供商生效：内置渠道不享受（源码级断言 providerRateLimitRetryMax 判据）
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rate-retry-"));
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

// 复刻中转站（llroxy）原样透传的 WorkBuddy 6004：外层 rate_limit_exceeded，message 里是 JSON 字符串
const RATE_BODY = JSON.stringify({
  error: {
    code: "rate_limit_exceeded",
    gateway_hint: "usage limit of this model reached at upstream; switch model or retry after reset",
    message: JSON.stringify({
      code: 6004,
      msg: "您的使用量已超出频率限制，将在 2099-01-01 00:00:00 重置，或者您可以切换其它模型继续使用",
    }),
  },
});

(async () => {
  let hits = 0;
  let failFirst = 0;
  let bodyMode = "6004"; // 6004 | plain
  const fake = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      hits++;
      if (hits <= failFirst) {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(bodyMode === "6004" ? RATE_BODY : '{"error":{"code":"rate_limit_exceeded","message":"rate limit exceeded, please retry"}}');
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(SSE);
    });
  });
  await new Promise((r) => fake.listen(19641, "127.0.0.1", r));

  store.open();
  rules.init();
  const created = provider.create({ id: "rt", display: "RT", baseUrl: "http://127.0.0.1:19641/v1", models: ["m"] });
  ok("创建提供商", created.ok);
  provider.addKey("rt", { key: "sk-rt" });
  const accountId = store.accountRows("rt")[0].id;

  const cfg = {
    port: 19642, bind: "127.0.0.1", rateLimitPerMin: 120, concurrency: 8,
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
    providerRateLimitRetryCount: 0,
  };
  const sr = await server.start(() => cfg);
  ok("网关启动成功", sr.ok);
  const base = "http://127.0.0.1:19642";
  const key = store.createKey({ name: "rate-retry-selftest", route: "auto", dailyQuota: 0, rateLimit: 0 });
  const call = () =>
    fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key.secret },
      body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });
  // pool 还有内存负缓存 modelCool + 账号级冷却（cooling）——releaseCool 一把清（同号池页「解除冷却」）
  const clearCool = () => pool.releaseCool(accountId);
  const cooled = () => store.listModelCooldowns().some((r) => r.accId === accountId && r.model === "m");

  try {
    // ===== 1. 默认 0：不重试，直接落冷却 =====
    console.log("1. 默认 0（旧行为）");
    hits = 0; failFirst = 1; bodyMode = "6004"; clearCool();
    let r = await call();
    ok("默认 0：6004 只打 1 次上游就失败", r.status !== 200 && hits === 1, `status=${r.status} hits=${hits}`);
    ok("默认 0：照旧落账号×模型冷却", cooled());
    hits = 0;
    r = await call();
    ok("冷却中：不再打上游（命中 0）", hits === 0, `hits=${hits}`);
    clearCool(); hits = 0; failFirst = 0;
    r = await call();
    ok("复位：成功一次清掉渠道失败 streak", r.status === 200, `status=${r.status}`);

    // ===== 2. 设 3：初始 + 3 次重试 = 4 次，第 4 次成功救回 =====
    console.log("2. providerRateLimitRetryCount=3：限流自动重试");
    clearCool(); hits = 0; failFirst = 3; cfg.providerRateLimitRetryCount = 3;
    r = await call();
    ok("设 3：前 3 次 6004 后第 4 次成功（200）", r.status === 200, `status=${r.status} hits=${hits}`);
    ok("设 3：上游共被打 4 次（1 初始 + 3 重试）", hits === 4, `hits=${hits}`);

    // ===== 3. 设 3 但一直限流：4 次后放弃并落冷却 =====
    console.log("3. 设 3：重试用尽仍限流");
    clearCool(); hits = 0; failFirst = 99; cfg.providerRateLimitRetryCount = 3;
    r = await call();
    ok("设 3：一直 6004 时仍以 429 失败", r.status === 429, `status=${r.status}`);
    ok("设 3：恰好打 4 次（不多不少）", hits === 4, `hits=${hits}`);
    ok("设 3：用尽后照旧落冷却", cooled());
    clearCool(); hits = 0; failFirst = 0;
    r = await call();
    ok("复位：成功一次清掉渠道失败 streak", r.status === 200, `status=${r.status}`);

    // ===== 4. 普通 429（无 6004）也走 3 次重试，且不与旧「退 1 次」叠加 =====
    console.log("4. 普通 429 同样 3 次重试");
    clearCool(); hits = 0; failFirst = 99; bodyMode = "plain"; cfg.providerRateLimitRetryCount = 3;
    r = await call();
    ok("普通 429：设 3 时打 4 次（不是旧的 2 次）", hits === 4, `hits=${hits}`);
    clearCool(); hits = 0; failFirst = 0;
    r = await call();
    ok("复位：成功一次清掉渠道失败 streak", r.status === 200, `status=${r.status}`);

    clearCool(); hits = 0; failFirst = 2; bodyMode = "plain"; cfg.providerRateLimitRetryCount = 3;
    r = await call();
    ok("普通 429：第 3 次成功救回（200）", r.status === 200, `status=${r.status}`);
    ok("普通 429：hits=3", hits === 3, `hits=${hits}`);

    // ===== 5. 默认 0 时普通 429 的旧行为（无明示时间退 1 次）没变 =====
    console.log("5. 默认 0：普通 429 旧行为保持");
    clearCool(); hits = 0; failFirst = 99; bodyMode = "plain"; cfg.providerRateLimitRetryCount = 0;
    r = await call();
    ok("默认 0：普通 429 打 2 次（旧的一次退避重试）", hits === 2, `hits=${hits}`);

    // ===== 6. 只对自建提供商生效（源码断言） =====
    console.log("6. 作用域");
    const src = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "proxy", "server.cjs"), "utf8");
    ok("重试判据带 store.getProvider(chan)（内置渠道不生效）", /const providerInfo = store\.getProvider\(chan\);[\s\S]{0,120}providerRateLimitRetryMax/.test(src));
  } finally {
    await server.stopAsync().catch(() => {});
    fake.close();
    store.close();
  }

  console.log(`RATE-RETRY SELFTEST OK（${pass} 项）`);
  process.exit(0);
})().catch((e) => { console.error("FAIL:", e && e.message ? e.message : e); process.exit(1); });
