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
// WorkBuddy >2MiB 边缘重置自测（上游 large_payload_reset.go，2026-12-29）。
//
// 国内/国际边缘网关对失效 token 的大请求最多排空 2 MiB 就 TCP RST，表现为「无响应重置」
// 而不是 401 → 既有 401 刷新/换号/12153 全失效。上游做法：线上传输体（gzip 后）> 2 MiB
// 且首字节前被重置 → 发一次 5s 只读账单探针（不刷新令牌）：
//   · 探针 401 → 升格为标准上游 401，交回 attemptChat 的刷新与换号流程；
//   · 非 401 → 保留原错误并标 largePayloadReset，分类为 slow（不罚号、不计渠道熔断）。
//
// 用法：node tools/proxy-wb-large-payload-reset-selftest.cjs
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-wb-large-reset-"));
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
  const rules = require("../electron/backend/proxy/rules.cjs");
  const server = require("../electron/backend/proxy/server.cjs");
  const adapters = require("../electron/backend/proxy/adapters.cjs");
  rules.init();

  let mode = "reset"; // reset | ok
  let probeStatus = 401;
  let chatHits = 0;
  let probeHits = 0;
  let probeBody = "";
  let probeAuth = "";
  const fake = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (String(req.url || "").includes("get-user-resource-summary")) {
        probeHits++;
        probeBody = Buffer.concat(chunks).toString("utf8");
        probeAuth = String(req.headers.authorization || "");
        res.writeHead(probeStatus, { "content-type": "application/json" });
        res.end(probeStatus === 401 ? '{"code":401,"msg":"unauthorized"}' : '{"code":0,"data":{}}');
        return;
      }
      chatHits++;
      if (mode === "reset") {
        // 首字节前直接 TCP RST（边缘网关对失效 token 的大请求行为）
        try { req.socket.destroy(); } catch { /* ignore */ }
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${fake.address().port}`;

  const headersPath = path.join(rules.rulesDir(), "headers.json");
  const cfg = JSON.parse(fs.readFileSync(headersPath, "utf8"));
  cfg.workbuddy_ai.chatUrl = base + "/v2/chat/completions";
  cfg.workbuddy_ai.consoleChatUrl = "";
  cfg.workbuddy_ai.billingBase = base;
  cfg.workbuddy_ai.pluginBase = base;
  fs.writeFileSync(headersPath, JSON.stringify(cfg, null, 2));
  rules.reload("headers.json");

  const ad = adapters.get("workbuddy_ai");
  const account = { id: "lp1", uid: "u-large-reset", channel: "workbuddy_ai", domain: "" };
  const secrets = { token: "tk-large-reset", refreshToken: "", meta: {} };
  const bigContent = "x".repeat(3 * 1024 * 1024);
  const bigBody = { model: "glm-5.3", messages: [{ role: "system", content: "sys" }, { role: "user", content: bigContent }] };
  const smallBody = { model: "glm-5.3", messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }] };
  const call = async (body) => {
    try {
      return await ad.chat({ account, secrets, model: "glm-5.3", body, emit: () => {}, meta: {} });
    } catch (e) { return { __err: e }; }
  };
  const prevGzip = process.env.WB2A_UPSTREAM_GZIP;
  process.env.WB2A_UPSTREAM_GZIP = "0"; // 明文发送：3 MiB > 2 MiB（gzip 下 "xxx…" 会被压到很小）

  try {
    await T("大请求（>2MiB）+ 首字节前被 RST + 探针 401 → 升格为标准 401（错误含探针确认）", async () => {
      mode = "reset"; probeStatus = 401; chatHits = 0; probeHits = 0;
      const r = await call(bigBody);
      assert(r && r.__err, "应抛出错误");
      const e = r.__err;
      assert(e.status === 401, "应升格为 401: status=" + e.status + " msg=" + e.message);
      assert(/只读账单探针|边缘重置/.test(e.message), "文案应说明探针确认: " + e.message.slice(0, 120));
      assert(chatHits === 1, "应只打一次对话上游: " + chatHits);
      assert(probeHits === 1, "应只探针一次: " + probeHits);
      assert(probeBody === "{}", "探针应为空 JSON 体: " + probeBody.slice(0, 40));
      assert(probeAuth === "Bearer tk-large-reset", "探针应带同一账号 Bearer: " + probeAuth.slice(0, 40));
    });

    await T("探针非 401（200）→ 保留原错误并标 largePayloadReset；分类为 slow（不罚号/不熔断）", async () => {
      mode = "reset"; probeStatus = 200; chatHits = 0; probeHits = 0;
      const r = await call(bigBody);
      assert(r && r.__err, "应抛出错误");
      const e = r.__err;
      assert(e.largePayloadReset === true, "应标 largePayloadReset");
      assert(e.edgeProbeStatus === 200, "记录探针状态: " + e.edgeProbeStatus);
      assert(e.wireBytes > 2 * 1024 * 1024, "应记录线上字节数: " + e.wireBytes);
      assert(probeHits === 1, "应探针一次: " + probeHits);
      const cls = server.classifyUpstream(e, false, "workbuddy_ai", "glm-5.3", {});
      assert(cls.kind === "slow", "分类应为 slow: " + cls.kind);
      assert(cls.switchable === true, "应可换号");
      assert(cls.status === 502, "出口状态应为 502: " + cls.status);
    });

    await T("小请求（<2MiB）被 RST：不探针，不标 largePayloadReset", async () => {
      mode = "reset"; probeStatus = 401; chatHits = 0; probeHits = 0;
      const r = await call(smallBody);
      assert(r && r.__err, "应抛出错误");
      const e = r.__err;
      assert(!e.largePayloadReset, "小请求不应标 largePayloadReset");
      assert(probeHits === 0, "小请求不应探针: " + probeHits);
      assert(chatHits === 1, "应打一次对话上游: " + chatHits);
      assert(!(e.status === 401), "不应升格成 401: " + e.status);
    });

    await T("正常 200（大请求）不触发探针、不误判", async () => {
      mode = "ok"; probeStatus = 200; chatHits = 0; probeHits = 0;
      const r = await call(bigBody);
      assert(!r.__err, "应成功: " + (r.__err && r.__err.message));
      assert(chatHits === 1 && probeHits === 0, "正常请求不应探针: " + JSON.stringify({ chatHits, probeHits }));
    });
  } finally {
    if (prevGzip === undefined) delete process.env.WB2A_UPSTREAM_GZIP; else process.env.WB2A_UPSTREAM_GZIP = prevGzip;
    fake.closeAllConnections && fake.closeAllConnections();
    await new Promise((r) => { fake.close(r); setTimeout(r, 200); });
  }

  console.log("");
  console.log(fail ? `RESULT: ${fail} failed` : ">2MiB 边缘重置自测全过");
  if (fail) console.log(failures.join("\n"));
  setTimeout(() => process.exit(fail ? 1 : 0), 150);
}

main().catch((e) => {
  console.error("自测异常：", (e && e.stack) || e);
  process.exit(1);
});
