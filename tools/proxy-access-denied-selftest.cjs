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
// 上游 403 自动换号（access_denied）+ 手动解除冷却清熔断计数 自测
// 用法：AGENTHUB_DATA_DIR=<临时目录> AGENT_SKILLS_HOME=<临时目录> node tools/proxy-access-denied-selftest.cjs
// 断言面：
//   1. 上游 403 归 access_denied：可换号、状态码改 502（DSH 不会判成「API 密钥无效」）
//   2. 同渠道第一个号 403 → 自动换第二个号成功（200），不原地重试；403 的号进冷却
//   3. 全池 403 → 最终回 502（不是 403）；两个号都冷却；再请求不再打上游（没有号池可以用才报）
//   4. 手动解除冷却（releaseCool）把 serverFails / softStreaks 等熔断计数清零，不会再立刻按更高档再冷
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "access-denied-"));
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
  let hits = [];
  let mode = "one"; // one = 第 1 次上游请求 403、之后成功；all = 永远 403
  const fake = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      hits.push(String(req.headers.authorization || ""));
      if (mode === "all" || hits.length === 1) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(RATE_403);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(SSE);
    });
  });
  await new Promise((r) => fake.listen(19651, "127.0.0.1", r));

  store.open();
  rules.init();
  const created = provider.create({ id: "ad", display: "AD", baseUrl: "http://127.0.0.1:19651/v1", models: ["m"] });
  ok("创建提供商", created.ok);
  provider.addKey("ad", { key: "sk-ad-1" });
  provider.addKey("ad", { key: "sk-ad-2" });
  const ids = store.listAccounts("ad").map((a) => a.id);
  ok("两个号", ids.length === 2);

  const cfg = {
    port: 19652, bind: "127.0.0.1", rateLimitPerMin: 120, concurrency: 8,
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
  const base = "http://127.0.0.1:19652";
  const key = store.createKey({ name: "access-denied-selftest", route: "auto", dailyQuota: 0, rateLimit: 0 });
  const call = () =>
    fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key.secret },
      body: JSON.stringify({ model: "m", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });

  try {
    // ===== 1. 分类单元 =====
    console.log("1. 上游 403 分类");
    const e1 = Object.assign(new Error(`上游 HTTP 403：${RATE_403}`), { status: 403, body: RATE_403 });
    const cls1 = server.classifyUpstream(e1, false, "ad", "m", cfg);
    ok("403 → kind access_denied 且可换号", cls1.kind === "access_denied" && cls1.switchable === true, JSON.stringify(cls1));
    ok("403 标记 accessDenied、出口状态 502（不再被 DSH 判 AUTH）", e1.accessDenied === true && cls1.status === 502, JSON.stringify({ status: e1.status, accessDenied: e1.accessDenied }));

    // ===== 2. 端到端：第一个号 403 → 换号成功 =====
    console.log("2. 403 自动换号");
    hits = []; mode = "one";
    let r = await call();
    ok("403 后自动换号成功（200）", r.status === 200, `status=${r.status}`);
    ok("只打了 2 次上游（403 号 1 次 + 成功号 1 次，没有同号重试）", hits.length === 2, `hits=${hits.length}`);
    const accs = store.listAccounts("ad");
    ok("403 的号进冷却、成功号在线", accs.filter((a) => a.status === "cooling").length === 1, JSON.stringify(accs.map((a) => a.status)));

    // ===== 3. 全池 403 → 502 才报，再请求不再打上游 =====
    console.log("3. 全池 403 才报");
    for (const id of ids) pool.releaseCool(id);
    hits = []; mode = "all";
    r = await call();
    const bodyText = await r.text();
    ok("全池 403 时最终回 502（不是 403）", r.status === 502, `status=${r.status}`);
    ok("文案带渠道轨迹（不是「API 密钥无效」）", bodyText.includes("已尝试") && bodyText.includes("access_rejected"), bodyText.slice(0, 200));
    ok("两个号各试 1 次（不原地重试）", hits.length === 2, `hits=${hits.length}`);
    ok("两个号都进冷却", store.listAccounts("ad").filter((a) => a.status === "cooling").length === 2);
    ok("403 不算渠道故障（渠道不降级）", !server.channelHealthSnapshot()["ad"], JSON.stringify(server.channelHealthSnapshot()));
    hits = [];
    r = await call();
    ok("号池全冷却：不再打上游（503 无可用账号）", r.status !== 200 && hits.length === 0, `status=${r.status} hits=${hits.length}`);

    // ===== 4. 手动解除冷却清熔断计数 =====
    console.log("4. releaseCool 清熔断计数");
    const aid = ids[0];
    pool.releaseCool(aid);
    ok("noteServerError 第 1 次不熔断", pool.noteServerError(aid) === 0);
    ok("noteServerError 第 2 次不熔断", pool.noteServerError(aid) === 0);
    pool.releaseCool(aid); // 手动解除 → 计数清零
    ok("手动解除后再来 1 次不熔断（计数已清 0）", pool.noteServerError(aid) === 0);
    const b1 = pool.softBackoffMs(aid);
    pool.releaseCool(aid);
    const b2 = pool.softBackoffMs(aid);
    ok("softStreaks 也被清零（退避回到 60s 起点）", b1 === 60000 && b2 === 60000, `${b1}/${b2}`);
  } finally {
    await server.stopAsync().catch(() => {});
    fake.close();
    store.close();
  }

  console.log(`ACCESS-DENIED SELFTEST OK（${pass} 项）`);
  process.exit(0);
})().catch((e) => { console.error("FAIL:", e && e.message ? e.message : e); process.exit(1); });
