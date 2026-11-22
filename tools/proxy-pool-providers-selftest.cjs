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
// 自建提供商并入号池自测
// 用法：AGENTHUB_DATA_DIR=<临时数据目录> AGENT_SKILLS_HOME=<临时技能目录> node tools/proxy-pool-providers-selftest.cjs
// 断言面：
//   1. 提供商的 Key 与内置渠道账号同一张 accounts 表（pool.poolAccounts / poolSummary 能看见）
//   2. 渠道视图：启用的提供商进 channelList（路由可见），停用的只在 listProviders（管理面）
//   3. 多 Key 去重、单把移除、整条删除后的池状态
//   4. 号池页的数据源 proxy_pool_providers 已在主进程与 preload 白名单里接线（页面不会静默拿不到数据）
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const store = require("../electron/backend/proxy/store.cjs");
const config = require("../electron/backend/config.cjs");
const provider = require("../electron/backend/proxy/provider.cjs");
const pool = require("../electron/backend/proxy/pool.cjs");
const adapters = require("../electron/backend/proxy/adapters.cjs");
const server = require("../electron/backend/proxy/server.cjs");
const index = require("../electron/backend/proxy/index.cjs");

let pass = 0;
function ok(name, cond) {
  if (!cond) throw new Error(`FAIL: ${name}`);
  pass++;
  console.log(`  ok ${name}`);
}

const ID = "acme_test";
store.open();

// ===== 1. 建提供商 + 两把 Key =====
console.log("1. 提供商与 Key 入池");
const created = provider.create({
  id: ID,
  display: "ACME 测试",
  baseUrl: "https://api.acme.test/v1",
  models: ["m1", { model: "glm-5.3", upstream: "relay-glm-5.3" }],
});
ok("创建提供商成功", created.ok);
ok("启用的提供商出现在 channelList（路由可见）", store.channelList().some((c) => c.id === ID && c.kind === "openai_compat"));
ok("agents 行带 kind（号池页据此区分内置/自建）", (store.listAgents().find((a) => a.id === ID) || {}).kind === "openai_compat");

const key1 = provider.addKey(ID, { name: "k1", key: "sk-acme-1" });
const key2 = provider.addKey(ID, { name: "k2", key: "sk-acme-2" });
ok("添加两把 Key 成功", key1.ok && key2.ok);
ok("同一把 Key 重复粘贴被拒（否则配额会被算成两倍）", provider.addKey(ID, { key: "sk-acme-1" }).ok === false);

const accs = pool.poolAccounts(ID);
ok("号池按提供商 slug 能看到这两把 Key", accs.length === 2 && accs.every((a) => a.hasToken));
ok("在线数/账号数聚合正确", (() => {
  const s = pool.poolSummary(ID);
  return s.accountCount === 2 && s.onlineCount === 2;
})());

// 渠道视图合并：号池页（providers:true）看得见，其余页面口径不变
const pageRows = index.poolView({ providers: true });
const pageRow = pageRows.find((r) => r.id === ID);
ok("号池页视图包含该提供商", !!pageRow);
ok("视图行带 kind / baseUrl（前端据此隐藏签到、刷新）", pageRow.kind === "openai_compat" && /api\.acme\.test/.test(pageRow.baseUrl));
ok("视图行带 2 把 Key 的账号明细", pageRow.accounts.length === 2);
ok("视图行的聚合摘要正确", pageRow.summary.accountCount === 2 && pageRow.summary.onlineCount === 2);
ok("视图行默认策略为轮转", pageRow.poolStrategy === "round_robin");
ok("普通 pool 视图（其它页面共用）不含提供商", !index.poolView().some((r) => r.id === ID));
ok("上游启闭用的 all 视图也不含提供商（提供商的开关在提供商页）", !index.poolView({ all: true }).some((r) => r.id === ID));

// ===== 2. 调度策略：提供商固定轮转 =====
console.log("2. 调度策略");
ok("创建时默认策略落 round_robin（expire_first 会让多 Key 永远只用第一把）",
  (store.listAgents().find((a) => a.id === ID) || {}).poolStrategy === "round_robin");
ok("提供商可写 round_robin", store.setPoolStrategy(ID, "round_robin") === true);

// ===== 2.1 自建提供商参与「模型级覆盖」路由 =====
console.log("2.1 模型级覆盖点名提供商");
ok("提供商声明了内置同名模型（glm-5.3）", provider.ownersOf("glm-5.3").includes(ID));
ok("带 slug/ 前缀的请求不算裸名（直达语义）", provider.ownersOf(`${ID}/m1`).length === 0);
const base = {
  ...config.loadConfig().proxy,
  channelPriority: [], modelChannelPriority: {}, modelOverrides: {},
};
const key0 = { route: "auto", routeOrder: "" };
const defaultPick = server.resolveChannel(key0, "glm-5.3", base).channel;
ok("默认不点名：裸名仍只走内置渠道", !!defaultPick && defaultPick !== ID);
ok("默认候选集不含提供商", !server.modelOwnersFor("glm-5.3", base).includes(ID));
const pinned = { ...base, modelOverrides: { "glm-5.3": ID } };
ok("渠道覆盖点名提供商 → 主渠道即提供商", server.resolveChannel(key0, "glm-5.3", pinned).channel === ID);
const prio = { ...base, modelChannelPriority: { "glm-5.3": [ID] } };
ok("模型级优先级点名提供商 → 主渠道即提供商", server.resolveChannel(key0, "glm-5.3", prio).channel === ID);
ok("上游真名按提供商的 upstream 映射", adapters.get(ID).upstreamFor("glm-5.3") === "relay-glm-5.3");

// ===== 3. 停用 / 启用 =====
console.log("3. 启停与视图");
provider.update(ID, { enabled: false });
ok("停用后不进 channelList（号池页不列）", !store.channelList().some((c) => c.id === ID));
ok("停用后仍在管理面 listProviders（可重新启用）", store.listProviders().some((p) => p.id === ID && !p.enabled));
provider.update(ID, { enabled: true });
ok("重新启用后回到 channelList", store.channelList().some((c) => c.id === ID));

// ===== 4. 删除 Key / 删除提供商 =====
console.log("4. 删除");
ok("移除单把 Key", provider.removeKey(key1.id).ok === true);
ok("移除后号池只剩一把", pool.poolAccounts(ID).length === 1);
ok("删除提供商", provider.remove(ID).ok === true);
ok("删除后该提供商的 Key 全部离池", pool.poolAccounts(ID).length === 0);
ok("删除后不在任何渠道视图里", !store.channelList().some((c) => c.id === ID) && !store.listProviders().some((p) => p.id === ID));

// ===== 5. 接线守卫（页面数据源）=====
console.log("5. 接线守卫");
const root = path.join(__dirname, "..");
const idxSrc = fs.readFileSync(path.join(root, "electron/backend/proxy/index.cjs"), "utf8");
const preloadSrc = fs.readFileSync(path.join(root, "electron/preload.cjs"), "utf8");
ok("主进程注册 proxy_pool_providers", /ipcMain\.handle\(\s*"proxy_pool_providers"/.test(idxSrc));
ok("preload 白名单放行 proxy_pool_providers", /"proxy_pool_providers"/.test(preloadSrc));
ok("池视图只在 providers 模式下追加提供商（其余页面口径不变）", /opts\.providers/.test(idxSrc) && /if \(!withProviders\) return builtinRows;/.test(idxSrc));

store.close();
console.log(`POOL-PROVIDERS SELFTEST OK（${pass} 项）`);

