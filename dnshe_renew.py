#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
DNSHE 免费域名自动续期脚本（基于官方免费域名 API V2.0）

用法：
    export key="cfsd_..."
    export secret="..."

    python dnshe_renew.py                         # 默认：列出全部域名 → 筛选到期窗口 → 自动续期
    python dnshe_renew.py --list                  # 仅列出域名，不提交任何续期请求
    python dnshe_renew.py --subdomain myapp.example.com   # 仅处理指定域名
    python dnshe_renew.py --window-days 90        # 自定义续期窗口天数（默认 180）

安全说明：
  - 凭据只从环境变量读取，不落盘。
  - 默认直接提交续期；如需只读检查，请使用 --list。
  - 仅对到期前 180 天窗口内的域名提交续期（官方免费续期窗口）。
  - charged_amount 由服务端在调用后返回，脚本无法在调用前预知费用；
    若发现 charged_amount > 0，说明本次已产生扣费，脚本会明确告警。

零第三方依赖，仅使用 Python 标准库（urllib / json / argparse）。
"""

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

BASE_URL = "https://api005.dnshe.com/index.php?m=domain_hub"
RENEW_WINDOW_DAYS = 180          # 官方：到期前 180 天开放免费续期
REQUEST_INTERVAL = 2.2           # 秒；保守按 30 次/分钟限流（文档另有 60 的说法）
MAX_PAGES = 200
TIMEOUT = 30
# API 域名由 Cloudflare 防护，默认 Python-urllib 签名会触发 Error 1010 拦截。
USER_AGENT = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

ERROR_HINTS = {
    "renewal_disabled": "后台未配置有效的注册年限，续期被禁用",
    "renewal_not_yet_available": "尚未进入免费续期窗口（到期前 180 天）",
    "redemption_period_requires_administrator": "域名处于赎回期，需管理员人工处理",
    "renewal_window_expired": "续期宽限期已过期",
    "insufficient_balance_for_redemption_renewal": "赎回期自动扣费但余额不足",
    "subdomain_not_found": "域名不存在，或不属于当前 API Key",
    "auth_invalid_credentials": "API Key 或 Secret 无效",
    "auth_ip_not_allowed": "当前 IP 不在密钥白名单内",
    "api_access_disabled": "API 访问在后台被禁用",
    "quota_exceeded": "域名额度已用尽",
    "rate_limit_exceeded": "请求频率超限",
    "provider_operation_failed": "上游 DNS 服务商操作失败",
    "internal_error": "服务端内部错误",
}


class DnsheError(Exception):
    def __init__(self, code, message, http_status=None, details=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.http_status = http_status
        self.details = details


def normalize_code(code):
    """把 '403 renewal disabled' / 'Renewal-Not-Yet-Available' 统一为下划线小写。"""
    text = re.sub(r"^\s*\d+\s+", "", str(code or ""))
    return re.sub(r"[\s\-]+", "_", text).strip("_").lower()


def api_request(api_key, api_secret, endpoint, action=None, method="GET",
                params=None, body=None):
    query = dict(params or {})
    query["endpoint"] = endpoint
    if action:
        query["action"] = action
    url = BASE_URL + "&" + urllib.parse.urlencode(query)

    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")

    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("X-API-Key", api_key)
    req.add_header("X-API-Secret", api_secret)
    req.add_header("Content-Type", "application/json")
    req.add_header("Accept", "application/json")
    req.add_header("User-Agent", USER_AGENT)

    status = None
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            raw = resp.read().decode("utf-8", "ignore")
            status = getattr(resp, "status", None)
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", "ignore")
        status = exc.code
    except urllib.error.URLError as exc:
        raise DnsheError("network_error", str(exc.reason))

    try:
        payload = json.loads(raw)
    except (ValueError, TypeError):
        raise DnsheError("invalid_json", "响应不是合法 JSON: " + raw[:200], status)

    if not isinstance(payload, dict):
        raise DnsheError("unexpected_response", "响应结构异常", status)

    if not payload.get("success"):
        code = normalize_code(payload.get("error_code") or payload.get("error"))
        message = payload.get("message") or payload.get("error") or "未知错误"
        raise DnsheError(code, message, status, payload.get("details"))

    return payload, status


def list_subdomains(api_key, api_secret):
    """拉取全部子域名，自动翻页。"""
    items = []
    for page in range(1, MAX_PAGES + 1):
        payload, _ = api_request(
            api_key, api_secret, "subdomains", "list", "GET",
            params={"page": page, "per_page": 100, "include_total": 1},
        )
        batch = payload.get("subdomains") or []
        items.extend(batch)
        pagination = payload.get("pagination") or {}
        has_more = bool(pagination.get("has_more"))
        if not has_more:
            break
        if not batch:
            break
        time.sleep(REQUEST_INTERVAL)
    return items


def parse_datetime(value):
    if not value:
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
        try:
            return datetime.strptime(value, fmt)
        except ValueError:
            continue
    return None


def fmt_date(value):
    """把 API 的 'YYYY-MM-DD HH:MM:SS' 转为示例格式 'YYYY/M/D'。"""
    dt = parse_datetime(value)
    if dt is None:
        return str(value or "-")
    return "%d/%d/%d" % (dt.year, dt.month, dt.day)


def full_domain_of(item):
    name = item.get("full_domain")
    if name:
        return name
    sub = item.get("subdomain") or ""
    root = item.get("rootdomain") or ""
    if sub.count(".") >= 1:
        return sub
    return (sub + "." + root).strip(".") if root else sub


def renew_subdomain(api_key, api_secret, subdomain_id):
    # 官方 V2.0：POST endpoint=subdomains&action=renew，JSON body {"subdomain_id": N}
    return api_request(
        api_key, api_secret, "subdomains", "renew", "POST",
        body={"subdomain_id": int(subdomain_id)},
    )


def print_domain_list(domains):
    print("当前共有域名：%d个" % len(domains))
    for item in domains:
        print("%s ------ 到期时间：%s" % (
            full_domain_of(item), fmt_date(item.get("expires_at"))))


def main(argv=None):
    parser = argparse.ArgumentParser(description="DNSHE 免费域名自动续期（V2.0 API）")
    parser.add_argument("--list", action="store_true", help="仅列出域名及到期情况，不提交续期请求")
    parser.add_argument("--subdomain", default=None, help="仅处理匹配该域名的条目（子串匹配）")
    parser.add_argument("--window-days", type=int, default=RENEW_WINDOW_DAYS,
                        help="续期窗口天数，默认 180")
    args = parser.parse_args(argv)

    api_key = os.environ.get("key", "").strip()
    api_secret = os.environ.get("secret", "").strip()
    if not api_key or not api_secret:
        print("[错误] 请先设置环境变量 key 和 secret", file=sys.stderr)
        return 2

    try:
        domains = list_subdomains(api_key, api_secret)
    except DnsheError as exc:
        hint = ERROR_HINTS.get(exc.code, "")
        print("[失败] 列出子域名: %s (%s) %s" % (exc.message, exc.code, hint), file=sys.stderr)
        return 1

    print_domain_list(domains)
    if args.list:
        return 0

    if args.subdomain:
        needle = args.subdomain.lower()
        domains = [d for d in domains if needle in full_domain_of(d).lower()]

    now = datetime.now()
    candidates = []
    for item in domains:
        if item.get("never_expires"):
            continue
        # 不按 status 字符串过滤：API 实际返回 Registered 等值，
        # 且状态命名随版本变化。仅以到期日为准，能否续期由服务端错误码判定。
        expires = parse_datetime(item.get("expires_at"))
        if expires is None:
            continue
        days = (expires - now).days
        if days <= args.window_days:
            candidates.append((item, days))

    candidates.sort(key=lambda pair: pair[1])

    print("当前符合条件域名:%d个" % len(candidates))

    failed = 0
    for index, (item, days) in enumerate(candidates):
        if index:
            time.sleep(REQUEST_INTERVAL)
        domain_name = full_domain_of(item)
        subdomain_id = item.get("id")
        print("开始续期：%s" % domain_name)
        try:
            payload, _ = renew_subdomain(api_key, api_secret, subdomain_id)
        except DnsheError as exc:
            failed += 1
            hint = ERROR_HINTS.get(exc.code, "")
            print("续期失败：%s [%s] %s %s" % (domain_name, exc.code, exc.message, hint))
            continue

        charged = payload.get("charged_amount", 0)
        try:
            charged_num = float(charged or 0)
        except (TypeError, ValueError):
            charged_num = -1

        if charged_num > 0:
            print("续期完成，续期后域名到期时间：%s" % fmt_date(payload.get("new_expires_at")))
            print("[注意] 本次续期已扣费 %s（本次调用无法撤销）" % charged)
        elif payload.get("success") and charged_num == 0:
            print("续期完成，续期后域名到期时间：%s" % fmt_date(payload.get("new_expires_at")))
        else:
            failed += 1
            print("续期失败：%s 响应异常 %s" % (
                domain_name, json.dumps(payload, ensure_ascii=False)[:200]))

    print("运行完成")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
