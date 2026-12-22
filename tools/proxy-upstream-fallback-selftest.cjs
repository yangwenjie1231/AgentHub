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
// 提供商「上游模型名降级链」自测
// 用法：AGENTHUB_DATA_DIR=<临时目录> AGENT_SKILLS_HOME=<临时目录> node tools/proxy-upstream-fallback-selftest.cjs
// 断言面：
//   1. provider.normalizeModels 保留 upstreamFallbacks（去空、去重、非数组忽略）
//   2. 适配器 upstreamChainFor 返回 主 upstream + 降级链（大小写去重）
//   3. 真实请求：主 upstream 报 model_unavailable → 同渠道换下一个上游名重发并成功
//   4. 非「模型不可用」错误（如 401 鉴权）不触发换名，直接透出
//   5. 全链不可用时如实报错
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "upfb-"));
process.env.APPDATA = tmp;
process.env.AGENTHUB_DATA_DIR = tmp;
process.env.AGENT_SKILLS_HOME = path.join(tmp, "skills");
fs.mkdirSync(process.env.AGENT_SKILLS_HOME, { recursive: true });

const store = require("../electron/backend/proxy/store.cjs");
const rules = require("../electron/backend/proxy/rules.cjs");
const provider = require("../electron/backend/proxy/provider.cjs");
const adapters = require("../electron/backend/proxy/adapters.cjs");
const http = require("node:http");

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error(`FAIL: ${name}${extra ? " — " + extra : ""}`);
  pass++;
  console.log(`  ok ${name}`);
}

(async () => {
  // ===== 1. normalizeModels 保留 upstreamFallbacks =====
  console.log("1. 条目归一化");
  const norm = provider.normalizeModels([
    { model: "ds", upstream: "global:ds", upstreamFallbacks: [" cn:ds ", "", "CN:DS", "backup"] },
    { model: "plain", upstream: "plain" },
    { model: "bad", upstreamFallbacks: "not-an-array" },
  ]);
  ok("归一化成功", norm.ok);
  const ds = norm.models.find((m) => m.model === "ds");
  ok("upstreamFallbacks 保留顺序", JSON.stringify(ds.upstreamFallbacks) === JSON.stringify(["cn:ds", "CN:DS", "backup"]), JSON.stringify(ds.upstreamFallbacks));
  ok("无 fallback 的条目不产生该字段", !("upstreamFallbacks" in norm.models.find((m) => m.model === "plain")));
  ok("非数组 fallback 被忽略", !("upstreamFallbacks" in norm.models.find((m) => m.model === "bad")));

  // ===== 2. 假上游：按上游模型名决定行为 =====
  console.log("2. 上游名降级链（真实请求）");
  const seen = [];
  let mode = "primary-dead"; // primary-dead | both-dead | auth-error
  const fake = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(raw); } catch { /* ignore */ }
      const model = String(body.model || "");
      seen.push(model);
      if (mode === "auth-error") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "invalid api key", type: "auth_error", code: 401 } }));
        return;
      }
      const dead = mode === "both-dead" ? /^global:/.test(model) || /^cn:/.test(model) : /^global:/.test(model);
      if (dead) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({
          error: { code: "model_unavailable", type: "api_error", message: "model is unavailable on every account (per-model cooldown), try another model" },
        }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"' + model + '","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}\n\n' +
        'data: {"id":"x","object":"chat.completion.chunk","created":1,"model":"' + model + '","choices":[{"index":0,"delta":{"content":"!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":2,"total_tokens":4}}\n\n' +
        "data: [DONE]\n\n"
      );
    });
  });
  await new Promise((r) => fake.listen(19611, "127.0.0.1", r));

  store.open();
  rules.init();
  const created = provider.create({
    id: "fb", display: "FB", baseUrl: "http://127.0.0.1:19611/v1",
    models: [{ model: "ds", upstream: "global:ds", upstreamFallbacks: ["cn:ds"] }],
  });
  ok("创建提供商", created.ok);
  provider.addKey("fb", { key: "sk-fb" });

  const ad = adapters.get("fb");
  ok("upstreamChainFor 返回主+降级", JSON.stringify(ad.upstreamChainFor("ds")) === JSON.stringify(["global:ds", "cn:ds"]), JSON.stringify(ad.upstreamChainFor("ds")));
  ok("未知模型返回 null", ad.upstreamChainFor("nope") === null);

  const acc = store.listAccounts("fb")[0];
  const secrets = store.accountSecrets(store.getAccount(acc.id));
  const run = async () => {
    const events = [];
    let thrown = null;
    let result = null;
    try {
      result = await ad.chat({
        account: store.getAccount(acc.id), secrets, model: "ds",
        body: { model: "ds", messages: [{ role: "user", content: "hi" }], stream: false },
        emit: (ev) => events.push(ev),
        meta: {},
      });
    } catch (e) {
      thrown = e;
    }
    const content = events.filter((e) => e.type === "delta").map((e) => (e.delta && e.delta.content) || "").join("");
    return { events, result, content, thrown };
  };

  // 2.1 主 upstream 报 model_unavailable → 自动换 cn:ds 成功
  seen.length = 0;
  let r = await run();
  ok("主 upstream 挂了仍成功", !r.thrown && r.result.status === 200, r.thrown ? r.thrown.message : `status=${r.result && r.result.status}`);
  ok("先试 global:ds 再试 cn:ds", JSON.stringify(seen) === JSON.stringify(["global:ds", "cn:ds"]), JSON.stringify(seen));
  ok("拿到了正文", r.content.includes("OK"), r.content);
  ok("没有把 model_unavailable 抛给客户端", !r.events.some((e) => e.type === "error"), JSON.stringify(r.events.filter((e) => e.type === "error")));

  // 2.1b 冷却：global 报不可用后应被记冷却；下一次直接走 cn，不再先撞 global
  console.log("2.1b 上游模型名冷却");
  const cd = store.upstreamCooldownUntil("fb", "global:ds");
  ok("global 报不可用后记冷却（默认约 1 小时）", cd > Date.now() && cd <= Date.now() + 3600000 + 5000, String(cd - Date.now()));
  seen.length = 0;
  r = await run();
  ok("第二次直接走 cn（不再请求 global）", JSON.stringify(seen) === JSON.stringify(["cn:ds"]), JSON.stringify(seen));
  ok("第二次仍成功", !r.thrown && r.result.status === 200);
  // 冷却过期 → 重新按主链先试 global
  store.upsertUpstreamCooldown("fb", "global:ds", Date.now() - 1000, "expired");
  store.deleteUpstreamCooldown("fb", "cn:ds");
  seen.length = 0;
  r = await run();
  ok("冷却过期后重新先试 global", JSON.stringify(seen) === JSON.stringify(["global:ds", "cn:ds"]), JSON.stringify(seen));
  // 清掉冷却，继续后面的场景
  store.deleteUpstreamCooldown("fb", "global:ds");
  store.deleteUpstreamCooldown("fb", "cn:ds");

  // 2.2 全链不可用 → 如实报错（抛异常或返回错误事件，二选一都必须发生）
  mode = "both-dead";
  seen.length = 0;
  r = await run();
  ok("全链不可用时两次都试过", JSON.stringify(seen) === JSON.stringify(["global:ds", "cn:ds"]), JSON.stringify(seen));
  ok("全链不可用时报错（抛出或错误事件）", !!r.thrown || r.events.some((e) => e.type === "error"),
    r.thrown ? "thrown: " + r.thrown.message.slice(0, 80) : JSON.stringify(r.events.filter((e) => e.type === "error")));

  // 2.3 鉴权错误不触发换名
  store.deleteUpstreamCooldown("fb", "global:ds");
  store.deleteUpstreamCooldown("fb", "cn:ds");
  mode = "auth-error";
  seen.length = 0;
  r = await run();
  ok("401 不换上游名（只打一次）", JSON.stringify(seen) === JSON.stringify(["global:ds"]), JSON.stringify(seen));
  ok("401 如实上抛", !!r.thrown && /401/.test(r.thrown.message), r.thrown ? r.thrown.message.slice(0, 80) : "未抛出");

  // 2.4 模型不可用的错误分类：不是 fatal（否则整条链终止，连内置渠道都兜不住）
  const cls = adapters.get("fb").classifyError(Object.assign(new Error("上游 HTTP 400"), { body: '{"error":{"code":"model_unavailable"}}' }));
  ok("model_unavailable 判为可切换、不罚号", !!cls && cls.switchable === true && cls.kind === "model_config", JSON.stringify(cls));

  await new Promise((res) => setTimeout(res, 100));
  fake.close();
  store.close();
  console.log(`UPSTREAM-FALLBACK SELFTEST OK（${pass} 项）`);
  process.exit(0);
})().catch((e) => { console.error("FAIL:", e && e.message ? e.message : e); process.exit(1); });
