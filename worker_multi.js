/**
 * DNSHE 免费域名自动续期 — Cloudflare Worker（多账户版，单文件）
 *
 * 部署方式：把本文件全部内容粘贴到 Cloudflare Workers 在线编辑器，Save and Deploy。
 * 与 worker.js（单账户版）互不影响，可分别部署为两个 Worker。
 *
 * 需在 Worker 的「设置 > 变量和密钥」中配置（按账户后缀数字成对匹配）：
 *   password          (Secret) — 网页登录密码（必需）
 *   key  + secret     (Secret) — 账户1 凭据（基础账户；只有 1 个账户时只需这一对）
 *   key1 + secret1    (Secret) — 账户2 凭据
 *   key2 + secret2    (Secret) — 账户3 凭据
 *   ... 以此类推（后缀 1 2 3 4 ...）
 *
 * 账户发现规则：从无后缀开始逐号扫描，keyN 与 secretN 必须成对存在才算有效账户；
 * 遇到缺失的一对即停止扫描。运行时先统计有效账户数，再按账户1→2→3 顺序串行执行。
 *
 * 需在 Worker 的「设置 > 绑定 > KV 命名空间」中绑定：
 *   变量名：KV  — 一个 KV namespace，用于保存最近 12 次执行结果
 *
 * 路由：
 *   GET  /              — 登录页 / 主页（取决于是否已登录）
 *   POST /api/login     — 登录校验，签发签名 Cookie
 *   POST /api/logout    — 退出登录
 *   GET  /api/last      — 读取执行结果历史（最近 12 次，每条首行显示执行时间）
 *   POST /api/renew     — SSE 流式执行多账户续期，逐行实时输出，完成后写入 KV
 *   scheduled()         — Cron 触发器入口，执行同一多账户流程并写入 KV
 *
 * 安全：凭据只从 env 读取，不写入页面；所有 API 均需签名 Cookie 鉴权。
 * 时区：Cloudflare Cron 表达式按 UTC 计算；北京时间 = UTC + 8。
 */

const BASE_URL = "https://api005.dnshe.com/index.php?m=domain_hub";
const RENEW_WINDOW_DAYS = 180;
const REQUEST_INTERVAL_MS = 2200;
const MAX_PAGES = 200;
const API_TIMEOUT_MS = 30000;
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const KV_LAST_KEY = "last_result";
const MAX_HISTORY = 12;
const MAX_ACCOUNTS = 64; // 账户扫描上限，防止异常配置导致无限循环
const COOKIE_NAME = "dnshe_auth";
const SESSION_TTL_SECONDS = 86400;

const ERROR_HINTS = {
  renewal_disabled: "后台未配置有效的注册年限，续期被禁用",
  renewal_not_yet_available: "尚未进入免费续期窗口（到期前 180 天）",
  redemption_period_requires_administrator: "域名处于赎回期，需管理员人工处理",
  renewal_window_expired: "续期宽限期已过期",
  insufficient_balance_for_redemption_renewal: "赎回期自动扣费但余额不足",
  subdomain_not_found: "域名不存在，或不属于当前 API Key",
  auth_invalid_credentials: "API Key 或 Secret 无效",
  auth_ip_not_allowed: "当前 IP 不在密钥白名单内",
  api_access_disabled: "API 访问在后台被禁用",
  quota_exceeded: "域名额度已用尽",
  rate_limit_exceeded: "请求频率超限",
  provider_operation_failed: "上游 DNS 服务商操作失败",
  internal_error: "服务端内部错误",
};

class DnsheError extends Error {
  constructor(code, message, status, details) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

// ---------- 工具函数 ----------

function normalizeCode(code) {
  const text = String(code || "").replace(/^\s*\d+\s+/, "");
  return text.replace(/[\s\-]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
}

function fmtDate(value) {
  const m = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(value || "-");
  return Number(m[1]) + "/" + Number(m[2]) + "/" + Number(m[3]);
}

// 执行结果展示用：精确到秒，YYYY-MM-DD HH:MM:SS -> YYYY/M/D HH:MM:SS
function fmtDateTime(value) {
  const m = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return fmtDate(value);
  return Number(m[1]) + "/" + Number(m[2]) + "/" + Number(m[3]) +
    " " + m[4] + ":" + m[5] + ":" + m[6];
}

// API 返回的时间无时区标识；Python 版按本地 GMT+8 解析。此处同样按 GMT+8 处理。
function expiresToTs(value) {
  if (!value) return null;
  const m = String(value).match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?/);
  if (!m) return null;
  const y = m[1], mo = m[2], d = m[3];
  const h = m[4] || "00", mi = m[5] || "00", s = m[6] || "00";
  const ts = Date.parse(y + "-" + mo + "-" + d + "T" + h + ":" + mi + ":" + s + "+08:00");
  return Number.isFinite(ts) ? ts : null;
}

function fullDomainOf(item) {
  if (item.full_domain) return item.full_domain;
  const sub = item.subdomain || "";
  const root = item.rootdomain || "";
  if (sub.indexOf(".") >= 0) return sub;
  return root ? (sub + "." + root).replace(/^\.+|\.+$/g, "") : sub;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hintOf(code) {
  return ERROR_HINTS[code] ? " " + ERROR_HINTS[code] : "";
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

// ---------- 账户发现：key/secret、key1/secret1、key2/secret2 ... 成对匹配 ----------

function discoverAccounts(env) {
  const accounts = [];
  if (!env) return accounts;
  for (let n = 0; n < MAX_ACCOUNTS; n++) {
    const suffix = n === 0 ? "" : String(n);
    const keyName = "key" + suffix;
    const secretName = "secret" + suffix;
    const key = String(env[keyName] || "").trim();
    const secret = String(env[secretName] || "").trim();
    // 必须成对存在；遇到缺失的一对即停止扫描。
    if (!key || !secret) break;
    accounts.push({ index: n + 1, key: key, secret: secret });
  }
  return accounts;
}

// ---------- 执行结果历史（最近 MAX_HISTORY 次） ----------
// KV 值统一存为记录数组 [{time, text, failed}, ...]，最新在前。
// 兼容旧格式：单个对象 {time, text, failed} 视为仅有一条历史。

async function readHistory(env) {
  const raw = await env.KV.get(KV_LAST_KEY);
  if (!raw) return [];
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return [{ time: "", text: String(raw), failed: 0 }];
  }
  if (Array.isArray(data)) return data.slice(0, MAX_HISTORY);
  if (data && typeof data === "object" && (data.text !== undefined || data.time !== undefined)) {
    return [data];
  }
  return [];
}

async function appendHistory(env, record) {
  const history = await readHistory(env);
  history.unshift(record);
  const trimmed = history.slice(0, MAX_HISTORY);
  await env.KV.put(KV_LAST_KEY, JSON.stringify(trimmed));
  return trimmed.length;
}

function decorateRecord(rec) {
  const text = String(rec.text || "");
  const prefix = rec.time ? "执行时间：" + fmtDateTime(rec.time) + "\n" : "";
  const display = text.indexOf("执行时间：") === 0 ? text : (prefix + text);
  return {
    text: display,
    time: rec.time || "",
    failed: rec.failed || 0,
  };
}

// ---------- 登录鉴权（HMAC-SHA256 签名 Cookie，无状态） ----------

function base64url(buf) {
  let bin = "";
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function hmacSign(secret, text) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return base64url(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}

async function makeToken(password) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const payload = String(exp);
  return payload + "." + await hmacSign(password, payload);
}

function constantEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function checkToken(token, password) {
  if (!token || !password) return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const exp = Number(parts[0]);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expect = await hmacSign(password, parts[0]);
  return constantEqual(expect, parts[1]);
}

function getCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  const parts = raw.split(";");
  for (let i = 0; i < parts.length; i++) {
    const idx = parts[i].indexOf("=");
    if (idx < 0) continue;
    if (parts[i].slice(0, idx).trim() === name) {
      try { return decodeURIComponent(parts[i].slice(idx + 1).trim()); } catch (e) { return ""; }
    }
  }
  return "";
}

async function isAuthed(request, env) {
  return checkToken(getCookie(request, COOKIE_NAME), env.password);
}

function cookieHeader(token, maxAge) {
  return COOKIE_NAME + "=" + encodeURIComponent(token) +
    "; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=" + maxAge;
}

// ---------- DNSHE API（凭据由参数传入，支持多账户） ----------

async function apiRequest(creds, endpoint, action, method, params, body) {
  const url = new URL(BASE_URL);
  url.searchParams.set("endpoint", endpoint);
  if (action) url.searchParams.set("action", action);
  const query = params || {};
  Object.keys(query).forEach((k) => url.searchParams.set(k, String(query[k])));

  const headers = {
    "X-API-Key": (creds.key || "").trim(),
    "X-API-Secret": (creds.secret || "").trim(),
    "Content-Type": "application/json",
    "Accept": "application/json",
    "User-Agent": USER_AGENT,
  };
  const init = { method: method, headers: headers };
  if (body !== undefined) init.body = JSON.stringify(body);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), API_TIMEOUT_MS);
  let resp = null;
  let raw = "";
  try {
    resp = await fetch(url.toString(), { method: init.method, headers: init.headers, body: init.body, signal: ctrl.signal });
    raw = await resp.text();
  } catch (e) {
    if (e && e.name === "AbortError") throw new DnsheError("network_timeout", "请求超时");
    throw new DnsheError("network_error", String(e && e.message ? e.message : e));
  } finally {
    clearTimeout(timer);
  }

  let payload = null;
  try {
    payload = JSON.parse(raw);
  } catch (e) {
    throw new DnsheError("invalid_json", "响应不是合法 JSON: " + raw.slice(0, 200), resp ? resp.status : null);
  }
  if (!payload || typeof payload !== "object") {
    throw new DnsheError("unexpected_response", "响应结构异常", resp ? resp.status : null);
  }
  if (!payload.success) {
    const code = normalizeCode(payload.error_code || payload.error);
    const message = payload.message || payload.error || "未知错误";
    throw new DnsheError(code, message, resp ? resp.status : null, payload.details);
  }
  return payload;
}

async function listSubdomains(creds) {
  const items = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const payload = await apiRequest(creds, "subdomains", "list", "GET", {
      page: page, per_page: 100, include_total: 1,
    });
    const batch = payload.subdomains || [];
    items.push.apply(items, batch);
    const pagination = payload.pagination || {};
    if (!pagination.has_more || !batch.length) break;
    await sleep(REQUEST_INTERVAL_MS);
  }
  return items;
}

async function renewSubdomain(creds, subdomainId) {
  return apiRequest(creds, "subdomains", "renew", "POST", null, { subdomain_id: Number(subdomainId) });
}

// ---------- 单账户流程：列出 → 筛选 → 续期，逐行 emit ----------

async function executeRenewal(creds, emit) {
  const lines = [];
  const say = (line) => { lines.push(line); emit(line); };
  let failed = 0;

  let domains;
  try {
    domains = await listSubdomains(creds);
  } catch (e) {
    say("[失败] 列出子域名: " + (e && e.message ? e.message : String(e)) +
      (e && e.code ? " (" + e.code + ")" : "") + (e && e.code ? hintOf(e.code) : ""));
    return { lines: lines, failed: 1 };
  }

  say("当前共有域名：" + domains.length + "个");
  for (let i = 0; i < domains.length; i++) {
    say(fullDomainOf(domains[i]) + " ------ 到期时间：" + fmtDate(domains[i].expires_at));
  }

  const now = Date.now();
  const candidates = [];
  for (let i = 0; i < domains.length; i++) {
    const item = domains[i];
    if (item.never_expires) continue;
    const expiresTs = expiresToTs(item.expires_at);
    if (expiresTs === null) continue;
    const days = Math.floor((expiresTs - now) / 86400000);
    if (days <= RENEW_WINDOW_DAYS) candidates.push({ item: item, days: days });
  }
  candidates.sort((a, b) => a.days - b.days);

  say("当前符合条件域名:" + candidates.length + "个");

  for (let i = 0; i < candidates.length; i++) {
    if (i) await sleep(REQUEST_INTERVAL_MS);
    const item = candidates[i].item;
    const name = fullDomainOf(item);
    say("开始续期：" + name);
    try {
      const payload = await renewSubdomain(creds, item.id);
      const chargedNum = Number(payload.charged_amount || 0);
      if (chargedNum > 0) {
        say("续期完成，续期后域名到期时间：" + fmtDate(payload.new_expires_at));
        say("[注意] 本次续期已扣费 " + payload.charged_amount + "（本次调用无法撤销）");
      } else if (payload.success && chargedNum === 0) {
        say("续期完成，续期后域名到期时间：" + fmtDate(payload.new_expires_at));
      } else {
        failed++;
        say("续期失败：" + name + " 响应异常 " + JSON.stringify(payload).slice(0, 200));
      }
    } catch (e) {
      failed++;
      say("续期失败：" + name +
        (e && e.code ? " [" + e.code + "] " : " ") +
        (e && e.message ? e.message : String(e)) +
        (e && e.code ? hintOf(e.code) : ""));
    }
  }

  return { lines: lines, failed: failed };
}

// ---------- 多账户主流程：先统计账户数，再逐个账户串行执行 ----------

async function executeAll(env, emit) {
  const accounts = discoverAccounts(env);
  if (!accounts.length) {
    emit("[错误] 未检测到有效账户：需成对配置 key/secret、key1/secret1 ...（key 与 secret 缺一不可）");
    return { accounts: accounts, failed: 1 };
  }

  const nowCst = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
  emit("执行时间：" + fmtDateTime(nowCst));
  emit("共有账户" + accounts.length + "个");

  let failed = 0;
  for (let i = 0; i < accounts.length; i++) {
    const acc = accounts[i];
    emit("账户" + acc.index);
    if (i) await sleep(REQUEST_INTERVAL_MS);
    const result = await executeRenewal(acc, emit);
    failed += result.failed;
  }

  emit("运行完成");
  return { accounts: accounts, failed: failed };
}

// ---------- 页面 ----------

const STYLE = `
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;background:#0f1420;color:#e6e9ef;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;align-items:center;justify-content:center;padding:24px}
.card{width:100%;max-width:760px;background:#171d2b;border:1px solid #263049;border-radius:14px;padding:28px;box-shadow:0 12px 40px rgba(0,0,0,.35)}
h1{margin:0 0 6px;font-size:22px;font-weight:650}
.sub{margin:0 0 22px;color:#9aa5bb;font-size:14px}
input[type=password]{width:100%;padding:12px 14px;background:#0d1220;border:1px solid #2c3852;border-radius:9px;color:#e6e9ef;font-size:15px;outline:none}
input[type=password]:focus{border-color:#4f7cff}
button{padding:10px 16px;border:1px solid #2c3852;border-radius:9px;background:#222c40;color:#e6e9ef;font-size:14px;cursor:pointer;transition:.15s}
button:hover:not(:disabled){background:#2c3a56}
button:disabled{opacity:.45;cursor:not-allowed}
button.primary{background:#3358d9;border-color:#3358d9}
button.primary:hover:not(:disabled){background:#3d67ee}
button.ghost{background:transparent}
.bar{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:14px}
.msg{color:#ff9a9a;min-height:20px;font-size:13px;margin:12px 0 0}
.status{color:#9aa5bb;font-size:13px;min-height:20px;margin-bottom:8px}
.out{width:100%;min-height:320px;max-height:56vh;overflow-y:auto;overflow-x:hidden;background:#0b1020;border:1px solid #263049;border-radius:9px;padding:14px;color:#cfd6e6;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:13px;line-height:1.7;white-space:pre-wrap;word-break:break-word;margin:0}
.pager{display:flex;align-items:center;justify-content:center;gap:18px;margin-top:12px}
.pager button{padding:6px 16px;font-size:15px;line-height:1}
.page-idx{color:#cfd6e6;font-size:14px;min-width:64px;text-align:center;font-variant-numeric:tabular-nums}
`;

function loginPage() {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DNSHE 续期管理 - 登录</title><style>${STYLE}</style></head><body><div class="card"><h1>DNSHE 免费域名续期（多账户）</h1><p class="sub">请输入访问密码</p><input id="pwd" type="password" placeholder="访问密码" autocomplete="current-password"><p style="margin-top:14px"><button id="loginBtn" class="primary">登录</button></p><p id="msg" class="msg"></p></div><script>
var pwd=document.getElementById('pwd'),btn=document.getElementById('loginBtn'),msg=document.getElementById('msg');
async function doLogin(){btn.disabled=true;msg.textContent='登录中...';try{var r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:pwd.value})});if(r.ok){location.reload()}else{var d=await r.json().catch(function(){return{}});msg.textContent=d.error||'登录失败';btn.disabled=false}}catch(e){msg.textContent='网络错误';btn.disabled=false}}
btn.onclick=doLogin;pwd.addEventListener('keydown',function(e){if(e.key==='Enter')doLogin()});pwd.focus();
<\/script></body></html>`;
}

function mainPage() {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DNSHE 续期管理（多账户）</title><style>${STYLE}</style></head><body><div class="card"><h1>DNSHE 免费域名续期（多账户）</h1><p class="sub">查询执行结果，或手动运行一次多账户续期</p><div class="bar"><button id="btnLast">查询执行结果</button><button id="btnRenew" class="primary">手动续期</button><button id="btnLogout" class="ghost">退出登录</button></div><div id="status" class="status"></div><pre id="out" class="out">点击上方按钮开始...</pre><div class="pager"><button id="btnPrev" disabled>&lt;</button><span id="pageIdx" class="page-idx">- / -</span><button id="btnNext" disabled>&gt;</button></div></div><script>
var out=document.getElementById('out'),status=document.getElementById('status'),btnLast=document.getElementById('btnLast'),btnRenew=document.getElementById('btnRenew'),btnPrev=document.getElementById('btnPrev'),btnNext=document.getElementById('btnNext'),pageIdx=document.getElementById('pageIdx');
var records=[],cur=0;
function renderRecord(){if(!records.length){out.textContent='暂无执行记录';pageIdx.textContent='- / -';btnPrev.disabled=true;btnNext.disabled=true;return}var r=records[cur];out.textContent=r.text;out.scrollTop=0;status.textContent='执行时间：'+(r.time||'未知')+(r.failed?'（有失败项）':'');pageIdx.textContent=(cur+1)+' /'+records.length;btnPrev.disabled=(cur<=0);btnNext.disabled=(cur>=records.length-1)}
function append(line){out.textContent+=line+'\\n';out.scrollTop=out.scrollHeight}
btnPrev.onclick=function(){if(cur>0){cur--;renderRecord()}};
btnNext.onclick=function(){if(cur<records.length-1){cur++;renderRecord()}};
btnLast.onclick=async function(){btnLast.disabled=true;out.textContent='';status.textContent='读取中...';try{var r=await fetch('/api/last');if(r.status===401){location.reload();return}var d=await r.json();if(d.error){status.textContent=d.error;records=[];cur=0;renderRecord();return}records=d.records||[];cur=0;renderRecord();if(!records.length)status.textContent='暂无执行记录'}catch(e){status.textContent='读取失败：'+e.message}finally{btnLast.disabled=false}};
btnRenew.onclick=async function(){btnRenew.disabled=true;btnLast.disabled=true;btnPrev.disabled=true;btnNext.disabled=true;out.textContent='';status.textContent='正在执行，请稍候...';try{var r=await fetch('/api/renew',{method:'POST'});if(r.status===401){location.reload();return}if(!r.ok||!r.body){status.textContent='请求失败 HTTP '+r.status;return}var reader=r.body.getReader(),decoder=new TextDecoder(),buffer='';while(true){var x=await reader.read();if(x.done)break;buffer+=decoder.decode(x.value,{stream:true});var nl;while((nl=buffer.indexOf('\\n'))>=0){var line=buffer.slice(0,nl);buffer=buffer.slice(nl+1);if(line.indexOf('data: ')===0){var text=line.slice(6);try{append(JSON.parse(text))}catch(e){append(text)}}}}status.textContent='执行完成，结果已保存；点「查询执行结果」可查看历史'}catch(e){status.textContent='执行异常：'+e.message}finally{btnRenew.disabled=false;btnLast.disabled=false}};
document.getElementById('btnLogout').onclick=async function(){await fetch('/api/logout',{method:'POST'});location.reload()};
<\/script></body></html>`;
}

// ---------- 路由 ----------

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;

    if (path === "/api/login" && request.method === "POST") {
      let password = "";
      try {
        const body = await request.json();
        password = String(body.password || "");
      } catch (e) { /* ignore */ }
      if (!env.password) return json({ error: "未在 Workers 中配置 password 变量" }, 500);
      if (password !== env.password) return json({ error: "密码错误" }, 401);
      const token = await makeToken(env.password);
      const resp = json({ ok: true });
      resp.headers.set("Set-Cookie", cookieHeader(token, SESSION_TTL_SECONDS));
      return resp;
    }

    if (path === "/api/logout" && request.method === "POST") {
      const resp = json({ ok: true });
      resp.headers.set("Set-Cookie", COOKIE_NAME + "=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0");
      return resp;
    }

    const authed = await isAuthed(request, env);

    if (path === "/api/last" && request.method === "GET") {
      if (!authed) return json({ error: "未登录" }, 401);
      if (!env.KV) return json({ error: "未绑定 KV 命名空间（变量名需为 KV）" }, 500);
      try {
        const history = await readHistory(env);
        // 执行时间仅在读取 KV 展示时生成；手动续期的实时输出不含此行。
        const records = history.map(decorateRecord);
        // 兼容字段：text/time/failed 仍指向最新一次，供旧版调用方使用。
        const latest = records[0] || { text: "", time: "", failed: 0 };
        return json({
          records: records,
          total: records.length,
          text: latest.text,
          time: latest.time,
          failed: latest.failed,
        });
      } catch (e) {
        return json({ error: "读取 KV 失败: " + String(e && e.message ? e.message : e) }, 500);
      }
    }

    if (path === "/api/renew" && request.method === "POST") {
      if (!authed) return json({ error: "未登录" }, 401);
      const encoder = new TextEncoder();
      const collected = [];
      const stream = new ReadableStream({
        async start(controller) {
          const emit = (line) => {
            collected.push(line);
            try {
              controller.enqueue(encoder.encode("data: " + JSON.stringify(line) + "\n\n"));
            } catch (e) { /* client disconnected */ }
          };
          try {
            const result = await executeAll(env, emit);
            if (env.KV && result.accounts.length) {
              const nowCst = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
              await appendHistory(env, {
                time: nowCst,
                text: collected.join("\n"),
                failed: result.failed,
              });
            }
          } catch (e) {
            emit("[异常] " + String(e && e.message ? e.message : e));
          } finally {
            try { controller.close(); } catch (e) { /* ignore */ }
          }
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Accel-Buffering": "no",
        },
      });
    }

    if (path === "/" || path === "/index.html") {
      return new Response(authed ? mainPage() : loginPage(), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }

    return new Response("Not found", { status: 404 });
  },

  // Cron 触发器入口：Cloudflare 在 Cron 事件到达时调用此方法。
  // 复用与手动续期相同的多账户流程，并把结果写入 KV，供「查询执行结果」读取。
  async scheduled(controller, env, ctx) {
    const accounts = discoverAccounts(env);
    if (!accounts.length) {
      console.error("[Cron] 未检测到有效账户，跳过定时续期");
      return;
    }

    const collected = [];
    let result;
    try {
      result = await executeAll(env, (line) => collected.push(line));
    } catch (e) {
      console.error("[Cron] 定时续期异常: " + String(e && e.message ? e.message : e));
      return;
    }

    if (!env.KV) {
      console.error("[Cron] 未绑定 KV，结果未保存");
      return;
    }
    const nowCst = new Date(Date.now() + 8 * 3600 * 1000).toISOString().replace("T", " ").slice(0, 19);
    const kept = await appendHistory(env, {
      time: nowCst,
      text: collected.join("\n"),
      failed: result.failed,
    });
    console.log("[Cron] 多账户定时续期完成，账户 " + accounts.length + " 个，失败 " + result.failed + " 项，结果已写入 KV（保留最近 " + kept + " 次）");
  },
};

// 导出纯函数与流程，便于本地测试（不影响 Worker 运行）。
export { normalizeCode, fmtDate, fmtDateTime, expiresToTs, fullDomainOf, discoverAccounts, makeToken, checkToken, executeRenewal, executeAll, apiRequest, listSubdomains, renewSubdomain, readHistory, appendHistory, decorateRecord, MAX_HISTORY };
