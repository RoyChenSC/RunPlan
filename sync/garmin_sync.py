"""Garmin 跑步紀錄自動同步（由 GitHub Actions 每天執行）

流程：Garmin Personal API key → 換 24 小時 token → 查最近 N 天的活動 → 只留跑步（另抓每日靜止心率、每晚睡眠）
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
RHR_PATH = '/wellness-service/wellness/dailyHeartRate'     # 每日心率（含 restingHeartRate）
SLEEP_PATH = '/sleep-service/sleep/dailySleepSummariesByDate'   # 多晚睡眠摘要（每晚一筆）
ITER = 310_000            # PBKDF2 次數（OWASP 2023 建議 SHA-256 ≥ 310,000）
DAYS = 14                 # 每次抓最近幾天
MIN_WEAR_H = 6            # 靜止心率：當天戴錶至少幾小時才採用（使用者 2026-12-14 選定「只採用戴錶夠久的日子」）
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


def wear_minutes(j) -> float:
    """從當天的心率取樣（heartRateValues：[時間戳 ms, 心率] 陣列）估計戴錶分鐘數：有心率的取樣數 × 取樣間隔（中位數）。"""
    if not isinstance(j, dict):
        return 0
    desc = {str(x.get('key')): x.get('index') for x in (j.get('heartRateValueDescriptors') or []) if isinstance(x, dict)}
    ti, hi = desc.get('timestamp', 0), desc.get('heartrate', 1)
    ts = sorted(num(v[ti]) for v in (j.get('heartRateValues') or [])
                if isinstance(v, (list, tuple)) and len(v) > max(ti, hi) and num(v[ti]) and num(v[hi]))
    if len(ts) < 2:
        return 0
    gaps = sorted(b - a for a, b in zip(ts, ts[1:]) if b > a)
    if not gaps:
        return 0
    step = min(max(gaps[len(gaps) // 2] / 60000, 0.25), 15)    # 分鐘，限制在 15 秒～15 分
    return len(ts) * step


def to_rhr(day: str, j) -> dict | None:
    """每日心率回應 → {date, rhr, wear}；沒有靜止心率、或戴錶不到 MIN_WEAR_H 小時時回傳 None。
    Garmin 的靜止心率是一天內最低的 30 分鐘平均，只在跑步時戴錶會量到跑步前後的心率而偏高，所以戴錶太短的日子不採用。"""
    if not isinstance(j, dict):
        return None
    rhr = num(j.get('restingHeartRate'))
    if not rhr or not 25 <= rhr <= 150:
        return None
    wear = wear_minutes(j)
    if wear < MIN_WEAR_H * 60:
        return None
    return {'date': str(j.get('calendarDate') or day)[:10], 'rhr': round(rhr), 'wear': round(wear)}


def fetch_rhr(s, token: str, end: date, days: int) -> list[dict]:
    """最近 N 天（不含今天，今天還沒算完）的靜止心率，只留戴錶夠久的日子。單日失敗略過，不影響跑步同步。"""
    out, has, hours = [], 0, []
    for i in range(1, days + 1):
        d = (end - timedelta(days=i)).isoformat()
        try:
            r = s.get(BASE + RHR_PATH, headers={'Authorization': f'Bearer {token}', 'Accept': 'application/json'}, timeout=30, params={'date': d})
            if r.status_code < 400:
                j = r.json()
                if isinstance(j, dict) and num(j.get('restingHeartRate')):
                    has += 1
                    hours.append(round(wear_minutes(j) / 60, 1))
                x = to_rhr(d, j)
                if x:
                    out.append(x)
        except Exception:
            pass
    # 只印天數與戴錶時數（不印心率）
    print(f'靜止心率：{days} 天中 {has} 天有值，戴錶滿 {MIN_WEAR_H} 小時 {len(out)} 天；有值那幾天的戴錶時數 {sorted(hours)}')
    return sorted(out, key=lambda x: x['date'])


def to_sleep(j) -> dict | None:
    """睡眠摘要的一晚 → {date, sec, deep, rem}（秒）；沒戴錶睡、沒有總睡眠時回傳 None。欄位已於 2026-12-14 實際同步確認。
    calendarDate 照 Garmin Connect 的顯示習慣應是醒來那天（未逐筆驗證），App 直接照此日期歸週。"""
    if not isinstance(j, dict) or len(str(j.get('calendarDate') or '')) < 10:
        return None
    sec = num(j.get('sleepTimeSeconds'))
    if not sec or not 3600 <= sec <= 16 * 3600:      # 少於 1 小時（多半是小睡或資料不完整）或不合理時略過
        return None
    deep, rem = num(j.get('deepSleepSeconds')), num(j.get('remSleepSeconds'))
    return {'date': str(j['calendarDate'])[:10], 'sec': round(sec), 'deep': round(deep) if deep is not None else None, 'rem': round(rem) if rem is not None else None}


def fetch_sleep(s, token: str, end: date, days: int) -> list[dict]:
    """最近 N 晚（含今天早上醒來的那一晚）的睡眠，一次呼叫。失敗時回傳空的，不影響跑步同步。"""
    try:
        r = s.get(BASE + SLEEP_PATH, headers={'Authorization': f'Bearer {token}', 'Accept': 'application/json'}, timeout=30,
                  params={'startDate': (end - timedelta(days=days - 1)).isoformat(), 'endDate': end.isoformat()})
        if r.status_code >= 400:
            print(f'睡眠：HTTP {r.status_code}')
            return []
        j = r.json()
        if isinstance(j, dict):
            j = j.get('dailySleepSummaries') or j.get('data') or [j]
        j = j or []
        out = [x for x in (to_sleep(n) for n in j) if x]
        has = sum(1 for n in j if isinstance(n, dict) and num(n.get('sleepTimeSeconds')))
        print(f'睡眠：回傳 {len(j)} 筆，有總睡眠 {has} 筆，採用 {len(out)} 晚')   # 只印筆數
        return sorted({x['date']: x for x in out}.values(), key=lambda x: x['date'])
    except Exception as e:
        print(f'睡眠：失敗（{type(e).__name__}）')
        return []


def fetch(api_key: str, days: int) -> tuple[list[dict], list[dict], list[dict]]:
    import requests
    s = requests.Session()
    r = s.post(BASE + TOKEN_PATH, headers={'Accept': '*/*', 'Authorization': f'ApiKey {api_key}'}, timeout=30)
    if r.status_code in (401, 403):
        fail(f'Garmin API key 無效或已過期（HTTP {r.status_code}）。請到 Garmin Connect 重新產生，並更新 GitHub Secret GARMIN_PERSONAL_API_KEY。')
    r.raise_for_status()
    token = r.text.strip().strip('"')
    end = datetime.now(TZ).date()
    rhr = fetch_rhr(s, token, end, days)
    sleep = fetch_sleep(s, token, end, days)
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
            return out, rhr, sleep
        start += 100


def main() -> None:
    key, pw = os.environ.get('GARMIN_PERSONAL_API_KEY', '').strip(), os.environ.get('RUNPLAN_PASSPHRASE', '')
    if not key:
        fail('沒有設定 GitHub Secret GARMIN_PERSONAL_API_KEY')
    if len(pw) < 12:
        fail('GitHub Secret RUNPLAN_PASSPHRASE 沒設定或少於 12 個字元')
    acts, rhr, sleep = fetch(key, DAYS)
    runs = [x for x in (to_run(a) for a in acts if is_run(a)) if x]
    now = datetime.now(TZ).isoformat(timespec='seconds')
    # 欄位對照紀錄：只印欄位名稱與筆數，不印內容（Actions log 是公開的）
    print(f'Garmin 活動 {len(acts)} 筆，跑步 {len(runs)} 筆，靜止心率 {len(rhr)} 天，睡眠 {len(sleep)} 晚；欄位：{sorted(acts[0].keys())[:40] if acts else "-"}')
    out = sys.argv[1] if len(sys.argv) > 1 else 'runs.enc.json'
    with open(out, 'w', encoding='utf-8') as f:
        today = datetime.fromisoformat(now).date()
        win = [(today - timedelta(days=DAYS)).isoformat(), (today - timedelta(days=1)).isoformat()]   # 這次檢查過靜止心率的日期範圍
        json.dump({**encrypt({'at': now, 'days': DAYS, 'runs': runs, 'rhr': rhr, 'rhrWin': win, 'sleep': sleep}, pw), 'at': now}, f)
    print(f'已寫出 {out}')


if __name__ == '__main__':
    main()
