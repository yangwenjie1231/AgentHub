/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-10-22
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// WorkBuddy 账号级风控拦截（403 code 11140）自测：
//   ① 渠道级分类：11140 → account_blocked（换号 + 立即冷却 + 真话文案），别的 403/5xx 不误判；
//   ② 探活 probeChat：被拦号 blocked、好号 ok、网络不通 inconclusive（探活失败不得否决切号）；
//   ③ 网关端到端：被拦号在池里排前面 → 请求内换号成功，被拦号落 2h 冷却且理由是真话；
//   ④ 全池都是被拦号 → 回给调用方的错误必须点明风控，**不得**出现上游那句「内容未通过安全审核」；
//   ⑤ 切号预检：被拦号不写本地客户端（拦在写文件/动进程之前）。
// 用法：ELECTRON_RUN_AS_NODE=1 electron tools/proxy-wb-blocked-selftest.cjs <临时数据目录>
//
// ⑤ 只覆盖「被拦」这一条路径，这是刻意的：放行路径会真的去关/拉 WorkBuddyAI.exe，
// 自测不许碰用户正在用的客户端（被拦路径在动任何进程与文件之前就返回了）。
"use strict";
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");
const zlib = require("node:zlib");

const tmp = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-wb-blocked-"));
process.env.APPDATA = tmp; // config.cjs 纯 Node 模式退回 %APPDATA%\AgentHub
process.env.LOCALAPPDATA = path.join(tmp, "LocalAppData"); // 切号预检的登录文件目录一并隔离

let pass = 0;
let fail = 0;
const failures = [];
function T(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { pass++; console.log(`  ok  ${name}`); })
    .catch((e) => { fail++; failures.push(`${name}: ${(e && e.message) || e}`); console.log(`FAIL  ${name}: ${(e && e.message) || e}`); });
}

/** 上游 11140 的真实响应体（对齐线上报文：displayMsg 是那句误导性的内容审核文案） */
const BLOCKED_BODY = JSON.stringify({
  code: 11140,
  msg: "request illegal",
  requestId: "b9046fb9-fde7-4e0a-869f-93f3d4868f87",
  displayMsg: {
    en: "The content did not pass the safety review. Please adjust and retry.",
    zh: "内容未通过安全审核，请调整后重试。",
    zh_hant: "內容未通過安全審核，請調整後重試。",
  },
  actions: ["SUBMIT_FEEDBACK", "COPY_ERROR", "EDIT_INPUT"],
});

const SSE_OK =
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"default-model","choices":[{"index":0,"delta":{"role":"assistant","content":"pong"},"finish_reason":null}]}\n\n' +
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"default-model","choices":[{"index":0,"delta":{"content":" ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n' +
  "data: [DONE]\n\n";

async function main() {
  const assert = (cond, msg) => { if (!cond) throw new Error("断言失败: " + msg); };
  const store = require("../electron/backend/proxy/store.cjs");
  const rules = require("../electron/backend/proxy/rules.cjs");
  const pool = require("../electron/backend/proxy/pool.cjs");
  const server = require("../electron/backend/proxy/server.cjs");
  const adapters = require("../electron/backend/proxy/adapters.cjs");
  const ideswitch = require("../electron/backend/proxy/ideswitch.cjs");

  store.open();
  rules.init();

  // ===== 假上游：按 authorization 里的 token 分辨账号 =====
  const hits = { blocked: 0, good: 0 };
  const shapeRejects = { n: 0 };
  const fake = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const auth = String(req.headers.authorization || "");
      const who = auth.includes("blocked-token") ? "blocked" : auth.includes("good-token") ? "good" : "";
      if (!who) { res.writeHead(401); res.end('{"error":"unknown token"}'); return; }
      hits[who]++;
      // 复刻上游的校验顺序：先形状、后风控。体形状不对只回 11128，根本到不了 11140 那道闸
      // （探活请求体若不带 system 首条，就会卡在这一关而误报 inconclusive——这条规则守的就是它）
      let firstRole = "";
      try {
        // 5.13.x 起请求体是 gzip（Content-Encoding: gzip）→ 假上游先解开再验形状
        let raw = Buffer.concat(chunks);
        if (String(req.headers["content-encoding"] || "").toLowerCase().includes("gzip")) raw = zlib.gunzipSync(raw);
        firstRole = String((JSON.parse(raw.toString("utf8")).messages || [])[0]?.role || "");
      } catch { /* 非法体下面照样按形状拒 */ }
      if (firstRole !== "system") {
        shapeRejects.n++;
        res.writeHead(400, { "content-type": "application/json" });
        res.end('{"code":11128,"msg":"first message is not system prompt"}');
        return;
      }
      if (who === "blocked") {
        res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
        res.end(BLOCKED_BODY);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(SSE_OK);
    });
  });
  await new Promise((r) => fake.listen(19533, "127.0.0.1", r));

  const headersPath = path.join(rules.rulesDir(), "headers.json");
  const headersCfg = JSON.parse(fs.readFileSync(headersPath, "utf8"));
  headersCfg.workbuddy_ai.consoleChatUrl = ""; // console 候选置空，请求只打假上游
  headersCfg.workbuddy_ai.chatUrl = "http://127.0.0.1:19533/wba/chat";
  headersCfg.workbuddy.chatUrl = "http://127.0.0.1:19533/wba/chat";
  fs.writeFileSync(headersPath, JSON.stringify(headersCfg, null, 2));
  rules.reload("headers.json");

  const wbAi = adapters.get("workbuddy_ai");

  // ===== ① 渠道级分类 =====
  // ⚠ 2026-11-29 判据收紧：11140 这个 code **同时承载两种语义**（账号封禁 / 模型级限流），
  // 依据 misakano7545/workbuddy2api-panel 的 client.go 注释与 yreidev 的 official-client.md：
  //   「11140 不能按 code 判定：该 code 也承载模型级限流文案，那种场景必须保持 ErrSoftRate」
  // 故现在必须「code + request illegal 文案」双判；裸 code（无文案）无法区分，交给通用分类。
  await T("T1 11140（带 request illegal 文案）判 account_blocked，可换号", () => {
    for (const e of [
      { code: 11140, message: "request illegal" },
      { status: 403, body: BLOCKED_BODY },
      { status: 403, message: `上游 HTTP 403：${BLOCKED_BODY.slice(0, 120)}` },
      { status: 403, body: '{"code":11140,"msg":"request illegal"}' },
    ]) {
      const cls = wbAi.classifyError(e);
      assert(cls && cls.kind === "account_blocked", `应判 account_blocked：${JSON.stringify(e).slice(0, 80)}`);
      assert(cls.switchable === true && cls.status === 403, "account_blocked 必须可换号且状态码 403");
    }
  });
  await T("T1b 裸 code 11140（无文案）不判封号；限流文案的 11140 也不判封号", () => {
    // 裸码：无法区分封号 / 限流 → 交通用分类（宁可少罚，也不误封好号）
    assert(wbAi.classifyError({ code: 11140 }) === null, "裸 code 11140 不得判封号");
    // 限流形态：同一个 code，文案是 rate-limiting → 必须按限流处理
    assert(wbAi.classifyError({ status: 429, code: 11140, body: '{"code":11140,"msg":"The model provider is rate-limiting requests."}' }) === null,
      "限流形态的 11140 不得判封号");
  });
  await T("T2 其它错误不误判（5xx / 普通 403 / 11128 / 11102）", () => {
    for (const e of [
      { status: 500, message: "上游 HTTP 500：boom" },
      { status: 403, message: "上游 HTTP 403：forbidden" },
      { status: 400, body: '{"code":11128,"msg":"unapproved channel"}' },
      { status: 404, body: '{"code":11102,"msg":"service info not found"}' },
      null,
    ]) {
      assert(wbAi.classifyError(e) === null, `不该判 account_blocked：${JSON.stringify(e)}`);
    }
  });
  await T("T3 分类是渠道私有扩展点：其它渠道不得跟着变", () => {
    assert(typeof adapters.get("trae").classifyError !== "function", "trae 不应有 classifyError");
    const raccoonClassify = adapters.get("raccoon").classifyError;
    assert(typeof raccoonClassify === "function", "raccoon 应识别积分不足的 HTTP 400");
    const quota = raccoonClassify({ status: 400, body: '{"error":{"code":"insufficient_points","message":"积分余额不足，请充值后重试"}}' });
    assert(quota && quota.kind === "credit" && quota.switchable && quota.status === 402, "raccoon 余额不足应分类为可换号的积分耗尽");
    assert(raccoonClassify({ status: 400, body: '{"error":{"code":"400","message":"不支持关闭思考"}}' }) === null, "raccoon 参数错误不应误判积分耗尽");
  });

  // ===== ② 探活 =====
  const blockedId = store.addAccount({
    channel: "workbuddy_ai", uid: "fw-blocked", name: "被拦号",
    token: "blocked-token", source: "paste", expiresAt: Date.now() + 3600000,
  });
  const goodId = store.addAccount({
    channel: "workbuddy_ai", uid: "fw-good", name: "好号",
    token: "good-token", source: "paste", expiresAt: Date.now() + 7200000,
  });

  await T("T4 probeChat：被拦号 blocked、好号 ok", async () => {
    const b = await wbAi.probeChat(store.getAccount(blockedId), store.accountSecrets(store.getAccount(blockedId)));
    assert(b.ok === false && b.blocked === true, "被拦号必须 blocked: " + JSON.stringify(b));
    const g = await wbAi.probeChat(store.getAccount(goodId), store.accountSecrets(store.getAccount(goodId)));
    assert(g.ok === true, "好号探活必须通过: " + JSON.stringify(g));
  });
  await T("T5 probeChat：CN 区也走同一条探活（请求体必须过形状关，否则摸不到风控闸）", async () => {
    const wb = adapters.get("workbuddy");
    const r = await wb.probeChat({ channel: "workbuddy", uid: "fwcn", name: "CN号" }, { token: "good-token", refreshToken: "", meta: {} });
    assert(r.ok === true, "CN 探活应通过（假上游按 system 首条放行）: " + JSON.stringify(r));
    const rb = await wb.probeChat({ channel: "workbuddy", uid: "fwcn2", name: "CN被拦号" }, { token: "blocked-token", refreshToken: "", meta: {} });
    assert(rb.ok === false && rb.blocked === true, "CN 区被拦号同样要认出来: " + JSON.stringify(rb));
    assert(shapeRejects.n === 0, "探活请求体不该被形状关拒（system 首条缺失）: " + shapeRejects.n);
  });
  await T("T6 probeChat：上游不可达 → inconclusive（探活失败不等于账号坏）", async () => {
    const wb = adapters.get("workbuddy");
    const backup = headersCfg.workbuddy.chatUrl;
    headersCfg.workbuddy.chatUrl = "http://127.0.0.1:19599/dead"; // 关闭端口
    fs.writeFileSync(headersPath, JSON.stringify(headersCfg, null, 2));
    rules.reload("headers.json");
    try {
      const r = await wb.probeChat({ channel: "workbuddy", uid: "u", name: "n" }, { token: "blocked-token", refreshToken: "", meta: {} });
      assert(r.ok === false && r.inconclusive === true && !r.blocked, "网络失败必须 inconclusive: " + JSON.stringify(r));
    } finally {
      headersCfg.workbuddy.chatUrl = backup;
      fs.writeFileSync(headersPath, JSON.stringify(headersCfg, null, 2));
      rules.reload("headers.json");
    }
  });

  // ===== ③ 网关端到端 =====
  const cfg = {
    port: 19534, bind: "127.0.0.1", rateLimitPerMin: 120, concurrency: 8,
    routeStrategy: "smart", fixedChannel: "workbuddy_ai", modelOverrides: {}, debugStatus: false,
    humanizeJitter: false, disabledModels: [], channelFailover: false,
    // 停手策略与连坐暂停：本自测的假上游只有一个被拦号，把阈值调到 2 以免单号就触发整池暂停
    // （整池暂停的专门用例在 tools/proxy-wb-restricted-selftest.cjs）
    wbRestrictedRotateMax: 0, wbRestrictedWaveWindowMs: 900000, wbRestrictedWaveMin: 2, wbRestrictedHoldMs: 1800000,
  };
  const sr = await server.start(() => cfg);
  assert(sr.ok, "网关启动: " + (sr.message || ""));
  const base = "http://127.0.0.1:19534";
  const k = store.createKey({ name: "wb拦截自测", route: "auto", dailyQuota: 0, rateLimit: 0 });
  const call = () =>
    fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + k.secret },
      body: JSON.stringify({ model: "glm-5.3", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });

  await T("T7 被拦即停手（新策略）：被拦号打头 → 不再换号，直接如实报错 + 该号落 2h 冷却", async () => {
    // ⚠ 行为在 2026-11 变了：旧实现被拦后立刻换下一个号（switchable=true 一路换到池底），
    //   社区实测那正是加重设备连坐的动作（一个任务里连封 7 个号）。现在默认 wbRestrictedRotateMax=0
    //   → 第一个号被拦就停手，好号一次都不该被打。要旧行为请把该旋钮调大（见 proxy-wb-restricted 自测）。
    hits.blocked = 0; // T4 的探活也打过假上游，这里从零开始数
    hits.good = 0;
    const r = await call();
    assert(r.status !== 200, "被拦时必须失败（不再偷偷换号）: " + r.status);
    assert(hits.blocked === 1 && hits.good === 0, "只打被拦号一次，好号零打扰: " + JSON.stringify(hits));
    const txt = JSON.stringify(await r.json());
    assert(/风控/.test(txt) && /11140/.test(txt), "错误要点明风控与 11140: " + txt.slice(0, 200));
    const acc = store.listAccounts("workbuddy_ai").find((a) => a.id === blockedId);
    // 11140 落**独立状态 restricted**（不是 cooling）：上游不给恢复时间，本地不按计时复活，
    // 只有真实成功一次或手动解封才解除（详见 proxy-wb-restricted-state-selftest）
    assert(acc.status === "restricted", "被拦号必须立刻离开调度（restricted）: " + acc.status);
    assert(/风控/.test(acc.coolReason) && /11140/.test(acc.coolReason), "限制理由必须是真话: " + acc.coolReason);
    const left = acc.coolUntil - Date.now();
    assert(left > 90 * 60000 && left <= 2 * 3600000, "coolUntil 作展示参考应约 2h: " + Math.round(left / 60000) + "min");
    // 被拦号已冷却 → 下一次请求自然落到好号（这才是正确的「换号」时机：跨请求，不是同请求内连打）
    hits.blocked = 0;
    hits.good = 0;
    const r2 = await call();
    assert(r2.status === 200, "下一次请求应落到好号: " + r2.status);
    assert(hits.blocked === 0 && hits.good === 1, "被拦号不该再被打: " + JSON.stringify(hits));
    const row = store.recentRequests(1)[0];
    assert(row.accountId === goodId, "记账应归因好号: " + row.accountId);
  });

  await T("T8 全池被拦：回给调用方的错误点明风控，且不得出现上游那句内容审核文案", async () => {
    store.updateAccount(goodId, { status: "disabled" });
    store.updateAccount(blockedId, { status: "online", coolUntil: 0, coolReason: "" });
    hits.blocked = 0;
    const r = await call();
    assert(r.status !== 200, "全池被拦时必须失败: " + r.status);
    const txt = await r.text();
    assert(/风控/.test(txt) && /11140/.test(txt), "错误必须点明风控与 11140: " + txt.slice(0, 200));
    assert(!/内容未通过安全审核/.test(txt), "不得把上游那句误导性文案原样透传: " + txt.slice(0, 200));
    assert(!/safety review/.test(txt), "英文误导文案同样不得透传: " + txt.slice(0, 200));
    const acc = store.listAccounts("workbuddy_ai").find((a) => a.id === blockedId);
    assert(acc.status === "restricted" && /风控/.test(acc.coolReason), "全池被拦时也要落 restricted: " + acc.status);
  });

  // ===== ⑤ 切号预检 =====
  await T("T9 切号预检：被拦号不写本地客户端（拦在动文件/动进程之前）", async () => {
    store.updateAccount(blockedId, { status: "online", coolUntil: 0, coolReason: "" });
    const r = await ideswitch.switchIdeAccount(blockedId, { confirmAck: true });
    assert(r.ok === false, "被拦号切号必须被拦下: " + JSON.stringify(r).slice(0, 160));
    assert(/风控/.test(r.message) && /11140/.test(r.message), "拦下理由要点明风控: " + r.message);
    assert(/未改动任何文件/.test(r.message), "必须如实说明没动任何文件: " + r.message);
    const authDir = path.join(process.env.LOCALAPPDATA, "CodeBuddyExtension", "Data", "Public", "auth");
    assert(!fs.existsSync(authDir), "登录文件目录不该被创建: " + authDir);
  });

  await T("T10 已知被限（restricted）的号切号时**零上游请求**（探活会续期限制窗口）", async () => {
    // 背景：对已被限制的账号反复发探活请求，正是续期限制窗口、加重设备连坐的动作
    // （proxy 侧已为此禁掉"同请求内换号连打"）。状态已知就用状态，别再问上游。
    store.updateAccount(blockedId, { status: "restricted", coolUntil: Date.now() + 3600000, coolReason: "账号被上游风控拦截" });
    const before = hits.blocked + hits.good;
    const r = await ideswitch.switchIdeAccount(blockedId, { confirmAck: true });
    assert(r.ok === false, "restricted 号切号必须被拦下: " + JSON.stringify(r).slice(0, 160));
    assert(hits.blocked + hits.good === before, "不得向上游发任何请求: " + JSON.stringify(hits));
    assert(/风控|限制/.test(r.message) && /11140/.test(r.message), "拦下理由要点明 11140: " + r.message);
    assert(/未改动任何文件/.test(r.message), "必须如实说明没动文件: " + r.message);
    assert(/未向上游发任何请求/.test(r.message), "文案应说明没打上游: " + r.message);
    assert(/申诉/.test(r.message), "文案应指向申诉（唯一有效通道）: " + r.message);
    assert(!/只能等/.test(r.message), "不得再说「只能等」（无证据支持）: " + r.message);
    store.updateAccount(blockedId, { status: "online", coolUntil: 0, coolReason: "" });
  });

  await T("T11 探活发现被限 → 必须落 restricted + 留档原文（申诉要 requestId）", async () => {
    // 现场：号池里状态还是 online，切号探活时才发现已被 11140 限制（2026-11-10 izhuangfangyi
    // 就是这么暴露的）。那时没落库、也没留原文，等于把唯一一次「拿到 requestId 的机会」丢了。
    const freshId = store.addAccount({
      channel: "workbuddy_ai", uid: "fw-probe-discover", name: "探活发现号",
      token: "blocked-token", source: "paste", expiresAt: Date.now() + 3600000,
    });
    assert(store.getAccount(freshId).status === "online", "前置：新号应为 online");
    const r = await ideswitch.switchIdeAccount(freshId, { confirmAck: true });
    assert(r.ok === false, "应被拦下: " + JSON.stringify(r).slice(0, 140));
    assert(/未改动任何文件/.test(r.message), "必须说明没动文件: " + r.message);
    const acc = store.getAccount(freshId);
    assert(acc.status === "restricted", "必须标记为 restricted（否则下次还会被选中再撞）: " + acc.status);
    const meta = (() => { try { return JSON.parse(acc.meta || "{}") || {}; } catch { return {}; } })();
    assert(meta.lastError && meta.lastError.raw, "必须留档上游原文: " + JSON.stringify(meta.lastError || {}));
    assert(/11140/.test(meta.lastError.raw), "原文里应含 11140: " + String(meta.lastError.raw).slice(0, 120));
    store.removeAccount(freshId);
  });

  await server.stopAsync();
  await new Promise((r) => fake.close(r));
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) {
    console.log(failures.join("\n"));
    process.exit(1);
  }
  // rules.init() 的 chokidar watcher 会让事件循环永不空转（生产行为，不能为自测删掉）——
  // 显式退出，否则脚本跑完不返回、CI 表现为「挂死」
  process.exit(0);
}

main().catch((e) => {
  console.error("自测异常：", (e && e.stack) || e);
  process.exit(1);
});
