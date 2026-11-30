# DNSHE 免费域名自动续期工具

基于 DNSHE 免费域名 API V2.0 的自动续期方案。在域名到期前 **180 天**的官方免费窗口内自动提交续期，避免免费域名过期失效，并以 `charged_amount = 0` 作为免费判据，异常扣费时明确告警。

提供三种运行形态，任选其一：

| 形态 | 文件 | 适用场景 |
| --- | --- | --- |
| Python 脚本 | `dnshe_renew.py` | 本地电脑、服务器、青龙面板定时任务 |
| Cloudflare Workers（单账号） | `worker.js` | 无服务器部署，带密码保护的网页手动续期 |
| Cloudflare Workers（多账号） | `worker_multi.js` | 一个 Worker 中依次续期多个账户，详见[多账号版说明文档](README_multi.md) |

## 项目目的

DNSHE 免费域名需要主动续期，遗忘会导致域名过期。

统一执行流程：**列出域名 → 读取到期时间 → 筛选 180 天窗口 → 提取域名 ID → 提交免费续期 → 校验费用**。

## 通用前置条件

- 在 [DNSHE 用户中心](https://my.dnshe.com/index.php?m=domain_hub&view=api) 创建 API 密钥，取得 API Key 与 Secret。**API Key 中的下划线必须正确输入**，写成空格会导致鉴权失败。
- 凭据仅从环境变量（脚本版）或 Workers Secret（云函数版）读取，不会写入仓库文件。

## 运行方式一：Python 脚本

**依赖**：Python 3.x，零第三方依赖（仅使用标准库 `urllib` / `json` / `argparse` 等），无需 `pip install`。

### 1. 配置环境变量

变量名固定为小写 `key` 和 `secret`：

```bash
# Linux / macOS
export key="cfsd_..."
export secret="..."
```

```powershell
# Windows PowerShell
$env:key = "cfsd_..."
$env:secret = "..."
```

### 2. 运行

```bash
python dnshe_renew.py                    # 默认：列出全部域名 → 筛选到期窗口 → 自动续期
python dnshe_renew.py --list             # 仅列出域名，不提交任何续期请求
python dnshe_renew.py --subdomain xxx    # 仅处理指定域名（子串匹配）
python dnshe_renew.py --window-days 90   # 自定义续期窗口天数（默认 180）
```

### 3. 青龙面板部署

1. 在「环境变量」中添加 `key` 与 `secret`，变量值直接粘贴原始字符串，**不要加引号**。
2. 新建脚本任务，把 `dnshe_renew.py` 上传到脚本目录（可重命名为 `dnshe.py`）。
3. 运行命令按面板实际格式填写，例如：

```bash
python dnshe_renew.py
```

### 4. 输出示例

```
当前共有域名：3个
**********.cc.cd ------ 到期时间：2027/11/27
******.cc.cd ------ 到期时间：2027/11/22
******.cc.cd ------ 到期时间：2028/3/6
当前符合条件域名:0个
运行完成
```

> 域名接近到期时，符合条件项会输出 `开始续期：域名` 与 `续期完成，续期后域名到期时间：YYYY/M/D`。

## 运行方式二：Cloudflare Workers

提供带密码登录的网页界面，含两个按钮：查看最近一次执行结果、手动续期（实时流式打印）。

### 1. 创建 KV 命名空间

进入 Cloudflare 面板「Workers 和 Pages > KV」，创建一个 KV namespace，用于保存最近一次执行结果。

### 2. 部署 Worker

1. 新建 Worker，把 `worker.js` 全文粘贴到在线编辑器。
2. 「设置 > 变量和密钥」添加三个 Secret：

   | 名称 | 值 |
   | --- | --- |
   | `key` | DNSHE API Key（下划线必须正确） |
   | `secret` | DNSHE API Secret |
   | `password` | 网页登录密码 |

3. 「设置 > 绑定 > KV 命名空间」添加绑定，变量名填 `KV`，选择刚创建的 namespace。
4. Save and Deploy。

### 3. 使用

访问 `https://<你的worker>.<子域>.workers.dev`，输入 `password` 登录：

- **查看最近一次执行结果**：读取 KV 中的最近记录，输出首行显示 `执行时间：YYYY/M/D HH:MM:SS`（精确到秒；该行只在查看时生成，手动续期过程不输出）。
- **手动续期**：运行一次完整流程，通过 SSE 在下方框内逐行实时打印，完成后写入 KV。

### 4. 配置定时自动续期

1. 进入 Worker 设置 → 触发器。
2. 找到「Cron 触发器」，点击添加 Cron 触发器。
3. 手动选择需要执行的周期（建议每月 1 日任一时间执行一次）。
4. 点击添加，完成定时任务配置。

## 安全说明

- 凭据只从环境变量 / Worker Secret 读取，不落盘、不写入页面、不进入版本库。
- Python 版默认运行即提交续期请求；只读检查请使用 `--list`。
- 环境变量名 `key` / `secret` 较为通用，若多个项目共用同一 shell，请注意隔离。
- 若凭据曾以明文形式出现在聊天记录、截图或日志中，请到 API 管理页点击「重新生成」轮换密钥。
- `charged_amount` 由服务端在调用后返回，无法在提交前预知；工具通过 180 天窗口筛选降低风险，但不提供绝对零扣费保证。

## 项目文件

| 文件 | 说明 |
| --- | --- |
| `dnshe_renew.py` | Python 脚本版，适用于本地与青龙面板 |
| `worker.js` | Cloudflare Workers 单文件版（单账号），含登录网页与手动续期 |
| `worker_multi.js` | Cloudflare Workers 多账号版，详见[多账号版说明文档](README_multi.md) |

## 免责声明

本工具仅用于自动化管理你本人持有的 DNSHE 免费域名。续期结果、费用判定及域名状态以 DNSHE 服务端返回为准；请在正式依赖前先用 `--list` 或网页手动运行验证。因 API 策略变更、密钥配置错误或网络环境导致的续期失败，由使用者自行承担相应风险。

---

# DNSHE Free Domain Auto-Renewal Tool

An automatic renewal solution based on the DNSHE Free Domain API V2.0. It submits renewal requests automatically within the official **180-day** free window before a domain expires, preventing free domains from lapsing. A `charged_amount = 0` response is used as the criterion for a genuinely free renewal, and any unexpected charge is reported explicitly.

Three runtime options are available — choose any one:

| Option | File | Use case |
| --- | --- | --- |
| Python script | `dnshe_renew.py` | Local machine, server, or QingLong panel scheduled tasks |
| Cloudflare Workers (single account) | `worker.js` | Serverless deployment with a password-protected web page for manual renewal |
| Cloudflare Workers (multi-account) | `worker_multi.js` | Renew multiple accounts sequentially in one Worker — see the [multi-account documentation](README_multi.md) |

## Overview

DNSHE free domains must be renewed manually; forgetting to do so causes the domain to expire.

The unified workflow is: **list domains → read expiration dates → filter by the 180-day window → extract domain IDs → submit free renewals → verify charges**.

## Prerequisites

- Create an API key in the [DNSHE User Center](https://my.dnshe.com/index.php?m=domain_hub&view=api) to obtain the API Key and Secret. **The underscore in the API Key must be entered correctly** — typing a space instead will cause authentication to fail.
- Credentials are read only from environment variables (script version) or Workers Secrets (cloud function version), and are never written into repository files.

## Option 1: Python Script

**Dependencies**: Python 3.x with zero third-party dependencies (only standard library modules such as `urllib`, `json`, and `argparse` are used). No `pip install` required.

### 1. Configure Environment Variables

The variable names are fixed as lowercase `key` and `secret`:

```bash
# Linux / macOS
export key="cfsd_..."
export secret="..."
```

```powershell
# Windows PowerShell
$env:key = "cfsd_..."
$env:secret = "..."
```

### 2. Run

```bash
python dnshe_renew.py                    # Default: list all domains → filter by expiration window → auto-renew
python dnshe_renew.py --list             # List domains only; submit no renewal request
python dnshe_renew.py --subdomain xxx    # Process only the specified domain (substring match)
python dnshe_renew.py --window-days 90   # Custom renewal window in days (default: 180)
```

### 3. QingLong Panel Deployment

1. Add `key` and `secret` under "Environment Variables", pasting the raw values directly — **do not add quotes**.
2. Create a new script task and upload `dnshe_renew.py` to the scripts directory (it may be renamed to `dnshe.py`).
3. Fill in the run command according to the panel's actual format, for example:

```bash
python dnshe_renew.py
```

### 4. Sample Output

```
当前共有域名：3个
**********.cc.cd ------ 到期时间：2027/11/27
******.cc.cd ------ 到期时间：2027/11/22
******.cc.cd ------ 到期时间：2028/3/6
当前符合条件域名:0个
运行完成
```

> The output lines above are printed by the script itself. When a domain approaches expiration, matching entries additionally print `开始续期：域名` ("Starting renewal: <domain>") and `续期完成，续期后域名到期时间：YYYY/M/D` ("Renewal complete; new expiration date: YYYY/M/D").

## Option 2: Cloudflare Workers

Provides a password-protected web interface with two buttons: view the last execution result, and manual renewal with real-time streaming output.

### 1. Create a KV Namespace

In the Cloudflare dashboard, go to "Workers & Pages > KV" and create a KV namespace to store the most recent execution result.

### 2. Deploy the Worker

1. Create a new Worker and paste the entire contents of `worker.js` into the online editor.
2. Under "Settings > Variables and Secrets", add three Secrets:

   | Name | Value |
   | --- | --- |
   | `key` | DNSHE API Key (underscore must be correct) |
   | `secret` | DNSHE API Secret |
   | `password` | Web login password |

3. Under "Settings > Bindings > KV Namespace", add a binding with the variable name `KV`, selecting the namespace you just created.
4. Save and Deploy.

### 3. Usage

Visit `https://<your-worker>.<subdomain>.workers.dev` and log in with `password`:

- **View last execution result**: reads the most recent record from KV. The first line shows `执行时间：YYYY/M/D HH:MM:SS` ("Execution time: YYYY/M/D HH:MM:SS", precise to the second); this line is generated only when viewing the result and is not printed during a manual renewal.
- **Manual renewal**: runs a full cycle and prints each line in real time via SSE in the box below, then writes the result to KV.

### 4. Configure Scheduled Auto-Renewal

1. Open the Worker settings and go to **Triggers**.
2. Locate **Cron Triggers** and click **Add Cron Trigger**.
3. Select the desired execution schedule (recommended: run once at any time on the 1st of each month).
4. Click **Add** to finish the scheduled task configuration.

## Security Notes

- Credentials are read only from environment variables / Workers Secrets — never written to disk, embedded in the page, or committed to the repository.
- The Python version submits renewal requests by default when run; use `--list` for a read-only check.
- The environment variable names `key` / `secret` are generic; if multiple projects share the same shell, keep them isolated.
- If credentials have ever appeared in plain text in chat history, screenshots, or logs, go to the API management page and click "Regenerate" to rotate the key.
- `charged_amount` is returned by the server after the call and cannot be known in advance. The tool reduces risk by filtering to the 180-day window, but cannot guarantee absolutely zero charges.

## Project Files

| File | Description |
| --- | --- |
| `dnshe_renew.py` | Python script version, for local use and QingLong panel |
| `worker.js` | Single-file Cloudflare Workers version (single account), with a login page and manual renewal |
| `worker_multi.js` | Multi-account Cloudflare Workers version — see the [multi-account documentation](README_multi.md) |

## Disclaimer

This tool is intended only for automating the management of DNSHE free domains that you personally own. Renewal results, charge determinations, and domain status are subject to what the DNSHE server returns. Verify with `--list` or a manual web run before relying on it in production. The user assumes all risk for renewal failures caused by changes to API policies, misconfigured keys, or network conditions.
