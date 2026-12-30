/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-30
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 官方 5.13.x（2026-12-26 对照 / 12-30 实测）对齐自测。
//
// 依据 yreidev/workbuddy2api-panel 的最新 docs/official-client.md 与该仓库
// internal/upstream/headers.go、official_body.go（解包 5.13.2 / 5.13.4 逐函数比对）。
//
// 这一轮的新增（此前本地都没有）：
//   ① 两域对话头：X-Feature-Module: local-task、X-Auth-Method: bearer、X-Userinfo（base64 JSON）
//   ② 5.13.x 会话链路：X-Root-Request-ID = 轮次 id，8 段 W3C baggage（含 client_send_time）
//   ③ 请求体：harnessMetadata.contextWindowId（按账号+会话稳定派生的 UUIDv7）、
//      extra_vars.interactionType = "prompt"、非 user 末尾 initiator = "agent"、
//      reasoning_summary = "auto"（判定含 reasoningEffort / thinking.type=enabled）
//   ④ 对话请求体 gzip（无阈值），415 / 400+11101 回退明文重试一次
//   ⑤ 国际版 5.13.4：CLI 2.185.0、X-Agent-Core 两域都发、登录 auth/state 设备头两域都发
//
// 用法：node tools/proxy-official-align-1230-selftest.cjs
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const zlib = require("node:zlib");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-1230-"));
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

const ADAPTERS_SRC = path.join(__dirname, "..", "electron", "backend", "proxy", "adapters.cjs");
const RULES_SRC = path.join(__dirname, "..", "electron", "backend", "proxy", "rules.cjs");
const DISCOVERY_SRC = path.join(__dirname, "..", "electron", "backend", "proxy", "discovery.cjs");

async function main() {
  const rules = require("../electron/backend/proxy/rules.cjs");
  rules.init();
  const adapters = require("../electron/backend/proxy/adapters.cjs");
  const D = rules.DEFAULTS["headers.json"];

  console.log("1. 5.13.4 身份与两域统一（不写死具体版本，只校验自洽）");
  await T("两域 agentCore 都是 agent-cli（国际版 5.13.4 的 CLI 2.185.0 也发）", () => {
    assert(D.workbuddy.agentCore === "agent-cli" && D.workbuddy_ai.agentCore === "agent-cli",
      "两域 agentCore 应为 agent-cli");
  });
  await T("两域 featureModule 都是 local-task，且在 FORCE_IDENTITY_FIELDS 里", () => {
    assert(D.workbuddy.featureModule === "local-task" && D.workbuddy_ai.featureModule === "local-task",
      "两域 featureModule 应为 local-task");
    const src = fs.readFileSync(RULES_SRC, "utf8");
    const blk = src.slice(src.indexOf("FORCE_IDENTITY_FIELDS"), src.indexOf("];", src.indexOf("FORCE_IDENTITY_FIELDS")));
    assert(/featureModule/.test(blk), "FORCE_IDENTITY_FIELDS 应含 featureModule");
  });
  await T("国际版 UA 三段式含新桌面端版本与 CLI 版本（自洽）", () => {
    const c = D.workbuddy_ai;
    assert(c.userAgent === `WorkBuddy/${c.clientVersion} workbuddy-ai/${c.clientVersion} CLI/${c.cliVersion}`,
      "国际版 UA: " + c.userAgent);
    assert(c.catalogUA === c.userAgent, "catalogUA 应同源");
    assert(c.stainlessPackageVersion === "7.39.0", "SDK 仍 7.39.0");
  });

  console.log("2. 对话头：X-Feature-Module / X-Auth-Method / X-Userinfo（两域）");
  await T("两域对话头都带 x-feature-module: local-task", () => {
    for (const [ch, uid] of [["workbuddy", "u-cn-1"], ["workbuddy_ai", "u-ai-1"]]) {
      const h = adapters.get(ch).headers({ uid, channel: ch }, { token: "tk" });
      assert(h["x-feature-module"] === "local-task", `${ch} 缺 x-feature-module: ` + h["x-feature-module"]);
    }
  });
  await T("两域对话头都带 x-auth-method: bearer", () => {
    for (const [ch, uid] of [["workbuddy", "u-cn-1"], ["workbuddy_ai", "u-ai-1"]]) {
      const h = adapters.get(ch).headers({ uid, channel: ch }, { token: "tk" });
      assert(h["x-auth-method"] === "bearer", `${ch} 缺 x-auth-method: ` + h["x-auth-method"]);
    }
  });
  await T("x-userinfo = base64(JSON {uin, token_source:bearer})，个人号无 owner_uin", () => {
    const h = adapters.get("workbuddy_ai").headers({ uid: "u-ai-2", channel: "workbuddy_ai" }, { token: "tk" });
    assert(h["x-userinfo"], "应带 x-userinfo");
    const u = JSON.parse(Buffer.from(h["x-userinfo"], "base64").toString("utf8"));
    assert(u.uin === "u-ai-2", "uin 不对: " + u.uin);
    assert(u.token_source === "bearer", "token_source 不对: " + u.token_source);
    assert(!("owner_uin" in u), "个人号不应有 owner_uin");
  });
  await T("企业号 x-userinfo 带 owner_uin = enterpriseId", () => {
    const h = adapters.get("workbuddy").headers({ uid: "u-cn-ent", enterpriseId: "corp-9", channel: "workbuddy" }, { token: "tk" });
    const u = JSON.parse(Buffer.from(h["x-userinfo"], "base64").toString("utf8"));
    assert(u.owner_uin === "corp-9", "owner_uin 不对: " + u.owner_uin);
  });

  console.log("3. 请求体新字段");
  const acc = { uid: "u-ai-3", channel: "workbuddy_ai" };
  const msgsUser = [{ role: "system", content: "s" }, { role: "user", content: "hi" }];
  await T("harnessMetadata.contextWindowId 是 UUIDv7 形状且按账号+会话稳定", () => {
    const b1 = adapters.get("workbuddy_ai").rewriteBody("glm-5.3", { model: "glm-5.3", messages: msgsUser }, acc);
    const m1 = JSON.parse(b1.extra_vars.harnessMetadata);
    assert(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(m1.contextWindowId),
      "contextWindowId 应为 UUIDv7: " + m1.contextWindowId);
    const b2 = adapters.get("workbuddy_ai").rewriteBody("glm-5.3", { model: "glm-5.3", messages: msgsUser }, acc);
    const m2 = JSON.parse(b2.extra_vars.harnessMetadata);
    assert(m1.contextWindowId === m2.contextWindowId, "同账号同会话应稳定");
    const b3 = adapters.get("workbuddy_ai").rewriteBody("glm-5.3", { model: "glm-5.3", messages: msgsUser }, { uid: "u-other", channel: "workbuddy_ai" });
    const m3 = JSON.parse(b3.extra_vars.harnessMetadata);
    assert(m3.contextWindowId !== m1.contextWindowId, "不同账号应隔离");
  });
  await T("interactionType = prompt；末条 user → initiator=user，末条 tool → agent", () => {
    const ad = adapters.get("workbuddy_ai");
    const b1 = ad.rewriteBody("glm-5.3", { model: "glm-5.3", messages: msgsUser }, acc);
    assert(b1.extra_vars.interactionType === "prompt", "应补 interactionType=prompt: " + b1.extra_vars.interactionType);
    assert(b1.extra_vars.initiator === "user", "末条 user 应 user: " + b1.extra_vars.initiator);
    // 合法配对的工具调用续步（不成对的 tool 消息会被 rewriteBody 丢弃，那是另一件事）
    const b2 = ad.rewriteBody("glm-5.3", {
      model: "glm-5.3",
      messages: [...msgsUser,
        { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "r" }],
    }, acc);
    assert(b2.extra_vars.initiator === "agent", "末条 tool 应 agent: " + b2.extra_vars.initiator);
  });
  await T("显式已有 extra_vars 字段一律保留（interactionType / initiator / harnessMetadata）", () => {
    const ad = adapters.get("workbuddy_ai");
    const b = ad.rewriteBody("glm-5.3", {
      model: "glm-5.3", messages: msgsUser,
      extra_vars: { interactionType: "kept", initiator: "kept-init", harnessMetadata: "{\"x\":1}", someKey: 7 },
    }, acc);
    assert(b.extra_vars.interactionType === "kept", "客户端显式 interactionType 应保留");
    assert(b.extra_vars.initiator === "kept-init", "客户端显式 initiator 应保留");
    assert(b.extra_vars.harnessMetadata === "{\"x\":1}", "客户端显式 harnessMetadata 应保留");
    assert(b.extra_vars.someKey === 7, "其它 extra_vars 键保留");
  });
  await T("reasoning_summary: auto 触发判据（含 reasoningEffort 与 thinking.type=enabled）", () => {
    const ad = adapters.get("workbuddy_ai");
    const mk = (extra) => ad.rewriteBody("glm-5.3", { model: "glm-5.3", messages: msgsUser, ...extra }, acc);
    assert(mk({ reasoning_effort: "high" }).reasoning_summary === "auto", "reasoning_effort 应触发");
    assert(mk({ reasoningEffort: "high" }).reasoning_summary === "auto", "reasoningEffort 应触发");
    assert(mk({ thinking: { type: "enabled" } }).reasoning_summary === "auto", "thinking.type=enabled 应触发");
    assert(mk({ thinking: { type: "disabled" } }).reasoning_summary == null, "thinking.type=disabled 不得触发");
    assert(mk({ reasoning_summary: "detailed", reasoning_effort: "high" }).reasoning_summary === "detailed", "显式值应保留");
  });

  console.log("4. 假上游端到端：baggage / gzip / 回退");
  let mode = "gzip"; // gzip | reject415 | reject400
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let raw = Buffer.concat(chunks);
      const ce = String(req.headers["content-encoding"] || "").toLowerCase();
      if (ce.includes("gzip")) raw = zlib.gunzipSync(raw);
      const bodyText = raw.toString("utf8");
      let bodyObj = null;
      try { bodyObj = JSON.parse(bodyText); } catch {}
      seen.push({ url: req.url, headers: { ...req.headers }, body: bodyObj, gz: ce.includes("gzip") });
      if (mode === "reject415" && ce.includes("gzip")) {
        res.writeHead(415, { "content-type": "application/json" });
        res.end('{"code":415,"message":"Unsupported Media Type"}');
        return;
      }
      if (mode === "reject400" && ce.includes("gzip")) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end('{"code":11101,"message":"gzip decompress failed"}');
        return;
      }
      if (!req.url.includes("/chat/completions")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end('{"code":404}');
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n');
      res.write('data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cfgPath = path.join(rules.rulesDir(), "headers.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.workbuddy_ai.chatUrl = `${base}/v2/chat/completions`;
  cfg.workbuddy_ai.billingBase = base;
  cfg.workbuddy_ai.pluginBase = base;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  rules.reload("headers.json");
  const ad = adapters.get("workbuddy_ai");
  const account = { id: "a1", uid: "u-ai-e2e", channel: "workbuddy_ai" };
  const secrets = { token: "tk" };
  const body = { model: "glm-5.3", messages: msgsUser };
  const chat = (extra) => ad.chat({ account, secrets, model: "glm-5.3", body, meta: { conversationRequestId: "b".repeat(32), clientSendTime: extra }, emit: () => {} });

  await T("gzip 请求体真正发出，假上游解开后是新字段齐全的 JSON", async () => {
    mode = "gzip"; seen.length = 0;
    await chat(1700000000000);
    assert(seen.length >= 1 && seen[0].gz === true, "首次应为 gzip: " + JSON.stringify(seen[0] && seen[0].gz));
    assert(seen[0].body && seen[0].body.extra_vars.interactionType === "prompt", "解开后有 extra_vars");
    assert(seen[0].headers["x-feature-module"] === "local-task", "头里带 feature-module");
    assert(seen[0].headers["x-auth-method"] === "bearer", "头里带 auth-method");
  });
  await T("baggage 8 段：buddyId, buddyName, prompt_request_id, client_send_time, session_id, client_platform, conversation_request_id, x-agent-intent", async () => {
    const h = seen[0].headers;
    const bag = h["baggage"];
    const parts = bag.split(",");
    assert(parts.length === 8, "应为 8 段: " + parts.length + " | " + bag);
    assert(parts[0] === "buddyId=" && parts[1] === "buddyName=", "前两段: " + parts.slice(0, 2));
    assert(parts[2] === "workbuddy.prompt_request_id=" + h["x-conversation-request-id"], "prompt_request_id = 轮次 id");
    assert(parts[3] === "workbuddy.client_send_time=1700000000000", "client_send_time 用 meta 值: " + parts[3]);
    assert(parts[4] === "codebuddy.session_id=" + h["x-conversation-id"], "session_id = 会话 id");
    assert(parts[5] === "workbuddy.client_platform=pc", "client_platform=pc");
    assert(parts[6] === "codebuddy.conversation_request_id=" + h["x-conversation-request-id"], "conversation_request_id = 轮次 id");
    assert(parts[7] === "x-agent-intent=craft", "末段 x-agent-intent=craft");
    assert(h["x-root-request-id"] === h["x-conversation-request-id"], "x-root-request-id = x-conversation-request-id");
  });
  await T("415 gzip rejected → 明文回退重试同一个 URL，成功", async () => {
    mode = "reject415"; seen.length = 0;
    const r = await chat(1700000000001);
    assert(r && r.status === 200, "回退后应成功");
    assert(seen.length === 2, "应正好两次请求: " + seen.length);
    assert(seen[0].gz === true && seen[1].gz === false, "先 gzip 后明文");
    assert(seen[0].headers["x-conversation-request-id"] === seen[1].headers["x-conversation-request-id"], "重试沿用同一个轮次 id");
  });
  await T("400 + 11101 gzip 解析失败 → 明文回退一次", async () => {
    mode = "reject400"; seen.length = 0;
    const r = await chat(1700000000002);
    assert(r && r.status === 200, "回退后应成功");
    assert(seen.length === 2 && seen[1].gz === false, "应回退明文: " + seen.length);
  });
  await T("WB2A_UPSTREAM_GZIP=0 / c.requestGzip=false 可以关掉 gzip", async () => {
    mode = "gzip"; seen.length = 0;
    process.env.WB2A_UPSTREAM_GZIP = "0";
    try { await chat(1700000000003); } finally { delete process.env.WB2A_UPSTREAM_GZIP; }
    assert(seen[0].gz === false, "关闭后应发明文");
    assert(seen[0].body && seen[0].body.cache_retention === "long", "明文 body 正常");
  });
  await new Promise((r) => {
    server.closeAllConnections && server.closeAllConnections();
    server.close(r);
    setTimeout(r, 200);
  });
  await new Promise((r) => setTimeout(r, 150));

  console.log("5. 登录 auth/state 设备头两域都发");
  await T("wbLoginDeviceHeaders 对 workbuddy / workbuddy_ai 都返回三个头", () => {
    const src = fs.readFileSync(DISCOVERY_SRC, "utf8");
    const seg = src.slice(src.indexOf("function wbLoginDeviceHeaders"), src.indexOf("function wbLoginDeviceHeaders") + 500);
    assert(/channel !== "workbuddy" && channel !== "workbuddy_ai"/.test(seg), "两域都应发设备头");
  });

  console.log("");
  console.log(fail ? `RESULT: ${fail} failed` : "5.13.x 对齐自测全过");
  if (fail) console.log(failures.join("\n"));
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("自测异常：", (e && e.stack) || e);
  process.exit(1);
});
