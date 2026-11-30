# DNSHE 免费域名自动续期工具

基于 DNSHE 免费域名 API V2.0 的自动续期方案。在域名到期前 **180 天**的官方免费窗口内自动提交续期，避免免费域名过期失效，并以 `charged_amount = 0` 作为免费判据，异常扣费时明确告警。

提供两种运行形态，任选其一：

| 形态 | 文件 | 适用场景 |
| --- | --- | --- |
| Python 脚本 | `dnshe_renew.py` | 本地电脑、服务器、青龙面板定时任务 |
| Cloudflare Workers | `worker.js` | 无服务器部署，带密码保护的网页手动续期 |

## 项目目的

DNSHE 免费域名需要主动续期，遗忘会导致域名过期。本工具解决以下问题：

1. **自动续期**：列出全部子域名，读取到期时间，只对距到期不足 180 天的域名提交续期。
2. **免费保障**：以接口返回的 `charged_amount = 0` 判定真正免费；若产生扣费会明确告警（扣费不可撤销）。
3. **绕过官方教程笔误**：官方 V2.0 续期教程的步骤 2/3 把命令误写为 `endpoint=dns_records&action=list`，照抄只会列出 DNS 记录、不会触发续期。本工具使用正确的 `endpoint=subdomains&action=renew`。
4. **绕过 Cloudflare 拦截**：API 域名受 Cloudflare 防护，默认 Python-urllib 签名会触发 Error 1010 (`browser_signature_banned`)。两种实现均显式设置浏览器 User-Agent。
5. **兼容文档不一致**：官方文档中错误码（422/423）与限流（30/60 次每分钟）存在冲突，工具按错误码字符串归一化处理，并采用保守的 2.2 秒请求间隔。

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
mise exec python@3.13.12 -- python dnshe.py
```

### 4. 输出示例

```
当前共有域名：3个
ppsd.cc.cd ------ 到期时间：2027/11/27
workker.cc.cd ------ 到期时间：2027/11/22
ppmp.cc.cd ------ 到期时间：2028/3/6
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

- **查看最近一次执行结果**：读取 KV 中的最近记录，输出首行显示 `执行时间：YYYY/M/D`（该行只在查看时生成，手动续期过程不输出）。
- **手动续期**：运行一次完整流程，通过 SSE 在下方框内逐行实时打印，完成后写入 KV。

当前版本**不启用 Cron 定时触发**，续期仅由按钮手动发起。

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
| `worker.js` | Cloudflare Workers 单文件版，含登录网页与手动续期 |
| `AI_CHANGELOG.md` | 开发变更记录（含方案决策、测试结论与历史备份路径） |
| `backups/` | 按时间版本保存的历史文件备份 |

## 免责声明

本工具仅用于自动化管理你本人持有的 DNSHE 免费域名。续期结果、费用判定及域名状态以 DNSHE 服务端返回为准；请在正式依赖前先用 `--list` 或网页手动运行验证。因 API 策略变更、密钥配置错误或网络环境导致的续期失败，由使用者自行承担相应风险。
