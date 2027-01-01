# AgentHub 独立维护分支（FORK 说明）

> 本文件是本仓库（`yangwenjie1231/AgentHub`）的维护说明。
> 上游是 [HUIdada1/AgentHub](https://github.com/HUIdada1/AgentHub)，原作者沐晖（HUIdada1）。
>
> **AI agent 请先读 [AGENTS.md](./AGENTS.md)**（入口索引 + 硬性约束），再回到本文查细节。

## 快速导航

| 我要… | 看这节 |
| --- | --- |
| 知道为什么回退、基线是哪个 commit | 一、二 |
| 推代码 / 看远程拓扑 | 三 |
| 知道本 fork 改了什么、移植了什么 | 四 |
| 定版本号 / 发版 | 五、六 |
| **确认能不能这么用（授权）** | **七（必读）** |
| 跟进上游（哪些能 cherry-pick、哪些必须 SKIP） | 八 |
| **修上游风控相关的问题** | **九** |
| 跑自测 / 看 CI | 十、十一 |
| 排坑 | 十二 |

---

## 一、为什么回退

上游在 **v1.83.0**（commit `fdb3e55`「refactor(pool): 反代网关停止维护，改造为号池管家」）中
**下线了「反代网关」板块**：

| 被下线的内容 | 说明 |
| --- | --- |
| 转发链路（`server` / `provider` / `ccswitch` / `remote` / `inflight`） | 归档到「废弃代码（禁止git提交推送）/」，并加入 `.gitignore` |
| API Keys、模型目录、用量统计、自定义提供商、生态接入 | 配置页只保留额度监控与凭证数据 |
| 网络代理（出口池） | 端口 / 路由 / 规则热加载 / 远程实例一并移除 |
| Docker 版与远程实例 | `gateway/` 目录整体删除 |
| 记忆中枢的「本机网关」档位 | v1.85.0（`a5d160e`）把模型来源收敛为「自定义供应商 + 内置降级档」 |

本分支的目的就是**保留一个可用、可自行维护的反代网关**，同时继续跟进上游其它模块的改进。

---

## 二、回退基线

| 项 | 值 |
| --- | --- |
| 基线 commit | `bbe8373`（`feat(billing): 接入 New API 站点价格源…`） |
| 对应上游版本 | **v1.82.2**（上游 tag `v1.82.2` = `f562916`，是 `bbe8373` 的父提交） |
| package.json 版本 | 已改为 `1.86.0`（本 fork 独立编排，见第五节） |
| 上游最新版本 | v1.85.0（`a5d160e`）——**已无反代网关**，不可直接合并 |

`bbe8373` 是**最后一个反代网关完整可用**的提交：它比 tag `v1.82.2` 多一个提交
（New API 价格源），且额外包含上游 `feat/gateway-docker` 分支上的全部 Docker 形态工作
（`70f8d69` 及其祖先 4 个提交，已是 `bbe8373` 的祖先，无需 cherry-pick）。

基线包含的网关能力：

- `electron/backend/proxy/` —— 43 个后端模块（server / provider / pool / credits / rules / adapters / netproxy / 各渠道适配器等）
- `src/views/proxy/` —— 16 个前端视图（总览 / API Keys / 模型目录 / 自定义提供商 / 网络代理 / 用量统计 / 渠道切换 / 日志等）
- `gateway/` —— Docker 形态完整实现（Dockerfile / docker-compose.yml / src）
- `.github/workflows/gateway-ci.yml` —— 网关 Docker 形态 CI（自测 + 镜像构建 + 容器冒烟）

---

## 三、分支与远程拓扑

采用 GitHub 标准 fork 布局：**origin = 自己的 fork，upstream = 上游**。

> 为什么不是「origin 仍指上游、另加一个 fork 远程」：那样 `git pull` 会把**上游的
> gateway-less main 拉进来**——恰好是要躲的东西。上游代码 `electron/backend/memory/layout.cjs`
> 的注释已明确按「origin（自己的 fork）+ upstream（上游）」这个拓扑设计：
> 「一个仓库常同时挂 origin（自己的 fork）与 upstream（上游）」。

```
origin    →  https://github.com/yangwenjie1231/AgentHub.git   （本 fork，推送目标）
upstream  →  https://github.com/HUIdada1/AgentHub.git          （上游，只读参考）
```

本地分支：

| 分支 | 指向 | 用途 |
| --- | --- | --- |
| `main` | 回退基线 + 本 fork 的维护提交 | **日常开发分支**，与 fork 的 `main` 一致，跟踪 `origin/main` |

已完成的初始化（实际执行过的命令）：

```bash
git remote rename origin upstream                      # 原 origin 其实指上游
git remote add origin https://github.com/yangwenjie1231/AgentHub.git
git checkout -B main feat/gateway-maintain             # 本地 main 移到回退线
git branch -D feat/gateway-maintain
git push origin main --force                           # 覆盖 fork 继承来的 main
git branch --set-upstream-to=origin/main main
```

> **为什么要 `--force`**：fork 从上游继承的 `main` 停在 `a5d160e`（v1.85.0，无网关），
> 而回退线 `bbe8373` 是它的祖先，所以是「回退」而非快进。推的是自己的 fork，
> 且 `a5d160e` 仍可经 `upstream/main` 取到，历史不会丢。

fork 仓库当前状态：

| 项 | 值 |
| --- | --- |
| 仓库 | https://github.com/yangwenjie1231/AgentHub |
| 可见性 | PUBLIC（GitHub 网络内的真 fork，parent = `HUIdada1/AgentHub`） |
| 默认分支 | `main` → 已指向本回退线 |
| 仓库描述 | 已标注「非官方 fork / 自行维护 / 非商业 / 同款授权」 |
| homepage | 指向上游仓库 |
| Issues / Wiki | 已开启 |

---

## 四、本 fork 已做的改动

与上游 v1.82.2 的差异，全部是「让 fork 能独立活着」所必需的改动，**不含功能删减**：

| 文件 | 改动 | 为什么必须改 |
| --- | --- | --- |
| `electron/backend/updater.cjs` | `GITHUB_REPO_URL` → 本 fork 仓库 | **最关键**：不改的话客户端会去上游查更新，把本 fork「更新」成没有反代网关的 v1.85.x，功能被静默抹掉 |
| `package.json` | `build.publish.owner` → `yangwenjie1231` | electron-updater 的更新源由 electron-builder 写入的 `app-update.yml` 决定，必须指向本 fork |
| `package.json` | `version` → `1.86.0` | 见第五节版本号规则 |
| `electron/backend/ipc.cjs` | 外链白名单同时放行本 fork 与上游 | 反馈入口指向本 fork；上游的致谢 / 授权链接仍需能打开 |
| `src/components/config/ConfigFeedbackSection.vue` | `REPO` → 本 fork | Issue 表单提交到本 fork 的 tracker |
| `tools/patch-release-notes.cjs` | `REPO` → 本 fork | 发版时写 Release body 到本 fork 的仓库 |
| `.github/workflows/release.yml` | 两处硬编码仓库 URL → 本 fork | tag 校验与 latest.yml 校验都指向本 fork |
| `tools/verify-project-regroup-e2e.cjs` | 断言放宽为「仓库族」 | 项目身份取自 `origin`，本 fork 的 origin 变了，钉死上游地址会误报失败 |
| `README.md` / `README.en.md` | 加 fork 声明；下载与 clone 链接指向本 fork | 避免用户从上游页面下到没有反代网关的版本 |
| `AGENTS.md` / `CLAUDE.md` | 新增（agent 入口索引；`CLAUDE.md` 是 `@AGENTS.md` 转发） | 让 AI agent 一进仓库就知道这是 fork、必读本文件、以及硬性约束（授权 / 不 merge 上游 / `SettingsTab` 雷区 / 改风控前先验方案新鲜度） |
| `FORK.md` | 新增 | 本文件 |

### 从上游移植的三个提交（已落地）

回退不是「停在旧版本不动」——上游在网关下线之后仍在改进计费与记忆中枢，
这些改动与网关正交，已经挑选移植过来：

| 上游 commit | 内容 | 与网关的关系 | 落地方式 |
| --- | --- | --- | --- |
| `58927fd` | 优化计费规则（新增 `billing_expr` 分层表达式解析、models.dev 预设解析、缓存读写价默认系数） | **零交集** —— 不碰任何网关文件，配置命名空间是 `billing.*`（网关在 `proxy.*`） | cherry-pick，零冲突 |
| `437afbd` | 模型与网关迁入全局设置，路由链独立成面板 | 相关但不冲突 —— 面板从记忆中枢搬到全局设置，**网关档保留**（只是默认序从第 2 位降到末位） | cherry-pick + 版本号冲突解 ours + **手工补 `models` 页签**（见下） |
| `a38940d` | 三套在线价格表同构卡片（官方倍率 / models.dev / 远程表），schema 9 → 10 | **零交集** —— 只动 `electron/preload.cjs` 的计费白名单段，网关 `proxy_*` 82 条完整保留 | cherry-pick，零冲突（须排在 `58927fd` 之后） |

移植后实测：`vue-tsc --noEmit` exit 0 · `vite build` exit 0 · 计费自测 65/0 ·
记忆供应商自测 66/0（基线 55/0）· `verify:memory` 26/0 · 网关闭包 145 文件完整 ·
代理命令表 8/0（82 条命令）· 网关自测 11/11。

> **`437afbd` 踩过的坑（务必知道）**：它依赖上游 `fdb3e55`（正是我们回滚掉的那个
> 网关下线提交）引入的 `src/types/index.ts` 改动 —— `SettingsTab` 联合类型加
> `"models"`、`SETTINGS_TABS` 加一个页签条目。cherry-pick **不会**把这两处带过来，
> 于是：编译期 9 条 TS 错误（`vue-tsc` 退出码 2）；即使绕过类型检查，设置弹窗
> **根本不渲染「模型与网关」页签**，整个面板静默不可达。
> 本 fork 已手工补齐（`src/types/index.ts` + `src/api/mock.ts`）。
> **后续若上游再动 `SettingsTab` 联合类型，需手工合并，不能直接 cherry-pick。**

**刻意没移植的**：`a5d160e`「网关档下线」—— 它正面删除记忆模型来源里的 `gateway` 档，
与本 fork 的前提直接矛盾。

---

### 刻意没改的

- `appId` / `productName` 保持 `com.huidada1.agenthub` / `AgentHub` —— 数据目录 `%APPDATA%\AgentHub`
  与上游连续，号池 / 记忆库 / 用量数据直接继承，不用迁移。
- 全部源文件的版权头与 `LICENSE` 原样保留 —— 见第七节。
- `electron/backend/proxy/` 与 `gateway/` —— 上游 v1.82.2 的代码，**一行未改**（移植三个提交
  也没碰它们），保证网关行为与上游 v1.82.2 完全一致。

---

## 五、版本号规则

**本 fork 的版本号与上游独立编排，不再跟随上游。**

- 基线是上游 `1.82.2`，但 **1.83 / 1.84 / 1.85 在上游代表的是「已砍掉反代网关」的版本**，
  在本 fork 语义里被占用会造成混淆。
- 因此本 fork 从 **`1.86.0`** 起编号（高于上游当前最高 1.85.0）。
  往后递增 `1.86.1` / `1.87.0` / …，**不回退、不复用上游已发布的号**。
- **不要用预发布号**（`1.86.0-beta.1` 这类）。原因：
  electron-builder 会把带预发布标识的版本发布成 GitHub **prerelease**，
  GitHub 不会把它标记为 Latest，于是 `releases/latest/download/latest.yml` 取不到，
  客户端的自动更新会永久失效。便携版的 `compareVersions` 与 electron-updater 的
  semver 比较对预发布号也不友好。

> 上游 tag 与本 fork tag 各自独立，互不占用。`release.yml` 的版本校验读的是本 fork 的 tag 列表。

---

## 六、发版流程

```bash
# 1. 改版本号（package.json），写更新说明
npm version 1.86.1 --no-git-tag-version
#    更新说明写到 build/release-notes.md 顶部（该文件同时是 Release body 与 latest.yml 的来源）

# 2. 本地校验（typecheck + 构建 + 记忆中枢自测）
npm ci
npm run build
npm run verify:memory

# 3. 提交并推送
git add -A && git commit -m "chore(release): v1.86.1 —— 说明"
git push origin main

# 4. 触发发版流水线（手动 dispatch，版本号留空即用 package.json 的 version）
gh workflow run release.yml --repo yangwenjie1231/AgentHub
```

发版前自查：

- [ ] `package.json` 的 `version` 已递增，且**严格高于**本 fork 仓库现有最高 tag
- [ ] `build/release-notes.md` 顶部有本次更新说明（客户端更新弹窗与 Release 页都读它）
- [ ] `npm run build` 通过（`vue-tsc` 类型门禁 + vite 打包）
- [ ] `npm run verify:memory` 通过
- [ ] `electron/backend/updater.cjs` 的 `GITHUB_REPO_URL` 与 `package.json` 的 `build.publish.owner` 都指向本 fork

---

## 七、授权与合规（必读）

上游的 `LICENSE` **不是纯 MIT**，而是「MIT + 附加使用条款」的复合授权：

- **MIT 部分**授予使用 / 复制 / 修改 / 合并 / 发布 / 分发 / 再许可 / 销售的权利，
  但以「保留版权声明与许可声明」为条件。
- **附加使用条款**（与 MIT 不可分割，只接受一部分即不得使用）限制：
  1. **禁止商业用途**；2. **禁止二次分发牟利**；3. 禁止批量账号运营；
  4. 禁止绕过计费与配额；5. 禁止攻击与干扰；6. 禁止违法用途；7. 商业用途需另获作者书面授权。

**本 fork 的合规基线（请严格遵守）**：

1. **非商业**：本 fork 及其构建产物不得用于任何商业目的，不得以本项目为载体牟利
   （不做付费镜像、不卖安装包、不挂广告、不做赞助分成、不承接商业交付）。
2. **保留署名**：`LICENSE` 与全部源文件的版权头**原样保留，不得删除**（源文件头明确写了
   「此注释为版权与授权声明，禁止删除」）。
3. **署名上游**：本 fork 的一切分发都应保留对 [HUIdada1/AgentHub](https://github.com/HUIdada1/AgentHub)
   与原作者沐晖的署名（本仓库 README 顶部已声明）。
4. **超出上述范围**（尤其是商业化、或作者就「直接搬运」另作限制的解读），
   需事先联系原作者取得书面授权。

> **第二层限制：源文件头的「直接搬运」条款。**
> 上游 437 个源文件（fork 中 455 个）顶部都带这段：
>
> ```
>  *  版权声明：本代码归沐晖所有。
>  *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
>  *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
>  *    此注释为版权与授权声明，禁止删除。
> ```
>
> 其中「禁止在未经本人授权的情况下**直接搬运**本代码（含复制、转载、用于商业项目）」
> 比 LICENSE 附加条款 2（只禁「牟利」型二次分发）**更严格**——它把复制/转载也列了进去，
> 没有附带「牟利」限定。
>
> **本 fork 的立场**：「直接搬运」指向的是**不署名、逐字照搬的原文转载**，
> 而非「保留全部版权声明与授权条款、注明出处、非商业的再分发」。
> 依据有三：① 文件头本身要求「禁止删除」版权声明——真要禁止署名式 fork 不会这么写；
> ② LICENSE 第三部分写明「如两者表述有出入，**以本文件为准**」，而 LICENSE 明确授予
> 「发布、分发」权；③ 附加条款 1/2 禁的是**商业用途**与**牟利型再分发**，
> 本 fork 两者都不涉及。
>
> **但作者的沉默不等于许可。** 时间线值得注意：
>
> | 时间 | 事件 |
> | --- | --- |
> | 2026-10-15 14:00 | `b468e84e` LICENSE 改为「MIT + 附加使用条款」复合授权 |
> | 2026-10-22 01:37 | `2b080de` 批量给源文件补版权头（8 → 453 个文件） |
> | 2026-10-22 14:55 | `fdb3e55` 下线反代网关 |
> | 2026-10-22 15:01 | 发布 v1.83.0 |
>
> 一天之内「先硬化授权 → 再给每个文件加头 → 再下线网关」，这在时序上**不能证明**文件头
> 就是针对这种恢复而设，但也意味着不能把作者的沉默当作默许。
>
> **建议（成本极低、未执行）**：向上游作者发一条**事实告知**（不是请求许可），
> 说明本 fork 的存在、基线 commit、非商业性质与保留全部声明的事实。
> 这能把唯一可争议的那一条从「单方判断」变成「已知情且未反对」。
> 上游留有 QQ 群 `110336924` 与 `SPONSOR.md` 的商务合作渠道；
> 本 fork 的「反馈与需求」入口也已指向其 issue 模板。**是否发、发什么，由维护者定。**

### 合规自查清单

| # | 要求 | 本 fork 现状 |
| --- | --- | --- |
| 1 | `LICENSE` 与上游**逐字节一致**（blob `453c6113`），不得改写、不得只保留 MIT 一半 | ✅ 未改动 |
| 2 | 全部源文件版权头**原样保留**（455 个文件） | ✅ 未改动 |
| 3 | 非商业：不做付费镜像 / 卖安装包 / 广告 / 赞助分成 / 商业交付 | ✅ 需持续自律 |
| 4 | 不标注为「纯 MIT」，不重新授权 | ✅ README 与仓库描述均写明「MIT + 附加使用条款」 |
| 5 | 不用于批量账号运营、不绕过上游计费与配额 | ✅ README「使用声明」与 LICENSE 原文已覆盖 |
| 6 | 沿用上游的风险免责声明 | ✅ README 顶部提示 + 「使用声明」第二节原文保留 |
| 7 | 声明非官方、无隶属与背书关系 | ✅ README 顶部 + 「本 fork 说明」+ 仓库描述 |
| 8 | 如实转述上游下线网关的**理由**，不歪曲为「上游错了」 | ✅ README 顶部按上游原意转述 |
| 9 | 指向上游官方版本入口（偏好官方构建的用户） | ✅ README「本 fork 说明」已给上游 Releases 链接 |

---

## 八、上游同步策略

上游仍在活跃开发（记忆中枢、计费）。本 fork 可以选择性跟进，但**不是 `git merge`**。

### 绝对不要合并 / cherry-pick 的提交

| commit | 为什么 |
| --- | --- |
| `fdb3e55` 反代网关停止维护，改造为号池管家 | 就是本次回退要躲开的提交，合并即等于重新下线网关 |
| `a5d160e` 网关档下线，模型来源收敛 | 把记忆中枢模型来源里的 `gateway` 档位删掉，与本 fork 的前提直接冲突 |
| `05b4b03` v1.83.0 发版 | 号池管家改造的版本号与发版说明 |

### 已移植的提交

`58927fd`（优化计费规则）、`437afbd`（模型与网关迁入全局设置）、
`a38940d`（三套在线价格表同构卡片）—— 三个都已落地并通过全部自测，
详见第四节「从上游移植的三个提交」。

### 判一个上游提交该不该 SKIP 的三条判据

命中**任意一条** → SKIP：

1. 提交是否删除 `models.sourceOrder` 里的 `"gateway"`？
2. 提交是否删除 `ConfigModelsSection.vue` 的网关档 UI？
3. 提交是否删除 `electron/preload.cjs` 的 `proxy_*` 白名单？

### 同步操作

```bash
git fetch upstream
git log --oneline upstream/main ^main          # 看上游比本 fork 多了什么
git cherry-pick <commit>                        # 单个提交，不做 merge
# 每次 cherry-pick 后必跑：npm run build && npm run verify:memory
```

**纪律**：不要把上游 `main` 合进来。上游 `main` 与本 fork 的差异不是「落后多少」，
而是**两个产品**——上游的 1.83+ 砍掉了网关，合进来等于自杀。

**另外两条移植纪律**：

- **`src/types/index.ts` 是雷区**。上游在 `fdb3e55` 里给 `SettingsTab` 加了 `"models"`，
  我们回滚后自己补回（见第四节）。上游后续若再动这个联合类型，需手工合并。
- **schema 迁移链必须逐级对齐**。本 fork 与上游同处 9 → 10 的迁移点（纯视图重建，
  不改表结构，无断层）。上游若再升 schema，迁移块是 `if (current < N)` 逐级追加，
  **本 fork 必须保持同样的逐级链**，否则跨版本数据库会跳过中间步骤。
  迁移只升不降：回退到旧代码时 `user_version` 不会自动降级（对本 fork 无害，
  视图结构兼容），但**不要在同一台机器上反复切换 schema 版本不同的构建**。

---

## 九、上游风控对策（本 fork 自行维护的部分）

上游把反代网关整个砍掉，意味着**风控适配这条线彻底没人跟了**——但上游（腾讯、
字节等）的风控策略仍在变。这是本 fork 最需要持续维护的部分，也是最容易过时的地方。

社区上报的两个 issue（#156 请求被拦截 / #157 额度耗尽后免费模型不可用）都属于这条线。

### 对策来源（都是**现行**实现，不是过时配方）

| 项目 | 最后提交 | 取了什么 |
| --- | --- | --- |
| [hawklithm/workbuddy2api](https://github.com/hawklithm/workbuddy2api) | 2026-10-23 | `desensitize.py` 的**词级零宽空格** + `PR #4` 的**harness 语义压缩** |
| [linguo2625469/workbuddy2api-panel](https://github.com/linguo2625469/workbuddy2api-panel) | 2026-10-21 | `pool/credit_floor*` 的**积分保底**与「免费模型不被连坐」 |
| [Ebony-Vinyl/dsh-our-free-model](https://github.com/Ebony-Vinyl/dsh-our-free-model) issue #544 / #568 / #570 / #603 | 2026-10-22 ~ 10-23 | **11128 判定语义的实测测绘**（12 组探针、三条指纹、双端点对照） |
| [deltrivx/AutoBuddy](https://github.com/deltrivx/AutoBuddy) `gateway/vendor/workbuddy_intl_daily.py` | 2026-10-23 | **国际版专用**的对话头族 / 活跃三端点 / 报告事件形状 |
| [FlapPearLabs/workbuddy-toolkit](https://github.com/FlapPearLabs/workbuddy-toolkit) `scripts/compat_monitor.py` | 2026-10-23 | **上游协议漂移监控**清单 + 官方更新接口的用法 |

> 核对过：这些仓库/issue 在 2026-10 仍在按真实拦截补词、补判据，代码在活跃路径上
> （不是 legacy 目录、不是关着的开关）。**不要**去抄 AgentHub 旧版那种
> 「5 条整句精确改写」的封闭枚举——那正是 issue #156 的根因。

### ⚠ 抄别人实现前，先确认「是不是同一个东西」

同类项目**普遍同时支持国内版与国际版**，两条产品线是**两套独立实现**，细节互不相同。
踩过的坑：AutoBuddy 的 `workbuddy_daily.py`（国内，`www.workbuddy.cn` /
`copilot.tencent.com`）与 `workbuddy_intl_daily.py`（国际，`www.workbuddy.ai`）
是两个文件——把国内版的做法套到国际版上是错的（一度以为它的活跃上报要送
「环境指纹对象」，其实国际版送的就是 `chat_request_send` 事件数组，与本 fork 一致）。

**规矩**：

1. 先按**产品线**定位到对应文件（国际版 = `workbuddy.ai` / `workbuddy_intl_*`），
   不要看仓库首页或文件名。
2. 登录态、账号体系、模型目录、错误码语义**两条线互不通用**
   （AutoBuddy 代码里明写「国际版 www.workbuddy.ai 与国内版 www.workbuddy.cn 的
   登录态互不通用」）。
3. 端点存活情况**按域分别探测**，不能跨域推断。本 fork 2026-10-23 的实测：
   `POST /report` 在两个域都 404，而 `POST /v2/report` 都活着；
   但 `/v2/billing/ide/trial` 404 而 `/billing/ide/trial` 活着——**v2 优先级并不一致**。
   故 `billingCall` 改成「遇 404/405 换下一候选」，而不是改顺序去猜。
4. 头部差异要**逐个字段**比。本 fork 对照官方抓包（`getmessaagefromai` 的
   `requests-2026-10-23.jsonl`）与 AutoBuddy 国际版实现后补了 `X-Private-Data`、
   `x-stainless-*` 全族、`b3`、`traceparent`、`acp-connection-id`。
5. 别人「特意不发」的头，往往是**实测出来的网关特征**——AutoBuddy 国际版明确注释
   「不再发 X-Session-ID —— 官方对话请求不带它，旧的恒定派生值本身是一处网关特征」。
   本 fork 仍保留 `x-machine-id` / `x-session-id`（2026-09 的 `bdadac1` 为防
   「设备指纹缺失/漂移」风控而加，且实测可用），但已知它与官方不一致——**改动前
   先实测**，不要盲从任一方。

### 11128 到底在查什么（按 2026-10-28 最新社区实测更新）

| 实测项 | 结论 |
| --- | --- |
| 检查范围 | **所有非 user 消息**：system 提示词 + 回传的 **assistant 历史** |
| 匹配语义 | 大小写不敏感的**逐字符精确子串 / n-gram 模板匹配**（不是长度规则） |
| 不查的位置 | `user` / `tool` / `reasoning_content` / `tool_call.arguments` |
| 长度因素 | 真实请求 1.86 MB / 728 条消息 / 39 tools 可通过；短请求也可被拦——**排除长度** |
| 双端点 | `copilot.tencent.com` 与 `www.workbuddy.ai` 均有同类渠道校验，但指纹规则可能分批上线 |
| 账号因素 | 同 body 换号仍 11128；最小 system + user 同凭据可 200 —— **不是封号** |

#### 2026-10-28：旧的「品牌词根因」结论被实测推翻

`dsh-auth-hub#1` 做了约 150 次对照实验：把 `DeepSeek Harness` 以
「原样 / 零宽 U+200B / 全小写 / 全大写 / 换行拆开 / 制表拆开 / 只留 DSH /
只留单词」分别发上去，**全部 HTTP 200**；而真实 system prompt 原样发必 400/11128。

真正的触发点是 DSH 运行时上下文里的**自指内容**，两句连读才命中：

```text
Tokens prefixed with @ are paths the user explicitly referenced.
Relative paths resolve from the workspace root; absolute paths identify files or
 directories on the host.
```

三个独立 issue（`dsh-xdpool#77/#79`、`workbuddy2api-hub#680`）都定位到这里：

| 变体 | 结果 |
| --- | --- |
| 最小失败前缀（111 字符，截到 `workspace root`） | **400 / 11128** |
| 截到 `workspace r`（少最后 3 字符） | 200 |
| 只保留任意单句 | 200 |
| `workspace root` → `workspace directory` | 200 |
| `prefixed with` → `starting with` | 200 |
| 右端追加 `directory` / `folder` / 句号 | **仍 400**（原子串仍完整存在） |

**关键教训**：只有改**子串内部**才能打破命中，右端加词、零宽拆品牌、换账号均无效。
本 fork 现在做两处语义等价改写：

- `Tokens prefixed with @ ...` → `Tokens starting with @ ...`
- `Relative paths resolve from the workspace root` →
  `Relative paths are resolved against the session directory`

品牌名 `DeepSeek Harness → DeepSeek-Harness` 仍保留为加固，但已知它**不是必要触发点**，
不得再把它当根因。

**关键推论**：`assistant` 历史同样被查。一旦某轮回复复述过指纹句，它进入上下文后
该会话之后每一轮都会挂。所以清洗必须覆盖 `system` / `developer` / `assistant`，
**不动 user / tool**。

### 已落地的两处修正

**① 内容审核脱敏（#156）** — `electron/backend/proxy/desensitize.cjs`

四层管线，**顺序即优先级**（`desensitizeTemplateText` 串起来，prune/compact 可关）：

| 层 | 做什么 | 依据 |
| --- | --- | --- |
| ① 自指指纹改写 | `@` 路径两句内部改写 + 旧身份/Web GUI/Main branch 规则 | #77/#79/#680 三方真实请求二分实测 |
| ② 运行时元数据裁剪 | `environment_context` 等 5 类成对标签整段换一句话；ToolSearch / Agent 工具清单 / MCP 三类尾部截断 | workbuddy2api `_prune_runtime_fragments` |
| ③ harness 语义压缩 | system + 长度 ≥1000 + Claude 标记命中 ≥2 → 换成行为契约摘要 | workbuddy2api `PR #4` |
| ④ 词级零宽空格 | `DoS` → `D\u200boS`，仅兜底安全术语误审；**不用于 DSH 渠道指纹** | workbuddy2api `desensitize.py` |

边界（改之前先读）：
- 指纹改写只处理 `system` / `developer` / `assistant`（上游实测检查范围）；
- **不动** `user` / `tool` 内容（真实用户输入和工具结果保持原样）；
- **不改** tools 的 `name`（参与 tool_call 配对）与 `parameters`（上游做 schema 校验）；
- 幂等：重复处理不叠加；`DeepSeek-Harness` 用占位符保护，不被 ZWSP 二次拆词。

**② 积分保底与免费模型不被连坐（#157）** — `pool.cjs` / `server.cjs`

根因是 402（积分不足）被当成**账号失效**：整号 `exhausted` 封到次日 04:00，且
`pickAccount` 见 `credits === 0` 直接跳过 —— 于是付费额度耗尽后，**不扣费的免费模型
也一起不可用**。

做法：402 是「模型级收费门槛」不是「账号失效」，按**该模型是否确认收费**分流：

| 场景 | 旧行为 | 新行为 |
| --- | --- | --- |
| 余额 0 + 免费/未知倍率模型 | 整号跳过（免费模型也废） | **照常可用** |
| 余额 0 + 确认收费模型（目录倍率 > 0） | 整号 exhausted 到次日 04:00 | 只摘这个模型（模型级冷却） |
| 余额 < `proxy.creditFloor` + 收费模型 | 照常扣 | **不接**，把余额留给免费模型 |
| 余额 < `proxy.creditFloor` + 免费模型 | — | 照常可用 |

`proxy.creditFloor` 默认 **0 = 关闭**（行为与引入前一致）。判「收费」只认目录
`catalog.json` 的 `rate > 0`；`rate = 0`（免费）与无倍率（未知）一律放行——
宁可撞一次 402 让模型级冷却兜住，也不要把未知模型一律判死。

### 11140（账号级风控）——2026-11-11 关键纠正：11128 与 11140 的 msg 一模一样

**先把两个码分清楚**——它们的 `msg` **完全相同**，都是 `request illegal`，只能靠 `code`
或 `displayMsg` 区分。这一条曾经导致本 fork 把**内容拦截误判成封号**：

```json
// 11128（内容/渠道拦截）：displayMsg 是「请求被拦截，请重新发送」
{"code":11128,"msg":"request illegal","requestId":"…",
 "displayMsg":{"en":"Request blocked. Please send it again","zh":"请求被拦截，请重新发送"}}

// 11140（账号级限制）：displayMsg 是「账号存在异常行为，已被限制使用」
{"code":11140,"msg":"request illegal",
 "displayMsg":{"zh":"账号存在异常行为，已被限制使用","en":"Your account has been restricted due to unusual activity"},
 "displayTips":{"zh":"系统检测到该账号存在异常使用行为，如需申诉请提交反馈"},
 "retry_policy":{"retry":false},"actions":["EDIT_INPUT","SUBMIT_FEEDBACK"]}
```

**旧实现的判据是 `/request illegal/i` 兜底** → 所有 11128 都被判成 `account_blocked`，
触发 2h 冷却 + 整渠道暂停，等于把「内容拦截」升级成「全渠道停发」。

#### ⚠ 还有一层：11140 这个 code 本身承载两种语义（2026-11-29 补）

不能只按 `code === 11140` 判封号——同一个码也可能是**模型级限流**：

```json
{"code":11140,"msg":"The model provider is rate-limiting requests."}   // 限流，不是封号
```

[misakano7545/workbuddy2api-panel 的 client.go](https://github.com/misakano7545/workbuddy2api-panel/blob/main/internal/upstream/client.go)
明确注释：「11140 **不能**按 code 判定：该 code 也承载模型级限流文案，那种场景必须保持
`ErrSoftRate`」。[yreidev 的 official-client.md](https://github.com/yreidev/workbuddy2api-panel/blob/main/docs/official-client.md)
同样写明「11140 按文案分两种：带 `request illegal` 的是账号被限制；其余形态是临时限流」。

现在的判据（`isWbAccountBlocked`）：

| 输入 | 判定 | 理由 |
| --- | --- | --- |
| 含「账号存在异常行为 / restricted due to unusual activity」 | **封号** | 11140 独有文案，11128 不会有 |
| 11140 码/数字 + `request illegal` | **封号** | 封号的完整形状 |
| 11140 + rate-limiting 文案 | **按限流**（通用 429） | 同一个码的另一种语义 |
| 裸 `{code:11140}` 无文案 | **交通用分类** | 无法区分，宁可少罚 |
| 只有 `request illegal`（无 11140） | **不判封号** | 那是 11128 的文案 |

#### 大请求轮换：11140 封号画像的主要诱因

[ithtelab/workbuddy-manager #387](https://github.com/ithtelab/workbuddy-manager/issues/387)
记录了 11-02 一次 **5 个号同时被封**：封禁前最后成功的请求是 **58.6 万~60.7 万 token**，
与 #384 的 **61~65 万 token 画像**吻合，现场还有 70 万 token 级请求在跑。
该项目的对策是 `large_request_bytes` + `large_request_cooldown`：**大请求不给同一个号连打**。

本仓库实测 4 个 AI 号最大请求 **70 万~89 万 token**，全部高于该画像 → 必须做这条。

| 旋钮 | 默认 | 作用 |
| --- | --- | --- |
| `proxy.largeRequestTokens` | `200000` | prompt 估算超此值视为大请求；`0` = 关闭 |
| `proxy.largeRequestCooldownMs` | `90000` | 发过大请求后，该账号×模型被短暂跳过（90s） |

语义刻意做得**最轻**：只做「短时间内跳过该账号×模型」，**不罚号、不改状态、不落库**——
大请求本身不是错误，只是不该反复落在同一个号上。到期自动失效，重启即清。

| 码 | 含义 | 与提问内容 | 换号有用吗 |
| --- | --- | --- | --- |
| `11128` | **内容审核/渠道资格**（指纹命中） | 有关 | 内容审核换号无用 |
| `11140` | **账号级风控** | **完全无关** | 换号短期"能用"，但会**加重连坐** |

11140 的判定事实（多方实测一致）：同 body 换账号立刻 200；同账号换任何 body 仍 403；
同账号的 `/v3/config` 目录端点与计费端点照常 200 —— 是「模型调用」这一面上的账号状态。

**「等它自己冷却」是错的**。官方报文自带 `retry_policy:{"retry":false}`，
社区有人用**官方客户端**停用 12 小时仍未恢复
（[腾讯云社区提问](https://developer.cloud.tencent.com/ask/2213521/answer/2954325)，App 5.9.3）。
社区把「当成可自行恢复的软冷却」明确记为 bug
（[workbuddy-manager #376](https://github.com/ithtelab/workbuddy-manager/issues/376)：
「账号一直在冷却里循环、看不出哪个号被封」）。**重登 / 申诉工单 / 注销重注册也解不开**
（[workbuddy2api-hub#659](https://github.com/ardeyouxipianyi/workbuddy2api-hub/issues/659)）。
故任何文案都不许再引导重登或「等倒计时」。

**处置红线：看到 11140 立即停手，不要换号继续打。** 同一设备/出口在短时间内把多个号打到
11140 会显著加重连坐（[#422](https://github.com/ardeyouxipianyi/workbuddy2api-hub/issues/422)
用户实测：一个任务里 7 个号全被封；[#629](https://github.com/ardeyouxipianyi/workbuddy2api-hub/issues/629)
「国际版全体阵亡」、[#641](https://github.com/ardeyouxipianyi/workbuddy2api-hub/issues/641)）。
[workbuddy2api-hub 的 CHANGELOG v1.7.14](https://github.com/ardeyouxipianyi/workbuddy2api-hub/blob/main/docs/CHANGELOG.md)
把这条写成了默认行为：不再跨号重试、限制期限持久化（`restrictedUntil`，2h）、
整池连坐暂停（窗口 900s 内 2 个号被限 → 整区暂停派发 1800s）。

#### 状态机：`restricted` 是独立状态，不随计时复活

这是与 `cooling` 的**本质区别**，也是对「等它冷却就好」这个误解的正面回答：

| 状态 | 触发 | 如何解除 |
| --- | --- | --- |
| `cooling` | 429 / 5xx / 404 等 | **计时到期自动回 `online`** |
| `restricted` | 11140 账号级限制 | **只有真实成功一次**（`noteSuccess`）或**手动解封** |

`effectiveStatus()` 里 `restricted` 直接短路，不进"到期复活"分支；`pickAccount` 不会选中它；
号池页显示「上游限制中」，且**不显示倒计时**（上游不给时间，显示数字等于骗人）。
手动解封入口：号池页「解除限制」按钮（`pool.releaseCool` 同时接受 `cooling` 与 `restricted`）。

#### 取证：11140 的原始报文必须留档

`noteError(id, message, { raw })` 把上游原文（≤4KB）存进 `meta.lastError.raw`。
必须这么做，因为 11128/11140 的 `msg` 相同，**中文转述无法证明到底是哪个码**
（实测吃过亏：一整批账号被拦，回头查库发现一条原文都没有，无法判断是封号还是内容拦截）。
冷却结束只把 `lastError` 标记 `archived` 并清空气泡，**raw 原文保留**。

#### 连坐暂停（`proxy.wbRestricted*` 旋钮）

| 旋钮 | 默认 | 作用 |
| --- | --- | --- |
| `proxy.wbRestrictedRotateMax` | `0` | 单请求内因 11140 允许换号的次数。**0 = 停手** |
| `proxy.wbRestrictedWaveWindowMs` | `900000` | 「一波」时间窗（15 分钟） |
| `proxy.wbRestrictedWaveMin` | `1` | 窗口内被拦账号数达此值 → 整池暂停。**1 = 拦下一个就全渠道停发** |
| `proxy.wbRestrictedHoldMs` | `1800000` | 整池暂停时长（30 分钟）；`0` = 关闭暂停 |

**「停手」的边界（重要，别改错）**：停手只作用于**当前渠道**——跳出该渠道的账号循环，
继续走备选渠道。换渠道是安全的：不同渠道 = 不同上游域/账号体系，11140 的连坐按
「设备 + 账号体系」判定，不会跨渠道传染。把停手实现成 `fatalErr` 会连带掐掉换渠道，
让用户在本可以换个渠道继续用的情况下直接看到失败——这点与 11128 的处理同款（`break` 而非 `fail`）。

代码落点：

- `pool.cjs`：`noteAccountRestricted()` / `channelRestricted()` / `clearRestrictedWave()`
  —— 波次计数与整池暂停状态机（内存态；账号本身的 2h 冷却已由 `coolAccount` 落库）；
- `server.cjs`：`accountBlockedStop()` 决定「这一下要不要停手」，`applyCool` 的
  `account_blocked` 分支记波次并触发暂停；选路处 `channelRestricted()` 命中即跳过该渠道，
  期间**一个上游请求都不发**；`noteChannelSuccess()` 成功一次即清暂停；
- 文案 `accountBlockedMessage()`：点明 11140 + 说明重登/工单解不开 + 暂停时带上剩余分钟数。

**行为变化（升级注意）**：旧版被拦后会**在同一个请求内换号继续试**，看起来「能用」；
新版默认停手，客户端会收到一条明确的 403。这是刻意的——同请求内连打正是连坐的放大器。
需要旧行为时把 `wbRestrictedRotateMax` 调大。

自测：`tools/proxy-wb-restricted-selftest.cjs`（9 项：停手 / 配额 / 一票暂停 / 零请求 /
恢复 / 开关 / 文案 / 默认阈值=1 / 换渠道不被误伤）+
`tools/proxy-wb-restricted-state-selftest.cjs`（11 项：11128 与 11140 判别 / restricted
不按计时复活 / 成功与手动解封 / 原始报文留档）+
`tools/proxy-official-align-selftest.cjs`（18 项：CLI 段用安装包内置版本 / clientProduct 与
clientPlatform 取值 / 请求体新字段 cache_retention 与 extra_vars / 11140 双判 / 大请求轮换）。

### 国际版每日签到：开关随官方版本翻转过，别凭端点存活推断

这条反复改过三次，记下**判断依据**而不是结论，免得以后再来一轮：

| 时间 | 结论 | 依据 |
| --- | --- | --- |
| 2026-09-17 | 国际版改道 trial（不签到） | 上游 issue #277「国际版没有签到体系」 |
| 2026-10-23 | 三件事都跑 | 端点存活（回 401 而非 404）——**这个推理是错的**，路由存在不代表官方客户端会调 |
| 2026-11-30 | 国际版不签到 | 5.12.4 的 `productFeatures.DisableCheckin = true` |
| 2026-12-16 | **国际版开放签到**（个人号） | 5.12.5 把 `DisableCheckin` 改成 `false`，社区真实国际版免费号实测 `daily-checkin` 到账 25 积分 |

现行口径（依据 yreidev/workbuddy2api-panel commit `c522623c`）：
两域个人号共用「先查 `checkin-activity-status` → 按 `active`/`today_checked_in` 决定签不签」流程；
**企业号不签到**；国际版 `UserGrowth` 仍为 `false`，成长任务/连登兑换仍跳过。
配套细节：幂等码 `code=1001` 无条件认已签，`10001/14001` 只认句首明确已签文案
（兼容「今天已签到，请明天再来」，防把「已签到失败」误判成功）；
积分回落 `credit || daily_credit + bonus_credit`；签到奖励包 `TCACA_code_053_E7ena9i4Ov`
已加入免费包与一次性包集合（否则逐包明细看不到签到到账）。

### 版本三件套：别把版本号写进测试，也别靠人肉记

官方更新接口（无需鉴权，`clientVersion.cjs` 已在用）：

```bash
curl 'https://www.workbuddy.ai/v2/update?platform=workbuddy-win32-x64-user&version=5.0.0'      # 国际版
curl 'https://copilot.tencent.com/v2/update?platform=workbuddy-win32-x64-user&version=5.0.0'   # 国内版
```

2026-12-30 实测：国际版 `5.13.4.47406245`、国内版 `5.13.2.46730741`；内置 CLI 两域都是
**`2.185.0`**（社区解包 + 官方对照）。国内 `5.14.1` 仍为灰度（更新接口只下发 5.13.2），**不跟灰度版**。
2026-12-24 时还是国际 `5.12.5.46571376` + CLI `2.181.0` / 国内 `5.13.2` + `2.185.0`。

#### ⚠ 铁律：UA 的 CLI 段必须用「安装包内置」版本，不能用 npm 最新版

npm 上 `@tencent-ai/codebuddy-code` 几乎每天发版（11-25 已到 2.187.0），**与桌面端不同步**。
只把 UA 里的 `CLI/<版本>` 换成 npm 新版本，会凑出**官方不可能产生的组合**
（例如 5.9.4 桌面端带 2.182.0 CLI）。本仓库曾犯此错——发 `5.9.4 + CLI 2.182.0`，
等于自报一个不存在的客户端。2026-11-29 已改为安装包内置的 `2.176.0`，
2026-12-24 进一步按域对齐为国际 `5.12.5 + CLI 2.181.0`、国内 `5.13.2 + CLI 2.185.0`。

升级时：桌面端版本取更新接口，CLI 版本取**安装包** `cli/product.json`，两者必须成对。

**教训**：仓库里曾把 `5.8.4 / 2.161.0` 写进**自测断言**，于是「上游换版本」变成「自测变红」，
逼人改测试而不是改配置。现在自测只校验**内部自洽**（UA/catalogUA/billingUA 必须与
`clientVersion`+`cliVersion` 同源），具体值由 `rules.DEFAULTS` 与
`tools/proxy-client-version-selftest.cjs` 的在线自检负责盯。

### 客户端身份头（5.11.x）：三个曾经发错的取值

依据 [yreidev/workbuddy2api-panel 的 official-client.md](https://github.com/yreidev/workbuddy2api-panel/blob/main/docs/official-client.md)
（**解包 macOS 安装包逐函数比对**，是目前最可靠的一份对照，不是抓包个例）：

| 头 | 官方规则 | 本仓库曾经的错值 |
| --- | --- | --- |
| `X-Client-Version` | 桌面端版本 | — |
| `X-Client-Platform` | `process.platform` 经 `normalizePlatform` 映射：`win32→windows`、`darwin→macos` | **`win32`**（原始值） |
| `X-Client-Product` | `product.json` 的 **applicationName**：国际 `workbuddy-ai`、国内 `WorkBuddy` | **`workbuddy`**（小写无后缀） |
| `X-Agent-Runtime` | `local-agent` | — |

前两个是**官方不会产生的组合**——发错等于自称一个不存在的客户端。取值现放在
`rules.cjs` 的 `clientProduct` / `clientPlatform`，并已加入 `FORCE_IDENTITY_FIELDS`
（否则旧磁盘配置里的错值会锁死，改代码不生效）。

### 请求体新字段（5.11.x 内置 CLI 2.176.0）

| 字段 | 官方行为 | 本仓库 |
| --- | --- | --- |
| `cache_retention` | 对未带该字段的官方模型请求自动补 `"long"`（`CODEBUDDY_DISABLE_PROMPT_CACHING_1H` 为真时 `"short"`） | 未带则补 `"long"`，保留显式值 |
| `extra_vars.harnessMetadata` | **JSON 字符串**，含 `schemaVersion:1`、`harnessVersion:<cli>`、`stepIndex`、`agent.depth:0` | 已补；`stepIndex` 按消息数推导（`max(0, msgs-2)`） |
| `extra_vars.initiator` | 5.13.x：末尾 `role:"user"` 写 `"user"`，其余非空角色（tool/assistant 等）写 `"agent"` | 已补（5.11.x 时是「非 user 不写」，5.13.x 已改） |

⚠ 实现这类字段时**不要用空 catch 吞异常**：本次 `harnessMetadata` 曾因作用域里没有
`const c`（ReferenceError）整体失效，被空 catch 藏了一整轮才发现。现在失败会记 warn 日志。

### 5.13.x 桌面端对齐（2026-12-26 对照 / 12-30 实测）

这一轮官方把对话请求的「会话链路 + 身份头 + 请求体 + 压缩」补了一整套，本地此前都没有：

| 项 | 官方规则（两域一致，除版本） | 本地落点 |
| --- | --- | --- |
| 国际版版本 | 桌面端 `5.13.4`、内置 CLI `2.185.0`（国内保持 `5.13.2` / `2.185.0`；`5.14.1` 灰度不跟） | `rules.cjs` |
| `X-Agent-Core` | 5.13.4 起**两域都发** `agent-cli`（旧版国际 2.181.0 不发） | `rules.cjs` `agentCore` |
| `X-Feature-Module` | 本地任务主对话固定 `local-task`（联网搜索不发） | `rules.cjs` `featureModule`（已入 FORCE） |
| `X-Auth-Method` / `X-Userinfo` | 对话带 `bearer`；Userinfo = Base64(JSON `{uin,[owner_uin],token_source:"bearer"}`) | `adapters.headers()` |
| `X-Root-Request-ID` | = `X-Conversation-Request-ID`（旧实现是 traceId，不等） | `wbConversationHeaders` |
| `baggage` | 8 段：`buddyId=,buddyName=,workbuddy.prompt_request_id,workbuddy.client_send_time,codebuddy.session_id,workbuddy.client_platform=pc,codebuddy.conversation_request_id,x-agent-intent=craft` | `wbBuildBaggage`（`clientSendTime` 由 server 轮次外生成） |
| 请求体 `contextWindowId` | `harnessMetadata` 内 UUIDv7，按账号+会话稳定派生（沙箱进程启动毫秒作时间前缀） | `wbContextWindowID` |
| 请求体 `interactionType` | 带 messages 时补 `"prompt"` | `rewriteBody` |
| `reasoning_summary` | `reasoning_effort` / `reasoningEffort` / `reasoning.effort` 字符串 或 `thinking.type="enabled"` → `"auto"`；disabled 不触发 | `rewriteBody` + `wbHasReasoningEffort` |
| 请求体 gzip | 两域 `RequestBodyGzip=true`：非空 POST gzipSync + `Content-Encoding: gzip`（无阈值）；415 或 400+11101 回退明文重试一次 | `chat()`；`WB2A_UPSTREAM_GZIP=0` / `c.requestGzip=false` 可关 |
| 登录设备头 | 5.13.4 起**国际版** `/auth/state` 也带 `X-Device-Id`/`X-Channel-Device-Id`/`X-Device-Name` | `discovery.wbLoginDeviceHeaders` |

**未跟的**（明确不是 5.13.x 稳定版行为或属于上游自己的可靠性功能）：5.14.1 灰度的
`X-IDE-Version`/`X-Product-Version` 首方后台头、`X-Client-Platform-Version`、`X-Action-Id`/`X-Session-Id`；
`X-Channel-Type` 仅 npm CLI 2.192.0（桌面端不发）；上游的 >2MiB 边缘重置探针、
`sessions/report|heartbeat|status` 待机保活与 Windows 设备画像。

⚠ gzip 会让本地假上游测试失效：任何 mock WorkBuddy `chat` 的自测必须在读 body 前按
`content-encoding: gzip` 解压（`proxy-wb-chat-e2e` / `proxy-wb-blocked` 已改）。

### 设备画像（可按渠道自定义，2026-12-31）

对齐上游 `device_profile.go` 的思路（按账号稳定、账号间分散、平台同源），本 fork 落成可覆盖配置。
打开 `%APPDATA%\AgentHub\proxy\rules\headers.json`（纯 Node 模式在 `AGENTHUB_DATA_DIR/proxy/rules/headers.json`），
找到 `workbuddy` 或 `workbuddy_ai` 下的 `deviceProfile`：

```json
"deviceProfile": { "platform": "windows", "platformVersion": "11", "deviceName": "",
                   "machineId": "", "deviceId": "" }
```

| 字段 | 含义 | 留空时 |
| --- | --- | --- |
| `platform` | `windows` 或 `macos` | 取 `clientPlatform`（默认 windows） |
| `platformVersion` | X-Client-Platform-Version 的版本段 | windows→`11`、macos→`15.6` |
| `deviceName` | 登录设备名（X-Device-Name 原文） | windows 按 uid 派生 `DESKTOP-XXXXXXX`；macos `MacBook Pro` |
| `machineId` | 覆盖 `X-Machine-ID` | 按 uid 派生（每账号稳定） |
| `deviceId` | 覆盖登录 `X-Device-Id`/`X-Channel-Device-Id` | 按本机 data 目录稳定派生 UUID v4 |

`platform` 决定三个头同源：`X-Client-Platform`、`X-Stainless-OS`（Windows/MacOS）、
`X-Stainless-Arch`（x64/arm64）；登录 `/auth/state` 的 `X-Device-Name` 也取这里的 `deviceName`，
并带上 `X-Client-Platform-Version`。该对象**不在** `FORCE_IDENTITY_FIELDS` 里（升级不会覆盖用户的设置）；
保存后规则文件有 watcher 热重载。注意只改了 platform 但没配套改 version 的话，默认值会随平台走。

自测：`tools/proxy-wb-device-profile-selftest.cjs`（默认 Windows 画像 / 同账号稳定 / 跨账号分散 /
macos 覆盖后三头同源 / machineId 覆盖 / 登录头接线）。

### 模型限流重置时间 & 目录刷新遇 12153 隔离（2027-01-01 跟上游 617cc24a / 043d8aa7）

**模型级限流（6004 等）**：`applyCool` 的 `model_rate` 分支直接采用上游明示的重置墙钟（`cls.resetMs`），
不再被软冷却上限截断提前放行；但对 **> 7 天**的极端异常重置值不采信，退回缺省 10 分钟兜底。
（`applyCool` 已导出供自测使用。）

**目录刷新遇 12153**：`makeWorkBuddy.fetchModels` 失败时把 12153 / `Offline user session not found` 的
`sessionDead:true` 信号透出；`index.cjs` 的 `proxy_models_sync` 改为最多轮换 5 个 online 账号，
遇 `sessionDead` 立即 `pool.coolAccount(cand.id, "relogin", …)` 隔离该账号并换下一个，
不再拿已吊销的刷新令牌反复拉目录。正常目录结果不误判 sessionDead。

自测：`tools/proxy-wb-catalog-12153-reset-selftest.cjs`（2h 重置按墙钟 / >7 天兜底 10min /
无时间缺省 10min / fetchModels 两路 401+12153 透出 sessionDead / 正常目录 ok / 轮换接线）。

### >2MiB 边缘重置与只读账单探针（2026-12-31 跟上游 large_payload_reset.go）

国内/国际边缘网关对**失效 token 的大请求**最多排空 2 MiB 就 TCP RST，表现为「无响应重置」而不是 401，
既有 401 刷新 / 换号 / 12153 逻辑都触发不了。上游做法（commit 0fe04276）：

- 判据：线上传输体（**gzip 后**，未开压缩时明文）**严格 > 2 MiB**；首字节前传输失败；
  底层 ECONNRESET / EPIPE / ECONNABORTED / EOF / socket hang up 等（`fetchStream` 现在把
  原始 error 存在 `e.cause`、错误码 `e.netCode`）
- 识别后发一次 **5s 超时的只读账单探针** `POST billingBase + /billing/meter/get-user-resource-summary`（空 JSON 体、
  同账号 Bearer/头），**不刷新令牌**
- 探针 **401** → 升格成标准上游 401（错误文案注明「>2MiB 请求在首字节前被边缘重置，只读探针确认」），
  交回 `attemptChat` 的 401 刷新 → 换号 → 12153 流程
- 探针非 401 / 网络失败 → 保留原错误并标 `e.largePayloadReset`；`classifyUpstream` 归为 **`slow`**
  （零冷却、不计渠道熔断），外层可换号/换渠道
- 落点：`adapters.cjs` 的 `wbIsLargeBodyEdgeReset` / `probeEdgeAuthRefusal` / `chat()` catch；
  `server.cjs` classifyUpstream；`httpJson` 支持 `opts.timeoutMs`（探针 5s）
- 自测：`tools/proxy-wb-large-payload-reset-selftest.cjs`（真 TCP RST 假上游：探测 401 升格 / 非 401 → slow /
  小请求不探针 / 正常 200 不误判）

### 会话上报 / 心跳 / 状态探测（2026-12-31 跟上游 session_presence.go）

官方 5.13.2+ 桌面端有会话生命期：登录后 `POST /v2/plugin/auth/sessions/report`（空体 + device-report
四头）、运行期 `POST /v2/plugin/auth/sessions/heartbeat`（空体，**不带**四头，读
`next_heartbeat_seconds` 夹 [10,3600]）、只读 `GET /v2/plugin/auth/sessions/status`。

本地落点：
- `adapters._wbSessionRequest` / `reportSession` / `heartbeatSession` / `checkSessionStatus`
  （UA axios/1.16.1 + X-Client-* + X-Domain + 有 X-Device-Token 才发；**绝不因这些接口刷新令牌**）
- 登录成功后 `discovery.saveWorkBuddyAccount` 两个返回点 fire-and-forget 调 `reportSession`
- `index.cjs`：`sessionHeartbeatTick` 每 60s 检查，仅 `status==="online"` 的 WorkBuddy 账号，
  按服务端 `intervalSeconds`（缺失/0 → 1800s）发，失败 5 分钟后重试；`boot`/`setRuntime` 启动、
  `stopTimers` 停止；timer 已 unref
- 自测：`tools/proxy-wb-session-presence-selftest.cjs`（report 四头 / heartbeat 不带四头 /
  next_heartbeat 夹逼 / status 解析 / 登录接线 / 调度挂接）

### 12153 会话吊销与短窗止损熔断门（2026-12-31 跟上游 session_dead_gate.go）

12153 与普通 401 不是一回事：它是「会话/刷新令牌已被上游吊销」（ErrSessionDead）。
旧实现任何 401 都会先尝试 refresh，失败后落 `relogin` 的「连续 3 次才判废」宽容路径——
对 12153 这是错的：旧 RT 已废，再刷只会白撞，还会被上游当成又一次掉号。

现行（`server.cjs` + `pool.cjs`）：

- `classifyUpstream` 见 `code=12153` 或正文 `12153` / `Offline user session not found` → `session_dead`
  （在普通 401 之前判）；`applyCool` 立刻 `pool.coolAccount(accId,"relogin",…)`，不等 3 次。
- `attemptChat` 遇到 12153 **不尝试 refresh**，原样上抛；WB `refreshToken` 拿到 12153 时返回
  `{ok:false, sessionDead:true, message}`，`attemptChat` 把 12153 信号带进错误。
- `pool.noteSessionDeadBurst(chan,uid,settings)`：同渠道 60s 内 2 个**不同**账号的新 12153
  → 该渠道暂停派发 2 分钟（激活期内不续期；同号不重复计数）；`sessionDeadHeld(chan)` 让后续
  请求在选号前直接 503、零上游调用；任意成功走 `noteChannelSuccess` → `clearSessionDeadWave` 提前解除。
  旋钮：`wbSessionDeadWindowMs` / `wbSessionDeadMin` / `wbSessionDeadHoldMs`（0 = 关）。
- 说明：Electron 网关没有「按账号分出口」的出口池，所以熔断 key 用 `channel`（≈上游的域）；
  另外熔断期内普通新请求在选号前就被挡，只有已在途的成功或单号探活才会触发「提前解除」。
- 自测：`tools/proxy-wb-session-dead-selftest.cjs`（分类 / 熔断门单元 / 真网关端到端）。


### 被 11128 拦住时怎么定位（排障指引）

先分清是**哪一条路径**——两者的 `msg` 不同，处理方式完全相反：

| 上游 `msg` | 含义 | 正确处理 |
| --- | --- | --- |
| `Illegal API invocation from an unapproved channel` | **渠道资格校验**（客户端指纹） | 属渠道级，换号照拦；如实报错 + 渠道短退避 |
| `first message is not system prompt` / `conversation id missing` | **请求形状关** | 补 system 首条 / 补齐会话头三件套 |

（`request illegal` 属 11140，见上一节——它**不是** 11128，别按内容审核处理。）

AgentHub 侧 `server.cjs` 的 `isChannelBlock()` 按 `code === 11128` 判渠道级、
`isClientGate()` 按正文文本判资格校验，两条都**不罚账号**（`applyCool` 无对应分支），
这一点是对的——内容审核换号确实无效。

定位是哪一条指纹（11128 内容审核路径），用 `listFingerprintHits`：

```bash
node -e "
const d = require('./electron/backend/proxy/desensitize.cjs');
const s = require('fs').readFileSync(process.argv[1], 'utf8');
console.log('命中指纹:', d.listFingerprintHits(s));
console.log('命中敏感词数:', d.countHits(s));
" <被拦的请求体或 system prompt 文本>
```

**一条都没命中却仍被拦**，说明是未列入的第四条指纹。按 #603 的探针法定位：
把 system 原文**二分**，只留一半发给上游，缩到最小触发片段；再把该片段从
`system` 挪到 `user` 验证（不拦即确认是非 user 消息的字面量检查）。
定位后往 `CLIENT_FINGERPRINTS` 加一行（**长的放前面**，见上面的顺序坑），
并往自测加一条用例。

### 「中性 system 重试」：明确不做（2026-11-11 决定）

`desensitize.cjs` 里曾有一句注释说「真正的结构性解法是命中 11128 时用中性系统提示词
重试一次（见 server.cjs 的 11128 处理）」——**那段实现从来没有存在过**，属于注释指向
不存在的功能。现在把决定写在这里，别再去找它：

- 中性 system 会丢掉客户端的身份约束（「你是编码助手」「必须用工具」），
  重试成功也可能答非所问；**悄悄降质比明确失败更糟**。
- 维护者选择**继续靠补表**：上游每改一次措辞就补一条。代价是漏网期，
  但行为可预期、不引入沉默的质量损失。
- 因此**不要**在 `server.cjs` 加这条重试。命中未收录指纹时的正确行为是：
  按渠道级拦截如实报错（`isChannelBlock` / `isClientGate` 已处理），
  排障时用 `listFingerprintHits` 定位后补表。

这条策略能成立，靠两条护栏（已进自测）：
① **未收录指纹时正文逐字节不变**——绝不因为「像指纹」就乱改用户内容；
② 未收录时 `listFingerprintHits` 返回空，已收录的则必须能定位出来——
前者说明「这是新指纹该补表」，后者防止排障时误判成新指纹而重复补。

### 维护这条线的纪律

1. **先看现行实现，别抄旧配方**。抄之前用 `git log -1 --format=%ci -- <path>` 确认
   那份代码最近还在改；超过半年没动、或在 legacy 目录里的，一律当**过时**处理。
2. **词表/判据要能持续加**。脱敏词表、`creditFloor` 与 `wbRestricted*` 都是数据驱动，
   补词/调旋钮比改逻辑安全。
3. **每次改完必跑**：`tools/proxy-wb-restricted-selftest.cjs`（11140 处置策略，7 项）+
   `tools/proxy-wb-blocked-selftest.cjs`（11140 识别与探活，9 项）+
   `tools/proxy-desensitize-selftest.cjs` + `tools/proxy-credit-floor-selftest.cjs`
   + 既有网关自测（已接入 CI）。
4. **不要在分类层写死单个渠道的业务码**。`server.cjs` 的注释已说明：4008 / 6004 /
   11102 是 trae / workbuddy / qoder **共用**的一族码，搬进单个渠道的 `classifyError`
   会改变其它渠道的分类结果。11140 走的是渠道私有扩展点（WB 专有），
   但**「要不要换号」的裁决在 server 层**（`accountBlockedStop`），不在分类层——
   渠道分类只说「这是什么错」，跨渠道的处置策略要在能看见全局的地方做。
5. **改 `CLIENT_FINGERPRINTS` 后必验顺序**。长指纹必须先落，否则短规则会把长规则的
   原文改花。自测第 11 组有条顺序回归用例，别删。
6. **不要扩大清洗范围到 user**。#603 实测 user / tool 不拦，洗了纯属白改用户正文与代码，
   还会打乱前缀缓存。要扩范围先拿探针数据说话。
7. **不要把版本号写进自测断言**。写死 → 上游换版本 = 自测变红 → 人被逼着改测试而不是
   改配置，这正是 `5.5.4` 拖了几个月的机制性原因。自测只校验**内部自洽**，
   版本真值交给 `clientVersion.cjs` 的在线自检（`proxy-client-version-selftest.cjs`）。
8. **文案是这条线的一部分**。上游的 `displayMsg` 在误导（旧「内容未通过安全审核」、
   11140 的「账号存在异常行为」），透传等于把用户送去改提问。每条错误文案都要能被用户
   执行：要么告诉他换号，要么告诉他还剩多久，**不要**告诉他去做一件不管用的事（重登）。

---

## 十、CI

| 工作流 | 触发 | 作用 |
| --- | --- | --- |
| `.github/workflows/gateway-ci.yml` | push / PR 命中 `gateway/**`、`electron/backend/**`、`tools/proxy-*.cjs` 等路径 | 网关 Docker 形态：**共享核心自测**（含脱敏、积分保底、11140 处置策略等）+ 镜像构建 + 容器冒烟（fail-closed、API 契约、备份端点、优雅停机） |
| `.github/workflows/release.yml` | 手动 `workflow_dispatch` | 版本校验 → typecheck+构建 → 打包发 Release → 校验 latest.yml |

上游没有「全量类型检查 + 记忆中枢自测」的常规 CI，只有发版流水线里带一道 `npm run build`。
若要加一条常驻 CI，建议如下（尚未添加，按需自取）：

```yaml
name: CI
on:
  push:
  pull_request:
jobs:
  check:
    runs-on: windows-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: npm }
      - run: npm ci
      - run: npm run build
      - run: npm run verify:memory
```

---

## 十一、本地自测怎么跑

### 网关自测（全部纯 Node）

```bash
# 逐个脚本跑，每个脚本给一个**全新**的沙箱目录
for t in proxy-crypto-envelope proxy-adapter-contract proxy-key-lww proxy-failover \
         proxy-modelscope proxy-credits-expiry proxy-cost-route proxy-empty-pool-route \
         proxy-alias-priority proxy-pool-providers proxy-upstream-fallback proxy-weaknet proxy-rate-retry proxy-access-denied proxy-relay-mode \
         proxy-stats-rename proxy-channels proxy-agents-switch proxy-command-table \
         proxy-desensitize proxy-credit-floor \
         proxy-client-version proxy-rules-identity-sync \
         proxy-incognito proxy-official-align \
         proxy-official-align-1216 proxy-official-align-1230 \
         proxy-wb-credits-align proxy-checkin-auto \
         proxy-wb-restricted proxy-wb-restricted-state proxy-wb-blocked \
         proxy-wb-appeal proxy-wb-chat-e2e proxy-workbuddy-activity \
         proxy-wb-conversation-ids proxy-wb-session-dead proxy-wb-device-profile \
         proxy-wb-session-presence proxy-wb-large-payload-reset \
         proxy-wb-catalog-12153-reset; do
  d=$(mktemp -d); s=$(mktemp -d)
  AGENTHUB_DATA_DIR="$d" AGENT_SKILLS_HOME="$s" node "tools/$t-selftest.cjs" || echo "FAILED: $t"
done
```

> ⚠️ **每个脚本必须用独立的 `AGENTHUB_DATA_DIR` / `AGENT_SKILLS_HOME`。**
> 共用一个目录会串味：前一个脚本把某渠道的 `costTier` 写进同一个库，
> 后一个脚本就会在「未标注渠道 costTier 为空串」这类断言上假失败。
> 上游 `gateway-ci.yml` 的 `run_sbx()` 就是每个脚本 `mktemp -d` 一次——
> 本地照抄这个约定，否则会得到一堆假红。
>
> ⚠️ `proxy-wb-chat-e2e` / `proxy-workbuddy-activity` 会往**家目录**写临时定位文件
> （`.Dosage_sync.location`）。沙箱环境里需要把 `USERPROFILE` 指到可写目录，
> 否则报 `EPERM ... .Dosage_sync.location`（与被测逻辑无关）。
>
> ⚠️ `rules.init()` 会起 chokidar watcher 盯 rules 目录，事件循环因此永不空转。
> 相关自测结束时必须**显式 `process.exit()`**，否则脚本跑完不返回、CI 表现为「挂死」。

另有依赖闭包断言（防止 Dockerfile 的 COPY 清单与真实闭包漂移）：

```bash
node tools/gateway-closure-check.cjs      # 期望：闭包完整（当前 148 个文件）
```

### 其余自测

```bash
npm ci
npm run build          # vue-tsc 类型门禁 + vite 打包
npm run verify:memory  # 记忆中枢纯代码验证
```

> `tools/verify-project-regroup-e2e.cjs` 需要本机存在真实台账
> （`~/AgentHub/memory/projects/_index.json`），没有就会跳过；它是手动脚本，不在
> `npm run verify:memory` 里。

### 回退基线与移植后的实测结果

回退基线 `bbe8373` 上的网关自测**全部通过**（11/11，闭包断言通过）：
适配器契约 18 渠道、渠道自测 56 项、故障转移全场景、成本档路由 30 项、
空池路由 31 项、加密信封 18 项、Key LWW 17 项、ModelScope 31 项等。

移植三个上游提交后（当前 `main`）复测，**全部仍然通过、无回归**：
`vue-tsc --noEmit` exit 0 · `vite build` exit 0 · 计费自测 65/0 ·
记忆供应商自测 66/0 · `verify:memory` 26/0 · 网关闭包 145 文件完整 ·
代理命令表 8/0（82 条命令）· 网关自测 11/11。

网关完整性复核（移植后）：`electron/backend/proxy/` 43 个模块 ·
`src/views/proxy/` 16 个视图 · `gateway/` Docker 形态完整 ·
`DEFAULT_SOURCE_ORDER = ["custom", "degrade", "gateway"]`（**网关档仍在**）·
preload 白名单 82 条 `proxy_*` 命令完整。

---

## 十二、已知坑

0. **`src/types/index.ts` 的 `SettingsTab`**（移植上游提交时的头号坑）。
   上游 `437afbd` 依赖 `fdb3e55` 引入的 `"models"` 页签，cherry-pick 不会带过来 →
   9 条 TS 错误 + 设置弹窗不渲染「模型与网关」页签（面板静默不可达）。
   本 fork 已手工补齐；上游后续若再动这个联合类型，**必须手工合并**。
1. **自动更新源**（最要命）。改了 `updater.cjs` 的 `GITHUB_REPO_URL` 但忘了改
   `package.json` 的 `build.publish.owner`，或反之——`app-update.yml` 与便携版的
   `latest.yml` 直链是两条独立路径，**两处都要改**。
2. **便携版更新**：`updater.cjs` 的 `LATEST_YML_URL` 走
   `releases/latest/download/latest.yml`。GitHub 对 prerelease 不标 Latest，
   所以版本号不能用预发布格式（见第五节）。
3. **`appId` 未改**：本 fork 与上游共用 `%APPDATA%\AgentHub` 与同一套安装目录/卸载注册项。
   同机装了上游版再装本 fork 会互相覆盖——数据是连续的，但一次只能留一个。
4. **`docs/` 在 `.gitignore` 里**：上游把内部文档排除在仓库外。要在本 fork 里提交文档，
   需先调整 `.gitignore`。
5. **`废弃代码（禁止git提交推送）/` 也在 `.gitignore` 里**：那是上游下线网关时的归档目录，
   本 fork 用不到；回退后该目录在本仓库中并不存在。
6. **记忆中枢项目卡的 slug 跟着 `origin` 走**：项目身份取自 `git remote get-url origin`，
   origin 换成本 fork 后，`huidada1--agenthub` 会变成 `yangwenjie1231--agenthub`，
   旧卡片不会被合并而是新增一张。`verify-project-regroup-e2e.cjs` 的断言已放宽。
7. **不要 `git merge upstream/main`**，理由见第八节。

---

## 十三、致谢与许可

- 上游项目：[HUIdada1/AgentHub](https://github.com/HUIdada1/AgentHub) —— 作者 沐晖（HUIdada1）
- 本 fork 保留原仓库全部版权声明与 `LICENSE`（MIT + 附加使用条款）
- 上游赞助与合作渠道见原仓库 `SPONSOR.md`
