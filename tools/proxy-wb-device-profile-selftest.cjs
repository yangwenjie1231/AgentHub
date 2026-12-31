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
// WorkBuddy 设备画像自测（2026-12-31 新增，用户可自行覆盖）。
//
// 依据 yreidev/workbuddy2api-panel 的 internal/upstream/device_profile.go：
// 按账号稳定派生一台连贯的客户端软硬件画像，并让 X-Client-Platform / X-Stainless-OS|Arch
// 同源（windows ↔ Windows/x64，macos ↔ MacOS/arm64）。本 fork 落成可在
// headers.json 的 <channel>.deviceProfile 里覆盖（platform / platformVersion /
// deviceName / machineId / deviceId）。
//
// 用法：node tools/proxy-wb-device-profile-selftest.cjs
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-device-profile-"));
if (!process.env.AGENTHUB_DATA_DIR) process.env.AGENTHUB_DATA_DIR = path.join(tmp, "data");
process.env.AGENT_SKILLS_HOME = path.join(tmp, "skills");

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
  const D = rules.DEFAULTS["headers.json"];
  const profileOf = adapters.wbDeviceProfileFor;
  const DISCOVERY_SRC = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "proxy", "discovery.cjs"), "utf8");

  console.log("1. 默认设备画像（Windows，按账号 uid 稳定派生）");
  await T("两域都带 deviceProfile 缺省对象，且不在 FORCE_IDENTITY_FIELDS 里（用户可改）", () => {
    assert(D.workbuddy.deviceProfile && typeof D.workbuddy.deviceProfile === "object", "CN 缺 deviceProfile 默认");
    assert(D.workbuddy_ai.deviceProfile && typeof D.workbuddy_ai.deviceProfile === "object", "AI 缺 deviceProfile 默认");
    const src = fs.readFileSync(path.join(__dirname, "..", "electron", "backend", "proxy", "rules.cjs"), "utf8");
    const blk = src.slice(src.indexOf("FORCE_IDENTITY_FIELDS"), src.indexOf("];", src.indexOf("FORCE_IDENTITY_FIELDS")));
    assert(!/deviceProfile/.test(blk), "deviceProfile 不应被强制覆盖（要留给用户改）");
  });
  await T("默认 windows：platform=windows / os=Windows / arch=x64 / version=11", () => {
    const p = profileOf(D.workbuddy_ai, { uid: "u-dp-1" });
    assert(p.platform === "windows" && p.os === "Windows" && p.arch === "x64", "默认画像不对: " + JSON.stringify(p));
    assert(p.platformVersion === "11" && p.clientPlatformVersion === "windows/11", "默认版本不对");
    assert(/^DESKTOP-[0-9A-Z]{7}$/.test(p.deviceName), "默认设备名应为 DESKTOP-XXXXXXX: " + p.deviceName);
  });
  await T("同一账号派生恒定；不同账号设备名分散", () => {
    const a1 = profileOf(D.workbuddy_ai, { uid: "u-dp-1" });
    const a2 = profileOf(D.workbuddy_ai, { uid: "u-dp-1" });
    const b = profileOf(D.workbuddy_ai, { uid: "u-dp-2" });
    assert(a1.deviceName === a2.deviceName, "同账号设备名应稳定");
    assert(a1.deviceName !== b.deviceName, "不同账号设备名应不同");
  });
  await T("对话头默认与画像同源（x-client-platform / x-stainless-os|arch）", () => {
    const h = adapters.get("workbuddy_ai").headers({ uid: "u-dp-3", channel: "workbuddy_ai" }, { token: "tk" });
    assert(h["x-client-platform"] === "windows", "x-client-platform: " + h["x-client-platform"]);
    assert(h["x-stainless-os"] === "Windows", "x-stainless-os: " + h["x-stainless-os"]);
    assert(h["x-stainless-arch"] === "x64", "x-stainless-arch: " + h["x-stainless-arch"]);
    // 同账号 machine-id 稳定；不同账号不同
    const h2 = adapters.get("workbuddy_ai").headers({ uid: "u-dp-4", channel: "workbuddy_ai" }, { token: "tk" });
    assert(h["x-machine-id"] && h["x-machine-id"] === adapters.get("workbuddy_ai").headers({ uid: "u-dp-3", channel: "workbuddy_ai" }, { token: "tk" })["x-machine-id"], "machine-id 应稳定");
    assert(h["x-machine-id"] !== h2["x-machine-id"], "不同账号 machine-id 应不同");
  });

  console.log("2. 用户覆盖 deviceProfile（macos 画像）");
  const cfgPath = path.join(rules.rulesDir(), "headers.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.workbuddy_ai.deviceProfile = {
    platform: "macos", platformVersion: "15.6", deviceName: "My-MBP-001",
    machineId: "machine-override-xyz", deviceId: "11111111-1111-4111-8111-111111111111",
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  rules.reload("headers.json");

  await T("覆盖后：platform=macos → x-client-platform=macos / x-stainless-os=MacOS / arch=arm64", () => {
    const h = adapters.get("workbuddy_ai").headers({ uid: "u-dp-5", channel: "workbuddy_ai" }, { token: "tk" });
    assert(h["x-client-platform"] === "macos", "x-client-platform: " + h["x-client-platform"]);
    assert(h["x-stainless-os"] === "MacOS", "x-stainless-os: " + h["x-stainless-os"]);
    assert(h["x-stainless-arch"] === "arm64", "x-stainless-arch: " + h["x-stainless-arch"]);
    // 没被要求改的字段保持原样
    assert(h["x-client-product"] === "workbuddy-ai", "x-client-product 不该被画像影响");
    assert(h["x-stainless-package-version"] === "7.39.0", "SDK 版本不该被画像影响");
  });
  await T("覆盖后：x-machine-id 用 machineId 覆盖值；其它账号/渠道不受影响", () => {
    const h = adapters.get("workbuddy_ai").headers({ uid: "u-dp-5", channel: "workbuddy_ai" }, { token: "tk" });
    assert(h["x-machine-id"] === "machine-override-xyz", "x-machine-id 应为覆盖值: " + h["x-machine-id"]);
    const hCn = adapters.get("workbuddy").headers({ uid: "u-dp-5", channel: "workbuddy" }, { token: "tk" });
    assert(hCn["x-client-platform"] === "windows" && hCn["x-stainless-os"] === "Windows", "国内版未被改，应仍 windows");
  });
  await T("登录设备头走同一画像：X-Device-Name / X-Device-Id / X-Client-Platform-Version", () => {
    assert(/wbDeviceProfileFor/.test(DISCOVERY_SRC), "wbLoginDeviceHeaders 应调用 wbDeviceProfileFor");
    assert(/x-client-platform-version/.test(DISCOVERY_SRC), "登录设备头应带 x-client-platform-version");
    assert(/profile\.deviceId \|\| derivedId/.test(DISCOVERY_SRC), "X-Device-Id 应支持覆盖值");
    // profile 自身也带 deviceId 覆盖
    const p = profileOf(rules.get("headers.json").workbuddy_ai, { uid: "seed" });
    assert(p.deviceId === "11111111-1111-4111-8111-111111111111", "profile.deviceId 应为覆盖值");
    assert(p.deviceName === "My-MBP-001", "profile.deviceName 应为覆盖值");
    assert(p.clientPlatformVersion === "macos/15.6", "clientPlatformVersion: " + p.clientPlatformVersion);
  });
  await T("恢复默认配置后回到 windows 画像", () => {
    cfg.workbuddy_ai.deviceProfile = { platform: "", platformVersion: "", deviceName: "", machineId: "", deviceId: "" };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    rules.reload("headers.json");
    const h = adapters.get("workbuddy_ai").headers({ uid: "u-dp-5", channel: "workbuddy_ai" }, { token: "tk" });
    assert(h["x-client-platform"] === "windows" && h["x-stainless-os"] === "Windows", "恢复后应 windows");
  });

  console.log("");
  console.log(fail ? `RESULT: ${fail} failed` : "设备画像自测全过");
  if (fail) console.log(failures.join("\n"));
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("自测异常：", (e && e.stack) || e);
  process.exit(1);
});
