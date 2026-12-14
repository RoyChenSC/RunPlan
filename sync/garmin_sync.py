"""Garmin 跑步紀錄自動同步（由 GitHub Actions 每天執行）

流程：Garmin Personal API key → 換 24 小時 token → 查最近 N 天的活動 → 只留跑步
→ 用使用者自訂密碼加密（PBKDF2-SHA256 + AES-256-GCM）→ 寫出 runs.enc.json。
App 在手機上用同一組密碼解密後合併（app.js 的 syncGarmin()）。

環境變數（放在 GitHub repo 的 Secrets，不寫進程式）：
  GARMIN_PERSONAL_API_KEY   Garmin Connect 網頁「設定 → Personal API Key」產生
  RUNPLAN_PASSPHRASE        自訂加密密碼，App 設定頁填同一組

API 參考：https://github.com/garmin/connect-personal-api-python（Garmin 官方範例）
"""
from __future__ import annotations

import base64
import json
import os
import sys
from datetime import date, datetime, timedelta, timezone

BASE = 'https://personal.connectapi.garmin.com'
TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token'
SEARCH_PATH = '/activitylist-service/activities/search/activities'
ITER = 310_000            # PBKDF2 次數（OWASP 2023 建議 SHA-256 ≥ 310,000）
DAYS = 14                 # 每次抓最近幾天
TZ = timezone(timedelta(hours=8))   # 台灣時間


def fail(msg: str) -> None:
    print(f'錯誤：{msg}', file=sys.stderr)
    sys.exit(1)


def is_run(a: dict) -> bool:
    t = a.get('activityType') or {}
    key = str(t.get('typeKey') or a.get('activityTypeKey') or '').lower()
    return 'run' in key and 'walk' not in key


def num(v):
    try:
        return float(v) if v is not None else None
    except (TypeError, ValueError):
        return None


def to_run(a: dict) -> dict | None:
    """把 Garmin 活動摘要轉成 App 的跑步紀錄格式（與 CSV 匯入相同）。欄位缺少時回傳 None。"""
    start = str(a.get('startTimeLocal') or '')            # 例：2026-12-15 20:31:05
    meters = num(a.get('distance'))
    if len(start) < 16 or not meters or meters <= 0:
        return None
    d, hm = start[:10], start[11:16]
    km = round(meters / 1000, 2)
    sec = num(a.get('duration')) or num(a.get('movingDuration'))
    hr, mx = num(a.get('averageHR')), num(a.get('maxHR'))
    return {
        'id': f'{d} {hm}|{round(km, 1):g}', 'gid': a.get('activityId'), 'date': d, 'km': km,
        'sec': round(sec) if sec else None, 'hr': round(hr) if hr else None, 'maxHr': round(mx) if mx else None,
        'title': str(a.get('activityName') or '')[:60], 'kind': str((a.get('activityType') or {}).get('typeKey') or '跑步')[:30],
    }


def encrypt(obj: dict, passphrase: str) -> dict:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
    salt, iv = os.urandom(16), os.urandom(12)
    key = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=salt, iterations=ITER).derive(passphrase.encode('utf-8'))
    ct = AESGCM(key).encrypt(iv, json.dumps(obj, ensure_ascii=False).encode('utf-8'), None)   # 密文 + 16 bytes tag，與 WebCrypto 相同
    b64 = lambda b: base64.b64encode(b).decode('ascii')
    return {'v': 1, 'kdf': 'PBKDF2-SHA256', 'iter': ITER, 'alg': 'AES-256-GCM', 'salt': b64(salt), 'iv': b64(iv), 'ct': b64(ct)}


def fetch(api_key: str, days: int) -> list[dict]:
    import requests
    s = requests.Session()
    r = s.post(BASE + TOKEN_PATH, headers={'Accept': '*/*', 'Authorization': f'ApiKey {api_key}'}, timeout=30)
    if r.status_code in (401, 403):
        fail(f'Garmin API key 無效或已過期（HTTP {r.status_code}）。請到 Garmin Connect 重新產生，並更新 GitHub Secret GARMIN_PERSONAL_API_KEY。')
    r.raise_for_status()
    token = r.text.strip().strip('"')
    end = datetime.now(TZ).date()
    out, start = [], 0
    while True:
        r = s.get(BASE + SEARCH_PATH, headers={'Authorization': f'Bearer {token}', 'Accept': 'application/json'}, timeout=30,
                  params={'start': start, 'limit': 100, 'startDate': (end - timedelta(days=days)).isoformat(), 'endDate': end.isoformat()})
        r.raise_for_status()
        page = r.json() or []
        if isinstance(page, dict):                                  # 有些版本包在物件裡
            page = page.get('activityList') or page.get('activities') or []
        out += page
        if len(page) < 100 or start > 1000:
            return out
        start += 100


def main() -> None:
    key, pw = os.environ.get('GARMIN_PERSONAL_API_KEY', '').strip(), os.environ.get('RUNPLAN_PASSPHRASE', '')
    if not key:
        fail('沒有設定 GitHub Secret GARMIN_PERSONAL_API_KEY')
    if len(pw) < 12:
        fail('GitHub Secret RUNPLAN_PASSPHRASE 沒設定或少於 12 個字元')
    acts = fetch(key, DAYS)
    runs = [x for x in (to_run(a) for a in acts if is_run(a)) if x]
    now = datetime.now(TZ).isoformat(timespec='seconds')
    # 欄位對照紀錄：只印欄位名稱與筆數，不印內容（Actions log 是公開的）
    print(f'Garmin 活動 {len(acts)} 筆，跑步 {len(runs)} 筆；欄位：{sorted(acts[0].keys())[:40] if acts else "-"}')
    out = sys.argv[1] if len(sys.argv) > 1 else 'runs.enc.json'
    with open(out, 'w', encoding='utf-8') as f:
        json.dump({**encrypt({'at': now, 'days': DAYS, 'runs': runs}, pw), 'at': now}, f)
    print(f'已寫出 {out}')


if __name__ == '__main__':
    main()
