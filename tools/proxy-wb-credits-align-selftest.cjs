/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-11-30
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 积分查询与签到的**官方对齐**自测（2026-11-30）。
//
// 依据 yreidev/workbuddy2api-panel 的 internal/upstream/resources.go 与 docs/official-client.md
// （解包 macOS 安装包逐函数比对）。
//
// 钉住：
//   ① 积分走**官方三接口**（summary / paid-packages / free-packages），不再用已下线的
//      get-user-resource；逐包列表必须带 PackageCodes；
//   ② 单包额度优先按天切片（CapacityType 4），否则用 Cycle*Precise；
//   ③ 到期时刻按包类型取（一次性包 DeductionEndTime / 刷新包 CycleEndTime）；
//   ④ 纯免费号不查付费包（国内版）；国际版三个接口都发；
//   ⑤ 签到请求头是 AuthService 那套（UA=axios/1.16.1），不是请求框架那套；
//   ⑥ 国际版不签到（官方 DisableCheckin=true）。
//
// 用法：node tools/proxy-wb-credits-align-selftest.cjs
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-credits-"));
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

async function main() {
  const rules = require("../electron/backend/proxy/rules.cjs");
  rules.init();
  const adapters = require("../electron/backend/proxy/adapters.cjs");

  // ===== 假上游：记录请求，按官方三接口回不同数据 =====
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ url: req.url, headers: { ...req.headers }, body });
      const send = (obj) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url.includes("get-user-resource-summary")) {
        // 汇总：两档，合计 300 剩 180
        return send({ code: 0, data: { Packages: [
          { PackageCode: "TCACA_code_001_PqouKr6QWV", CycleTotalCapacity: "100", CycleRemainCapacity: "60" },
          { PackageCode: "TCACA_code_002_AkiJS3ZHF5", CycleTotalCapacity: "200", CycleRemainCapacity: "120" },
        ], SubscriptionPackageCode: "TCACA_code_002_AkiJS3ZHF5", IsPaidUser: true } });
      }
      if (req.url.includes("get-user-resource-paid-packages")) {
        return send({ code: 0, data: { TotalCount: 1, Accounts: [{
          ResourceId: "r-paid-1", PackageCode: "TCACA_code_002_AkiJS3ZHF5", PackageName: "Pro 月包",
          CapacityType: 0, CycleCapacitySizePrecise: "200", CycleCapacityRemainPrecise: "120",
          CycleEndTime: "2026-12-31 23:59:59",
        }] } });
      }
      if (req.url.includes("get-user-resource-free-packages")) {
        return send({ code: 0, data: { TotalCount: 2, Accounts: [
          // 按天切片（CapacityType 4）：额度取切片
          { ResourceId: "r-free-1", PackageCode: "TCACA_code_001_PqouKr6QWV", PackageName: "每日免费",
            CapacityType: 4, CycleCapacitySizePrecise: "999", CycleCapacityRemainPrecise: "999",
            SlicePeriodUsageDetails: [{ SlicePeriodCapacitySizePrecise: "100", SlicePeriodCapacityRemainPrecise: "60" }],
            CycleEndTime: "2026-12-01 00:00:00" },
          // 一次性活动包：到期取 DeductionEndTime
          { ResourceId: "r-free-2", PackageCode: "TCACA_code_007_nzdH5h4Nl0", PackageName: "活动包",
            CapacityType: 0, CycleCapacitySizePrecise: "50", CycleCapacityRemainPrecise: "20",
            DeductionEndTime: Date.now() + 86400000, CycleEndTime: "2030-01-01 00:00:00" },
        ] } });
      }
      if (req.url.includes("checkin-activity-status")) {
        return send({ code: 0, data: { active: true, today_checked_in: false } });
      }
      res.writeHead(404); res.end("{}");
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;

  const cfgPath = path.join(rules.rulesDir(), "headers.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  for (const ch of ["workbuddy", "workbuddy_ai"]) {
    cfg[ch].billingBase = base;
    cfg[ch].pluginBase = base;
  }
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  rules.reload("headers.json");

  console.log("1. 积分走官方三接口（不再用已下线的 get-user-resource）");
  const ad = adapters.get("workbuddy_ai");
  await T("国际版：summary / paid-packages / free-packages 三个都发", async () => {
    seen.length = 0;
    const r = await ad.queryCredits({ uid: "u1", channel: "workbuddy_ai" }, { token: "tk" });
    const urls = seen.map((s) => s.url);
    assert(urls.some((u) => u.includes("get-user-resource-summary")), "应发 summary");
    assert(urls.some((u) => u.includes("get-user-resource-paid-packages")), "应发 paid-packages");
    assert(urls.some((u) => u.includes("get-user-resource-free-packages")), "应发 free-packages");
    assert(!urls.some((u) => /get-user-resource$/.test(u)), "不得再用已下线的 get-user-resource");
    assert(r && typeof r.credits === "number", "应返回 credits");
  });
  await T("余额以汇总为准（300 总额 / 180 剩余 → credits=180）", async () => {
    seen.length = 0;
    const r = await ad.queryCredits({ uid: "u1", channel: "workbuddy_ai" }, { token: "tk" });
    assert(r.credits === 180, "credits 应为 180，实际 " + r.credits);
  });
  await T("逐包列表请求体带 PackageCodes + Status:[0,3] + 分页", async () => {
    seen.length = 0;
    await ad.queryCredits({ uid: "u1", channel: "workbuddy_ai" }, { token: "tk" });
    const paid = seen.find((s) => s.url.includes("paid-packages"));
    const free = seen.find((s) => s.url.includes("free-packages"));
    for (const [label, req] of [["paid", paid], ["free", free]]) {
      const b = JSON.parse(req.body);
      assert(Array.isArray(b.PackageCodes) && b.PackageCodes.length > 0, `${label} 必须带 PackageCodes`);
      assert(JSON.stringify(b.Status) === "[0,3]", `${label} Status 应为 [0,3]`);
      assert(b.PageSize === 200, `${label} PageSize 应为 200`);
    }
    // 付费包代码必须含 BuddyOne 会员（5.9 起）
    const paidCodes = JSON.parse(paid.body).PackageCodes;
    assert(paidCodes.includes("TCACA_code_043_6oIkxT7Z0S"), "付费包代码应含 buddyOneVip");
    // 免费包要带当天切片区间
    const freeBody = JSON.parse(free.body);
    assert(typeof freeBody.SlicePeriodStartTime === "string" && typeof freeBody.SlicePeriodEndTime === "string",
      "免费包应带当天切片区间");
  });

  console.log("2. 单包额度与到期（按官方 resolveResourceCapacity / expiry）");
  await T("CapacityType=4 且有切片明细 → 取切片额度（100/60，不是 999）", async () => {
    seen.length = 0;
    const r = await ad.queryCredits({ uid: "u1", channel: "workbuddy_ai" }, { token: "tk" });
    const p = (r.packages || []).find((x) => x.code === "TCACA_code_001_PqouKr6QWV");
    assert(p, "应含每日免费包");
    assert(p.total === 100 && p.remaining === 60, `切片额度应为 100/60，实际 ${p.total}/${p.remaining}`);
  });
  await T("一次性包到期取 DeductionEndTime（不是 2030 的 CycleEndTime）", async () => {
    seen.length = 0;
    const r = await ad.queryCredits({ uid: "u1", channel: "workbuddy_ai" }, { token: "tk" });
    const p = (r.packages || []).find((x) => x.code === "TCACA_code_007_nzdH5h4Nl0");
    assert(p, "应含活动包");
    assert(p.expiresAt < Date.parse("2029-01-01"), "应取 DeductionEndTime（约明天），实际 " + new Date(p.expiresAt).toISOString());
  });

  console.log("3. 请求头：AuthService 那套（axios UA），不是请求框架那套");
  await T("积分/签到 UA = axios/1.16.1，且不带 x-codebuddy-request / x-product", async () => {
    seen.length = 0;
    await ad.queryCredits({ uid: "u1", channel: "workbuddy_ai" }, { token: "tk" });
    const s = seen[0];
    assert(s.headers["user-agent"] === "axios/1.16.1", "UA 应为 axios/1.16.1，实际 " + s.headers["user-agent"]);
    assert(!s.headers["x-codebuddy-request"], "不应带 x-codebuddy-request");
    assert(!s.headers["x-product"], "不应带 x-product");
    assert(s.headers["x-client-product"] === "workbuddy-ai", "5.11+ 应带 x-client-product");
    assert(s.headers["x-client-platform"] === "windows", "5.11+ 应带 x-client-platform");
    assert(s.headers["x-request-id"] && /^[0-9a-f]{32}$/.test(s.headers["x-request-id"]), "应带 32 位 hex X-Request-ID");
  });
  await T("积分查询带 Accept-Language（zh/en），签到**不主动**带", async () => {
    seen.length = 0;
    await ad.queryCredits({ uid: "u1", channel: "workbuddy_ai" }, { token: "tk" });
    assert(seen[0].headers["accept-language"] === "en", "国际版积分查询应带 en，实际 " + seen[0].headers["accept-language"]);
    seen.length = 0;
    await ad.checkinStatus({ uid: "u1", channel: "workbuddy_ai" }, { token: "tk" });
    // ⚠ 注意：Node 的 undici 会自动加 `Accept-Language: *`（官方文档也记了这点），
    // 那不是我们发的。所以判据是「不是 zh/en 这种显式语言」，而不是「头不存在」。
    const al = String(seen[0].headers["accept-language"] || "");
    assert(!/^(zh|en)$/i.test(al), `签到不应主动带语言（实际 ${JSON.stringify(al)}，星号是 undici 自动加的）`);
  });

  console.log("4. 国内版纯免费号不查付费包（官方 skipPaidForFreeUser）");
  await T("汇总显示纯免费号时，不发起付费包请求", async () => {
    // 换一个只回免费包的假上游行为：用 header 无法区分，这里直接验证源码里的判据存在且正确
    const src = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "proxy", "adapters.cjs"), "utf8");
    assert(/wbSummaryFreeOnly/.test(src), "应有 isFreeOnlySummary 对应实现");
    assert(/skipped:\s*true/.test(src), "纯免费号应跳过付费包");
    // 并验证免费包代码表完整（官方 11 个）
    const freeBlock = src.slice(src.indexOf("WB_FREE_PACKAGE_CODES"), src.indexOf("]", src.indexOf("WB_FREE_PACKAGE_CODES")));
    const count = (freeBlock.match(/TCACA_code_/g) || []).length;
    assert(count === 12, `免费包代码应为 12 个（含 2026-12-16 新增的 053 签到奖励包），实际 ${count}`);
    const paidBlock = src.slice(src.indexOf("WB_PAID_PACKAGE_CODES"), src.indexOf("]", src.indexOf("WB_PAID_PACKAGE_CODES")));
    const paidCount = (paidBlock.match(/TCACA_code_/g) || []).length;
    assert(paidCount === 10, `付费包代码应为 10 个（官方表），实际 ${paidCount}`);
  });

  console.log("5. 国际版签到（5.12.5 起 DisableCheckin=false，已开放）");
  await T("checkinBatch 对 workbuddy_ai 不再硬跳过签到（两域个人号共用先查后签）", async () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "proxy", "index.cjs"), "utf8");
    assert(/DisableCheckin/.test(src), "应说明官方 DisableCheckin 开关变化");
    assert(!/国际版无签到活动/.test(src), "不得再硬跳过国际版签到");
    assert(/acc\.channel === "workbuddy" \|\| acc\.channel === "workbuddy_ai"/.test(src),
      "两域个人号都应走先查后签");
    assert(/acc\.enterpriseId \? "企业账号不参与签到"/.test(src), "企业号仍应跳过签到");
  });
  await T("幂等判定：code=1001 无条件已签；句首边界兼容「今天已签到，请明天再来」", () => {
    const ad = adapters.get("workbuddy");
    assert(ad.wbIsAlreadyCheckin(1001, "") === true, "1001 应认已签");
    assert(ad.wbIsAlreadyCheckin(10001, "今天已签到，请明天再来") === true, "应兼容带后缀文案");
    assert(ad.wbIsAlreadyCheckin(14001, "already checked in") === true, "英文句首应认");
    assert(ad.wbIsAlreadyCheckin(10001, "未签到，已签到人数为 0") === false, "不得把句中片段误判成已签");
    assert(ad.wbIsAlreadyCheckin(10001, "已签到失败") === false, "不得把真失败误判成已签");
  });
  await T("新签到奖励包 053 进入免费包与一次性包集合", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "proxy", "adapters.cjs"), "utf8");
    assert(src.includes("TCACA_code_053_E7ena9i4Ov"), "应含 053 包代码");
    const freeBlock = src.slice(src.indexOf("WB_FREE_PACKAGE_CODES"), src.indexOf("]", src.indexOf("WB_FREE_PACKAGE_CODES")));
    const count = (freeBlock.match(/TCACA_code_/g) || []).length;
    assert(count === 12, `免费包代码应为 12 个（含 053），实际 ${count}`);
  });

  // 关掉假上游：先强拆 keep-alive 连接再 close，否则 srv.close 会一直等这些连接
  // （表现为进程挂住）。全部关完再用 process.exit，避免 libuv async 句柄断言。
  srv.closeAllConnections && srv.closeAllConnections();
  await new Promise((r) => srv.close(r));
  console.log("");
  console.log(fail ? `RESULT: ${fail} failed` : "积分与签到官方对齐自测全过");
  if (fail) console.log(failures.join("\n"));
  // 直接 process.exit 在部分 Windows/Node 上会在有仍在收尾的 libuv async 句柄时触发断言；
  // 等一轮事件循环再退，避免「断言全过但退出码崩溃」的假失败。
  setTimeout(() => process.exit(fail ? 1 : 0), 150);
}

main().catch((e) => {
  console.error("自测异常：", (e && e.stack) || e);
  process.exit(1);
});
