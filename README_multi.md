# DNSHE 免费域名自动续期工具 — 多账号版

> 单账号版说明见 [README.md](README.md)。本文档对应 `worker_multi.js`，支持在**一个 Worker 中依次续期多个 DNSHE 账户**。

基于 DNSHE 免费域名 API V2.0 的多账户自动续期方案。运行时自动检测已配置的账户数量，按账户 1 → 2 → 3 顺序串行执行：列出域名 → 读取到期时间 → 筛选 180 天免费窗口 → 提交续期 → 校验费用。

## 与单账号版的区别

| 项目 | 单账号版 (`worker.js`) | 多账号版 (`worker_multi.js`) |
| --- | --- | --- |
| 账户数量 | 1 个 | 多个，自动检测 |
| 凭据变量 | `key` / `secret` | `key` / `secret`、`key1` / `secret1`、`key2` / `secret2` … |
| 执行方式 | 单账户一次流程 | 逐账户串行执行全部流程 |
| 输出开头 | 直接列域名 | `执行时间` → `共有账户N个` → 逐账户 `账户N` |
| 网页 / KV / Cron | 相同 | 相同 |

## 账户变量规则

在 Worker 的「设置 > 变量和密钥」中按后缀数字成对添加 Secret：

| 账户显示 | 变量名 | 是否必需 |
| --- | --- | --- |
| 账户1 | `key` + `secret` | 必需（只有 1 个账户时只配这一对即可） |
| 账户2 | `key1` + `secret1` | 可选 |
| 账户3 | `key2` + `secret2` | 可选 |
| 账户4 | `key3` + `secret3` | 可选，以此类推 |

**检测规则**：
- 从无后缀开始逐号扫描，`keyN` 与 `secretN` **必须成对存在**才算一个有效账户。
- 遇到缺失的一对即停止扫描；只填一半（如只有 `key1`）会被忽略，且后续账户不再检测。
- 账户显示序号 = 后缀数字 + 1（账户1 = 无后缀）。
- 凭据为空（或仅空格）的账户不纳入统计。
- 账户值为非空但填写错误（如写错 key）仍会被识别为有效账户，执行时由服务端返回鉴权失败并在输出中提示。

> 变量名中的下划线必须正确（API Key 形如 `cfsd_...`），写成空格会导致鉴权失败。

## 部署步骤

1. 进入 Cloudflare 面板「Workers 和 Pages > KV」，创建一个 KV namespace（用于保存最近 12 次执行结果）。
2. 新建 Worker，把 `worker_multi.js` 全文粘贴到在线编辑器。
3. 「设置 > 变量和密钥」添加 Secret：`password`（网页登录密码），以及按上方规则添加各账户的 `key` / `secret` 对。
4. 「设置 > 绑定 > KV 命名空间」添加绑定，变量名填 `KV`，选择刚创建的 namespace。
5. Save and Deploy。
6. 访问 `https://<你的worker>.<子域>.workers.dev`，输入 `password` 登录。

> 建议为多账号版**单独绑定一个 KV namespace**；若与单账号版共用，两者的执行历史会混写。

## 使用

网页含两个按钮：

- **查询执行结果**：读取 KV 中最近 12 次记录，窗口底部分页 `< 1 /12 >`，默认显示最新一条；翻页时按钮在边界自动置灰。每条首行显示 `执行时间：YYYY/M/D HH:MM:SS`（精确到秒）。
- **手动续期**：运行一次多账户完整流程，通过 SSE 在下方框内逐行实时打印，完成后写入 KV。

### 输出示例（两个账户）

```
执行时间：2026/11/30 20:21:04
共有账户2个
账户1
当前共有域名：3个
**********.cc.cd ------ 到期时间：2027/11/27
******.cc.cd ------ 到期时间：2027/11/22
******.cc.cd ------ 到期时间：2028/3/6
当前符合条件域名:0个
账户2
当前共有域名：1个
*ppt**.cc.cd ------ 到期时间：2027/3/27
当前符合条件域名:0个
运行完成
```

域名进入 180 天窗口时会额外输出 `开始续期：域名` 与 `续期完成，续期后域名到期时间：YYYY/M/D`。

### 账户凭据填写错误的反馈

若 `key1` 等非空但填写错误，脚本仍会识别该账户，执行到该账户时由服务端拒绝，输出：

```
账户2
[失败] 列出子域名: Invalid API key (auth_invalid_credentials) API Key 或 Secret 无效
```

该失败**不会中断**其他账户：账户1 及后续账户照常执行，结尾仍输出 `运行完成`；结果写入 KV 后，「查询执行结果」状态栏会显示「（有失败项）」。

若 `key1` 完全留空，则账户2 不被识别，输出只有 `共有账户1个`，不出现账户2 的失败行。

## 配置定时自动续期

1. 进入 Worker 设置 → 触发器。
2. 找到「Cron 触发器」，点击添加 Cron 触发器。
3. 手动选择需要执行的周期（建议每月 1 日任一时间执行一次）。
4. 点击添加，完成定时任务配置。

> Cloudflare 的 Cron 表达式按 **UTC** 计算，面板显示的「下次运行」也是 UTC。北京时间 = UTC + 8。

## 安全说明

- 凭据只从 Worker Secret 读取，不写入页面、不进入版本库。
- 多账户串行执行，耗时随账户数线性增长；Cron 事件上限 15 分钟，账户过多时可能超时。
- 账户数受 Cloudflare Secret 数量上限约束（免费版约 50 个 Secret，即最多约 24 对账户 + `password`）。
- 若凭据曾以明文出现在聊天记录、截图或日志中，请到 API 管理页点击「重新生成」轮换密钥。
- `charged_amount` 由服务端调用后返回，无法事前预知；工具通过 180 天窗口筛选降低风险，但不提供绝对零扣费保证。

## 项目文件

| 文件 | 说明 |
| --- | --- |
| `worker_multi.js` | 多账号版 Cloudflare Workers 单文件，含登录网页、分页历史与手动续期 |
| `README.md` | 原版（单账号）说明文档，含 Python 版与单账号 Workers 版 |
| `dnshe_renew.py` | Python 脚本版，适用于本地与青龙面板 |

## 免责声明

本工具仅用于自动化管理你本人持有的 DNSHE 免费域名。续期结果、费用判定及域名状态以 DNSHE 服务端返回为准；请在正式依赖前先用网页手动运行验证。因 API 策略变更、密钥配置错误或网络环境导致的续期失败，由使用者自行承担相应风险。

---

# DNSHE Free Domain Auto-Renewal Tool — Multi-Account Edition

> For the single-account edition, see [README.md](README.md). This document covers `worker_multi.js`, which renews **multiple DNSHE accounts within one Worker**.

A multi-account automatic renewal solution based on the DNSHE Free Domain API V2.0. At runtime it detects the number of configured accounts and processes them in order (account 1 → 2 → 3): list domains → read expiration dates → filter by the 180-day free window → submit renewals → verify charges.

## Differences from the Single-Account Edition

| Item | Single-account (`worker.js`) | Multi-account (`worker_multi.js`) |
| --- | --- | --- |
| Accounts | 1 | Multiple, auto-detected |
| Credential variables | `key` / `secret` | `key` / `secret`, `key1` / `secret1`, `key2` / `secret2`, … |
| Execution | One flow | Full flow per account, sequentially |
| Output header | Starts with the domain list | `Execution time` → `N accounts found` → per-account `Account N` |
| Web page / KV / Cron | Same | Same |

## Account Variable Rules

Add Secrets in the Worker's "Settings > Variables and Secrets", paired by numeric suffix:

| Displayed account | Variables | Required |
| --- | --- | --- |
| Account 1 | `key` + `secret` | Required (with one account, only this pair is needed) |
| Account 2 | `key1` + `secret1` | Optional |
| Account 3 | `key2` + `secret2` | Optional |
| Account 4 | `key3` + `secret3` | Optional, and so on |

**Detection rules**:
- Scan from the unsuffixed pair upward; `keyN` and `secretN` must **both** exist to count as a valid account.
- Scanning stops at the first missing pair; a half-configured pair (e.g. only `key1`) is ignored and later accounts are not checked.
- The displayed account number = suffix + 1 (account 1 = no suffix).
- Accounts with empty (or whitespace-only) credentials are excluded.
- A non-empty but incorrect value (e.g. a wrong key) is still counted as valid; the server rejects it at runtime and the error appears in the output.

> The underscore in variable names must be correct (API Keys look like `cfsd_...`); typing a space instead causes authentication failure.

## Deployment

1. In the Cloudflare dashboard, go to "Workers & Pages > KV" and create a KV namespace (stores the last 12 execution results).
2. Create a new Worker and paste the entire contents of `worker_multi.js` into the online editor.
3. Under "Settings > Variables and Secrets", add `password` (web login password) and each account's `key` / `secret` pair per the rules above.
4. Under "Settings > Bindings > KV Namespace", add a binding with the variable name `KV`, selecting the namespace you just created.
5. Save and Deploy.
6. Visit `https://<your-worker>.<subdomain>.workers.dev` and log in with `password`.

> It is recommended to bind a **dedicated KV namespace** for the multi-account edition; sharing one with the single-account edition mixes both execution histories.

## Usage

The web page has two buttons:

- **View execution results**: reads the last 12 records from KV. The window has a pager `< 1 /12 >` at the bottom and shows the newest record by default; boundary buttons are greyed out. Each record's first line shows `执行时间：YYYY/M/D HH:MM:SS` ("Execution time: ...", precise to the second).
- **Manual renewal**: runs a full multi-account cycle, prints each line in real time via SSE in the box below, then writes the result to KV.

### Sample Output (Two Accounts)

```
执行时间：2026/11/30 20:21:04
共有账户2个
账户1
当前共有域名：3个
**********.cc.cd ------ 到期时间：2027/11/27
******.cc.cd ------ 到期时间：2027/11/22
******.cc.cd ------ 到期时间：2028/3/6
当前符合条件域名:0个
账户2
当前共有域名：1个
*ppt**.cc.cd ------ 到期时间：2027/3/27
当前符合条件域名:0个
运行完成
```

When a domain falls within the 180-day window, the output additionally includes `开始续期：域名` ("Starting renewal: <domain>") and `续期完成，续期后域名到期时间：YYYY/M/D` ("Renewal complete; new expiration date: YYYY/M/D").

### Feedback on an Incorrect Account Credential

If a non-empty value such as `key1` is wrong, the account is still detected. When that account runs, the server rejects it and the output shows:

```
账户2
[失败] 列出子域名: Invalid API key (auth_invalid_credentials) API Key 或 Secret 无效
```

This failure **does not interrupt** other accounts: account 1 and any later accounts continue, and `运行完成` ("Run complete") is still printed at the end. After the result is written to KV, the status line in "View execution results" shows "（有失败项）" ("has failed items").

If `key1` is left completely empty, account 2 is not detected; the output shows only `共有账户1个` ("1 account found") with no failure line for account 2.

## Configure Scheduled Auto-Renewal

1. Open the Worker settings and go to **Triggers**.
2. Locate **Cron Triggers** and click **Add Cron Trigger**.
3. Select the desired execution schedule (recommended: run once at any time on the 1st of each month).
4. Click **Add** to finish the scheduled task configuration.

> Cloudflare Cron expressions are evaluated in **UTC**, and the dashboard's "Next run" is also UTC. Beijing time = UTC + 8.

## Security Notes

- Credentials are read only from Worker Secrets — never embedded in the page or committed to the repository.
- Accounts run sequentially, so total duration grows linearly with the number of accounts; Cron events are capped at 15 minutes, so too many accounts may time out.
- The account count is limited by Cloudflare's Secret quota (about 50 Secrets on the free plan, i.e. roughly 24 account pairs plus `password`).
- If credentials have ever appeared in plain text in chat history, screenshots, or logs, go to the API management page and click "Regenerate" to rotate the key.
- `charged_amount` is returned by the server after the call and cannot be known in advance. The tool reduces risk by filtering to the 180-day window, but cannot guarantee absolutely zero charges.

## Project Files

| File | Description |
| --- | --- |
| `worker_multi.js` | Multi-account Cloudflare Workers single file, with login page, paged history, and manual renewal |
| `README.md` | Original (single-account) documentation, covering the Python and single-account Workers editions |
| `dnshe_renew.py` | Python script version, for local use and QingLong panel |

## Disclaimer

This tool is intended only for automating the management of DNSHE free domains that you personally own. Renewal results, charge determinations, and domain status are subject to what the DNSHE server returns. Verify with a manual web run before relying on it in production. The user assumes all risk for renewal failures caused by changes to API policies, misconfigured keys, or network conditions.
