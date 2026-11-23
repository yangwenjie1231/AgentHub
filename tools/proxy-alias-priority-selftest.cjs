/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-11-22
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 别名优先级链 + 显式渠道优先级自测
// 用法：AGENTHUB_DATA_DIR=<临时数据目录> AGENT_SKILLS_HOME=<临时技能目录> node tools/proxy-alias-priority-selftest.cjs
// 断言面：
//   1. modelAliases 归一化：旧写法（字符串）= 单目标、新写法（数组）= 有序链、去空白/去重/剔除自映射
//   2. channelPriority（全局）与 modelChannelPriority（模型级覆盖）的取值与大小写口径
//   3. 候选排序：显式优先级位次在前、未列出渠道垫底；没配表时与原比较器逐值一致
//   4. resolveChannel：多源模型按优先级取主渠道；可用性仍是第一键（issue #86）；非归属渠道忽略
"use strict";
if (process.argv[2]) process.env.AGENTHUB_DATA_DIR = process.argv[2];
const store = require("../electron/backend/proxy/store.cjs");
const config = require("../electron/backend/config.cjs");
const adapters = require("../electron/backend/proxy/adapters.cjs");
const server = require("../electron/backend/proxy/server.cjs");

let pass = 0;
function ok(name, cond) {
  if (!cond) throw new Error(`FAIL: ${name}`);
  pass++;
  console.log(`  ok ${name}`);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ===== 1. 别名目标链归一化 =====
console.log("1. 别名目标链归一化");
const aliasSettings = {
  modelAliases: {
    legacy: "kimi-k3",
    chain: ["kimi-k3", "glm-5.3"],
    dirty: [" kimi-k3 ", "KIMI-K3", "", null, 42, "glm-5.3"],
    self: ["self", "kimi-k3"],
    empty: [],
  },
};
ok("旧写法（字符串）→ 单元素链", same(server.aliasTargetsOf(aliasSettings, "legacy"), ["kimi-k3"]));
ok("新写法（数组）按原顺序返回", same(server.aliasTargetsOf(aliasSettings, "chain"), ["kimi-k3", "glm-5.3"]));
ok("去空白/去重（大小写不敏感）/剔除非字符串", same(server.aliasTargetsOf(aliasSettings, "dirty"), ["kimi-k3", "glm-5.3"]));
ok("剔除与请求名相同的自映射", same(server.aliasTargetsOf(aliasSettings, "self"), ["kimi-k3"]));
ok("空数组 → 空链", same(server.aliasTargetsOf(aliasSettings, "empty"), []));
ok("未配置的别名 → 空链", same(server.aliasTargetsOf(aliasSettings, "missing"), []));
ok("modelAliases 缺失也不抛", same(server.aliasTargetsOf({}, "x"), []));

// 默认配置形状：两个新键必须在（缺了 server 端读不到 = 功能静默失效）
const proxyDef = config.defaultConfig().proxy;
ok("默认 channelPriority 为空数组", Array.isArray(proxyDef.channelPriority) && proxyDef.channelPriority.length === 0);
ok("默认 modelChannelPriority 为空对象", !!proxyDef.modelChannelPriority && !Array.isArray(proxyDef.modelChannelPriority));

// ===== 2. 优先级表取值 =====
console.log("2. 优先级表取值");
const prioCfg = {
  channelPriority: ["Trae", "zcode"],
  modelChannelPriority: { "glm-5.3": ["workbuddy_ai"], "GLM-5.2": ["lobster"] },
};
ok("模型级覆盖优先于全局", same(server.channelPriorityOf("glm-5.3", prioCfg), ["workbuddy_ai"]));
ok("模型级 key 大小写不敏感（GLM-5.2）", same(server.channelPriorityOf("glm-5.2", prioCfg), ["lobster"]));
ok("模型级 key 大小写不敏感（请求名大写）", same(server.channelPriorityOf("GLM-5.3", prioCfg), ["workbuddy_ai"]));
ok("无模型级时回退全局（并统一小写）", same(server.channelPriorityOf("glm-5.4", prioCfg), ["trae", "zcode"]));
ok("空覆盖数组也回退全局", same(server.channelPriorityOf("glm-5.3", {
  channelPriority: ["trae"], modelChannelPriority: { "glm-5.3": [] },
}), ["trae"]));
ok("都没配 → 空数组（沿用原打分）", same(server.channelPriorityOf("x", {}), []));
ok("全局表里的空串被剔除", same(server.channelPriorityOf("x", { channelPriority: ["trae", "  "] }), ["trae"]));
ok("priorityRank：表内按位次", server.priorityRank(["trae", "zcode"], "zcode") === 1);
ok("priorityRank：未列出统一排在表尾", server.priorityRank(["trae", "zcode"], "lobster") === 2);

// ===== 2.1 模型级配置按「请求名（别名）」查表（回归：配了却静默失效）=====
// 现场：用户把 modelOverrides / modelChannelPriority 的键写成客户端用的别名（deepseek-v4.1-flash），
// 而路由用的是解析后的目标名（fandai2/cn:deepseek-v4-flash）→ 只按目标名查，用户配的东西全成死配置。
console.log("2.1 模型级配置按请求名查表");
const aliasKeyed = {
  channelPriority: [],
  modelChannelPriority: { "my-alias": ["zcode"] },
  modelOverrides: { "my-alias": "lobster" },
};
ok("目标名查不到时回落请求名（渠道优先级）",
  same(server.channelPriorityOf("vendor/target-model", aliasKeyed, "my-alias"), ["zcode"]));
ok("目标名自己的配置优先于请求名",
  same(server.channelPriorityOf("t2", { ...aliasKeyed, modelChannelPriority: { ...aliasKeyed.modelChannelPriority, t2: ["trae"] } }, "my-alias"), ["trae"]));
ok("请求名里的渠道覆盖能查到（explicitChannelsFor）",
  [...server.explicitChannelsFor("vendor/target-model", aliasKeyed, "my-alias")].includes("lobster"));
ok("没传请求名时行为不变（只按模型名）",
  server.explicitChannelsFor("vendor/target-model", aliasKeyed).size === 0);

// ===== 3. 候选排序（usableFirst=false：纯排序，不查号池）=====
console.log("3. 候选排序");
const all = ["lobster", "trae", "zcode", "catpaw"];
const ranked = server.sortChannelsForModel(all, "m", { channelPriority: ["zcode", "catpaw"] }, "score", false);
ok("优先级表内的渠道按表序排最前", ranked[0] === "zcode" && ranked[1] === "catpaw");
ok("未列出的渠道仍保留在候选里", ranked.length === 4 && new Set(ranked).size === 4);
const noPrioOrder = server.sortChannelsForModel(all, "m", { channelPriority: [] }, "cost-first");
const expectedOrder = [...all].sort(server.cmpByOrder("cost-first", server.tierGroups()));
ok("没配优先级表 → 与原比较器逐值一致（零行为变化）", same(noPrioOrder, expectedOrder));

// ===== 4. resolveChannel 集成（多源模型 + 真号池）=====
console.log("4. resolveChannel 集成");
store.open();
function mkAcc(channel, credits) {
  const id = store.addAccount({ channel, name: `${channel}-${credits}`, token: "x" });
  store.updateAccount(id, { credits, creditsAt: Date.now(), status: "online" });
  return id;
}
const accIds = [mkAcc("trae", 10), mkAcc("workbuddy_ai", 5000), mkAcc("lobster", 100), mkAcc("zcode", 999)];
const base = { ...config.loadConfig().proxy, channelPriority: [], modelChannelPriority: {} };
const key = { route: "auto", routeOrder: "" };
const MODEL = "glm-5.3"; // 多源模型：trae / workbuddy_ai / lobster / zcode / autoclaw / autoclaw_intl
const owners = adapters.modelOwners(MODEL, base);
ok("测试模型确实是多源（≥3 渠道）", owners.length >= 3);
const scoreBest = server.pickByOrder("score", owners, server.tierGroups());
ok("无优先级表：主渠道 = 原打分最优（workbuddy_ai 余额最高）", scoreBest === "workbuddy_ai");
ok("无优先级表：resolveChannel 与 pickByOrder 一致", server.resolveChannel(key, MODEL, base).channel === scoreBest);

const globalPrio = { ...base, channelPriority: ["lobster", "trae"] };
ok("全局优先级覆盖打分（lobster 余额仅 100 仍优先）", server.resolveChannel(key, MODEL, globalPrio).channel === "lobster");

const modelPrio = { ...base, channelPriority: ["lobster"], modelChannelPriority: { [MODEL]: ["zcode"] } };
ok("模型级覆盖优先于全局表", server.resolveChannel(key, MODEL, modelPrio).channel === "zcode");

const nonOwner = { ...base, channelPriority: ["modelscope", "trae"] };
ok("优先级表里的非归属渠道被忽略（modelscope 没有该模型）", server.resolveChannel(key, MODEL, nonOwner).channel === "trae");

// 可用性第一键（issue #86）：autoclaw 在优先级表首位但号池为空，不能占住主渠道位
const deadFirst = { ...base, channelPriority: ["autoclaw", "trae"] };
ok("优先级表首位渠道号池为空 → 让位给下一个可用渠道", server.resolveChannel(key, MODEL, deadFirst).channel === "trae");

// per-model 覆盖（旧旋钮）仍然优先于显式优先级表：显式钉死渠道不该被优先级表推翻
const pinned = { ...base, channelPriority: ["lobster"], modelOverrides: { [MODEL]: "zcode" } };
ok("modelOverrides 优先于优先级表（既有语义不变）", server.resolveChannel(key, MODEL, pinned).channel === "zcode");

// ===== 5. 真实请求管线（假上游）：别名链 + 渠道优先级 + 记账标签 =====
// 纯函数测不出「接线是否真的接上了」：本节走完整 handleChat（含记账、响应 model 契约、禁用判定），
// 假上游只覆盖 trae / workbuddy 两条最简单的协议分支。
console.log("5. 真实请求管线");
// 清掉第 4 节的号，渠道打分只由本节的号决定（避免上一节余额干扰断言）
for (const id of accIds) store.removeAccount(id);
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const rules = require("../electron/backend/proxy/rules.cjs");
const provider = require("../electron/backend/proxy/provider.cjs");
rules.init();

const hits = { trae: 0, wb: 0 };
const fake = http.createServer((req, res) => {
  const url = req.url || "";
  req.on("data", () => {});
  req.on("end", () => {
    const ch = url.includes("/tr/") ? "trae" : url.includes("/wb/") ? "wb" : "";
    if (!ch) { res.writeHead(404); res.end(); return; }
    hits[ch]++;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (ch === "trae") {
      res.end(
        "event: metadata\ndata: {\"conversation_id\":\"c1\"}\n\n" +
        "event: output\ndata: {\"response\":\"TRAEO\"}\n\n" +
        "event: token_usage\ndata: {\"prompt_tokens\":4,\"completion_tokens\":2,\"total_tokens\":6}\n\n" +
        "event: done\ndata: {\"finish_reason\":\"stop\"}\n\n"
      );
    } else {
      res.end(
        'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"alias-target","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":null}]}\n\n' +
        'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"alias-target","choices":[{"index":0,"delta":{"content":" "},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n' +
        "data: [DONE]\n\n"
      );
    }
  });
});

// 假上游地址写进沙箱内的 rules 文件（绝不碰真实规则目录）
const headersPath = path.join(rules.rulesDir(), "headers.json");
const headersCfg = JSON.parse(fs.readFileSync(headersPath, "utf8"));
headersCfg.trae.chatUrl = "http://127.0.0.1:19561/tr/chat";
headersCfg.trae.mirrorChatUrl = "";
headersCfg.workbuddy.chatUrl = "http://127.0.0.1:19561/wb/chat";
fs.writeFileSync(headersPath, JSON.stringify(headersCfg, null, 2));
rules.reload("headers.json");

// 目录：alias-target 同时归 trae / workbuddy（多源），供渠道优先级断言
const catPath = path.join(rules.rulesDir(), "catalog.json");
const cat = JSON.parse(fs.readFileSync(catPath, "utf8"));
const ent = (id) => ({ id, name: id, rate: null, capabilities: {}, contextLength: 0, maxOutputTokens: 0 });
for (const ch of ["trae", "workbuddy"]) {
  if (!cat[ch]) cat[ch] = { syncedAt: 0, models: [] };
  cat[ch].models = [...(cat[ch].models || []), ent("alias-target")];
}
fs.writeFileSync(catPath, JSON.stringify(cat, null, 2));
rules.reload("catalog.json");

const e2eAcc = [mkAcc("trae", 100), mkAcc("workbuddy", 10)];
const cfg = {
  port: 19562, bind: "127.0.0.1", rateLimitPerMin: 120, concurrency: 8,
  routeStrategy: "smart", fixedChannel: "trae", modelOverrides: {}, debugStatus: false,
  humanizeJitter: false, disabledModels: [], channelEnabled: {}, dedupeSameBody: false,
  routeOrder: "score", channelFailover: true, channelFailoverMax: 3,
  channelCooldownMs: 120000, channelCooldownCapMs: 600000,
  autoFallbackEnabled: true, fallbackModel: "",
  modelAliases: { "my-alias": "alias-target" }, channelPriority: [], modelChannelPriority: {},
};

const main = async () => {
  await new Promise((r) => fake.listen(19561, "127.0.0.1", r));
  const sr = await server.start(() => cfg);
  ok("网关启动成功", sr.ok);
  const base = "http://127.0.0.1:19562";
  const key2 = store.createKey({ name: "alias-priority-selftest", route: "auto", dailyQuota: 0, rateLimit: 0 });
  const call = (model) =>
    fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + key2.secret },
      body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }),
    });

  try {
    // 5.1 旧写法单目标别名：主渠道按打分 = trae，响应 model 保持请求值，记账标 alias→
    let r = await call("my-alias");
    let j = await r.json();
    ok("单目标别名请求成功", r.status === 200);
    ok("响应 model 保持请求值（契约不变）", j.model === "my-alias");
    ok("单目标别名走打分最优渠道 trae", hits.trae === 1 && hits.wb === 0);
    let row = store.recentRequests(1)[0];
    ok("流水备注 alias→目标模型", /alias→alias-target/.test(row.error || ""));

    // 5.2 渠道优先级把 workbuddy 提到前面
    cfg.channelPriority = ["workbuddy"];
    r = await call("my-alias");
    ok("渠道优先级覆盖打分（workbuddy 优先）", r.status === 200 && hits.wb === 1);
    cfg.channelPriority = [];

    // 5.3 多目标链：第一个目标不存在 → 第二个目标接手
    cfg.modelAliases = { "my-alias": ["no-such-model", "alias-target"] };
    const before = hits.trae;
    r = await call("my-alias");
    j = await r.json();
    ok("目标链跳过不存在的第一个目标", r.status === 200 && j.model === "my-alias" && hits.trae === before + 1);
    row = store.recentRequests(1)[0];
    ok("链上第二个目标命中仍记 alias→（不是 fallback）", /alias→alias-target/.test(row.error || ""));

    // 5.4 别名链全不可用 + 全局回退 → 记 fallback→
    cfg.modelAliases = { "my-alias": ["no-such-model"] };
    cfg.fallbackModel = "alias-target";
    r = await call("my-alias");
    ok("回退模型接手成功", r.status === 200);
    row = store.recentRequests(1)[0];
    ok("回退命中记 fallback→", /fallback→alias-target/.test(row.error || ""));

    // 5.5 目标被禁用 → 400 model_disabled
    cfg.fallbackModel = "";
    cfg.modelAliases = { "my-alias": ["alias-target"] };
    cfg.disabledModels = ["alias-target"];
    r = await call("my-alias");
    const body5 = await r.json();
    ok("别名链目标被禁用 → 400 model_disabled", r.status === 400 && /model_disabled/.test(JSON.stringify(body5)));

    // ===== 6. 原名兜底（回归：映射目标渠道降级后整个请求 503，不会退回原生渠道）=====
    // 现场复刻：别名把请求钉到 `slug/模型` 直达写法，该提供商不可达（连接被拒），
    // 而请求原名 alias-target 在内置 trae/workbuddy 上也有 —— 应当退回原生渠道而不是 503。
    console.log("6. 原名兜底");
    cfg.disabledModels = [];
    cfg.fallbackModel = "";
    const dead = provider.create({
      id: "deadrelay", display: "不可达中转站", baseUrl: "http://127.0.0.1:19599/v1",
      models: ["whatever"],
    });
    ok("建一个不可达提供商", dead.ok);
    provider.addKey("deadrelay", { key: "sk-dead" });
    // 请求名必须**本身是真实模型**（alias-target 在 trae/workbuddy 上都有）——这正是线上现场：
    // 用户用 deepseek-v4.1-flash 请求，别名把它钉到某提供商的 slug 直达写法。
    // 虚拟名（如 my-alias）没有原生归属，按设计不会加兜底，见下一组断言。
    cfg.modelAliases = { "alias-target": ["deadrelay/whatever"] };
    cfg.aliasNativeFallback = true;
    cfg.retrySameAccountCount = 0; // 别为这条断言多等 1s 重发

    const traeBefore = hits.trae;
    r = await call("alias-target");
    j = await r.json();
    ok("目标渠道不可达时退回原名原生渠道（不是 503）", r.status === 200, `${r.status} ${JSON.stringify(j).slice(0, 200)}`);
    ok("确实打到了内置 trae", hits.trae === traeBefore + 1);
    ok("响应 model 仍保持请求值", j.model === "alias-target");
    row = store.recentRequests(1)[0];
    ok("流水标 alias-fallback→（否则这条 200 看不出没走映射）", /alias-fallback→alias-target/.test(row.error || ""), row.error);
    ok("响应头明示 alias-fallback", /alias-fallback/.test(r.headers.get("x-agenthub-fallback") || ""));

    // 关掉开关 → 严格「只改名」：同一场景必须直接失败，绝不碰原名渠道
    cfg.aliasNativeFallback = false;
    const traeBefore2 = hits.trae;
    r = await call("alias-target");
    ok("关闭原名兜底后不再退回原生渠道（非 200）", r.status !== 200, String(r.status));
    ok("关闭后零原生渠道请求", hits.trae === traeBefore2);

    // 虚拟别名（请求名本身不是任何渠道的模型）不享受兜底：否则「映射到一个名字」会被当成模型名去打上游
    cfg.aliasNativeFallback = true;
    cfg.modelAliases = { "pure-virtual-name": ["deadrelay/whatever"] };
    r = await call("pure-virtual-name");
    ok("虚拟别名不做原名兜底（非 200）", r.status !== 200, String(r.status));
  } finally {
    await server.stopAsync().catch(() => {});
    fake.close();
  }
};

main()
  .then(() => {
    for (const id of e2eAcc) store.removeAccount(id);
    store.close();
    console.log(`ALIAS-PRIORITY SELFTEST OK（${pass} 项）`);
    process.exit(0);
  })
  .catch((e) => {
    console.error("FAIL:", e && e.message ? e.message : e);
    process.exit(1);
  });
