"""Garmin 跑步紀錄自動同步（由 GitHub Actions 每天執行）

流程：Garmin Personal API key → 換 24 小時 token → 查最近 N 天的活動 → 只留跑步（另抓每日靜止心率、每晚睡眠、手錶心率區間、生日身高體重）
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
ZONES_PATH = '/biometric-service/heartRateZones/v2'             # 手錶的心率區間設定（Garmin 官方範例列出的端點）
PROFILE_PATH = '/userprofile-service/userprofile/user-settings'  # 生日、身高、體重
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


def to_rhr(day: str, j, slept: set[str]) -> dict | None:
    """每日心率回應 → {date, rhr}；沒有靜止心率、或當天沒有戴錶睡覺（slept 沒有這個日期）時回傳 None。
    Garmin 的靜止心率是一天內最低的 30 分鐘平均，沒戴錶睡、只在跑步時戴會偏高，所以使用者決定以戴錶睡覺的日子為準（2026-12-14）。
    睡眠與每日心率都以 calendarDate 對應：醒來那天的睡眠落在當天的心率資料裡。"""
    if not isinstance(j, dict):
        return None
    rhr = num(j.get('restingHeartRate'))
    d = str(j.get('calendarDate') or day)[:10]
    if not rhr or not 25 <= rhr <= 150 or d not in slept:
        return None
    return {'date': d, 'rhr': round(rhr)}


def fetch_rhr(s, token: str, end: date, days: int, slept: set[str]) -> list[dict]:
    """最近 N 天（不含今天，今天還沒算完）的靜止心率，只留有戴錶睡覺的日子。單日失敗略過，不影響跑步同步。"""
    out, has = [], 0
    for i in range(1, days + 1):
        d = (end - timedelta(days=i)).isoformat()
        try:
            r = s.get(BASE + RHR_PATH, headers={'Authorization': f'Bearer {token}', 'Accept': 'application/json'}, timeout=30, params={'date': d})
            if r.status_code < 400:
                j = r.json()
                has += 1 if isinstance(j, dict) and num(j.get('restingHeartRate')) else 0
                x = to_rhr(d, j, slept)
                if x:
                    out.append(x)
        except Exception:
            pass
    print(f'靜止心率：{days} 天中 {has} 天有值，有戴錶睡覺 {len(out)} 天（只採用這些）')   # 只印天數
    return sorted(out, key=lambda x: x['date'])


def to_zones(j) -> dict | None:
    """心率區間回應 → {sport, method, max, lthr, rest, floors[5]}；跑步優先，沒有就用預設。格式不符時回傳 None（App 不改設定）。
    欄位名稱依 Garmin Connect 心率區間設定的慣用名稱（zone1Floor…zone5Floor、maxHeartRateUsed 等），2026-12-14 尚未以真實資料驗證。"""
    items = j if isinstance(j, list) else [j] if isinstance(j, dict) else []
    items = [x for x in items if isinstance(x, dict)]
    pick = next((x for x in items if str(x.get('sport', '')).upper() == 'RUNNING'), None) or next((x for x in items if str(x.get('sport', '')).upper() == 'DEFAULT'), None) or (items[0] if items else None)
    if not pick:
        return None
    floors = [num(pick.get(f'zone{i}Floor')) for i in range(1, 6)]
    mx = num(pick.get('maxHeartRateUsed'))
    if not all(floors) or not mx or not all(60 <= f <= 230 for f in floors + [mx]) or not all(a < b for a, b in zip(floors + [mx], floors[1:] + [mx + 1])):
        return None
    lthr, rest = num(pick.get('lactateThresholdHeartRateUsed')), num(pick.get('restingHeartRateUsed'))
    return {'sport': str(pick.get('sport') or ''), 'method': str(pick.get('trainingMethod') or ''), 'max': round(mx),
            'lthr': round(lthr) if lthr else None, 'rest': round(rest) if rest else None, 'floors': [round(f) for f in floors]}


def fetch_zones(s, token: str) -> dict | None:
    """手錶的心率區間設定。失敗或格式不符時回傳 None，不影響跑步同步。紀錄只印欄位名稱（Actions log 公開）。"""
    try:
        r = s.get(BASE + ZONES_PATH, headers={'Authorization': f'Bearer {token}', 'Accept': 'application/json'}, timeout=30)
        if r.status_code >= 400:
            print(f'心率區間：HTTP {r.status_code}')
            return None
        j = r.json()
        first = (j[0] if isinstance(j, list) and j else j) if isinstance(j, (list, dict)) else {}
        z = to_zones(j)
        print(f'心率區間：{"已取得" if z else "格式不符，未採用"}；共 {len(j) if isinstance(j, list) else 1} 組，欄位 {sorted(first.keys()) if isinstance(first, dict) else "-"}')
        return z
    except Exception as e:
        print(f'心率區間：失敗（{type(e).__name__}）')
        return None


def to_profile(j) -> dict | None:
    """使用者設定回應 → {birth, height(cm), weight(kg)}。Garmin 的體重單位是公克；格式不符時回傳 None（App 不改設定）。
    欄位名稱依 Garmin Connect user-settings 的慣用格式（userData.birthDate／height／weight），2026-12-14 尚未以真實資料驗證。"""
    u = j.get('userData') if isinstance(j, dict) else None
    if not isinstance(u, dict):
        return None
    birth = str(u.get('birthDate') or '')[:10]
    h, w = num(u.get('height')), num(u.get('weight'))
    out = {'birth': birth if len(birth) == 10 and birth[4] == '-' else None,
           'height': round(h) if h and 100 <= h <= 230 else None,
           'weight': round(w / 1000, 1) if w and 30000 <= w <= 200000 else None}
    return out if any(out.values()) else None


def fetch_profile(s, token: str) -> dict | None:
    """年齡、身高、體重。失敗或格式不符時回傳 None，不影響跑步同步。紀錄只印欄位名稱（Actions log 公開）。"""
    try:
        r = s.get(BASE + PROFILE_PATH, headers={'Authorization': f'Bearer {token}', 'Accept': 'application/json'}, timeout=30)
        if r.status_code >= 400:
            print(f'個人資料：HTTP {r.status_code}')
            return None
        j = r.json()
        p = to_profile(j)
        u = j.get('userData') if isinstance(j, dict) else None
        print(f'個人資料：{"已取得 " + "、".join(k for k, v in p.items() if v) if p else "格式不符，未採用"}；欄位 {sorted(u.keys())[:30] if isinstance(u, dict) else sorted(j.keys())[:30] if isinstance(j, dict) else "-"}')
        return p
    except Exception as e:
        print(f'個人資料：失敗（{type(e).__name__}）')
        return None


PROBE_PATHS = [   # 2026-12-14 試抓：user-settings 回 404，找其他能拿到生日、身高、體重的端點（只印狀態與欄位名稱）
    '/userprofile-service/userprofile/personal-information',
    '/userprofile-service/userprofile/settings',
    '/userprofile-service/userprofile/userProfileBase',
    '/userprofile-service/socialProfile',
    '/weight-service/weight/dateRange?startDate={d30}&endDate={d0}',
    '/weight-service/weight/latest?date={d0}',
    '/weight-service/weight/first',
]


def key_names(j, depth=0) -> str:
    """只列欄位名稱（含一層巢狀），不印任何數值。"""
    if isinstance(j, list):
        return f'list[{len(j)}]' + (f' of {key_names(j[0], depth)}' if j else '')
    if not isinstance(j, dict):
        return type(j).__name__
    parts = []
    for k in sorted(j.keys())[:40]:
        v = j[k]
        parts.append(f'{k}{{{key_names(v, depth + 1)}}}' if depth == 0 and isinstance(v, (dict, list)) and v else k)
    return '[' + ', '.join(parts) + ']'


def probe_profile(s, token: str, end) -> None:
    for path in PROBE_PATHS:
        url = BASE + path.format(d0=end.isoformat(), d30=(end - timedelta(days=30)).isoformat())
        try:
            r = s.get(url, headers={'Authorization': f'Bearer {token}', 'Accept': 'application/json'}, timeout=30)
            info = ''
            if r.status_code < 400:
                try:
                    info = key_names(r.json())
                except Exception:
                    info = '（不是 JSON）'
            print(f'試抓 {path.split("?")[0]}：HTTP {r.status_code} {info[:900]}')
        except Exception as e:
            print(f'試抓 {path.split("?")[0]}：失敗（{type(e).__name__}）')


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


def fetch(api_key: str, days: int) -> tuple[list[dict], list[dict], list[dict], dict | None, dict | None]:
    import requests
    s = requests.Session()
    r = s.post(BASE + TOKEN_PATH, headers={'Accept': '*/*', 'Authorization': f'ApiKey {api_key}'}, timeout=30)
    if r.status_code in (401, 403):
        fail(f'Garmin API key 無效或已過期（HTTP {r.status_code}）。請到 Garmin Connect 重新產生，並更新 GitHub Secret GARMIN_PERSONAL_API_KEY。')
    r.raise_for_status()
    token = r.text.strip().strip('"')
    end = datetime.now(TZ).date()
    sleep = fetch_sleep(s, token, end, days + 1)       # 多抓一晚，涵蓋靜止心率最早的那天
    rhr = fetch_rhr(s, token, end, days, {x['date'] for x in sleep})
    zones = fetch_zones(s, token)
    profile = fetch_profile(s, token)
    if not profile:
        probe_profile(s, token, end)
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
            return out, rhr, sleep, zones, profile
        start += 100


def main() -> None:
    key, pw = os.environ.get('GARMIN_PERSONAL_API_KEY', '').strip(), os.environ.get('RUNPLAN_PASSPHRASE', '')
    if not key:
        fail('沒有設定 GitHub Secret GARMIN_PERSONAL_API_KEY')
    if len(pw) < 12:
        fail('GitHub Secret RUNPLAN_PASSPHRASE 沒設定或少於 12 個字元')
    acts, rhr, sleep, zones, profile = fetch(key, DAYS)
    runs = [x for x in (to_run(a) for a in acts if is_run(a)) if x]
    now = datetime.now(TZ).isoformat(timespec='seconds')
    # 欄位對照紀錄：只印欄位名稱與筆數，不印內容（Actions log 是公開的）
    print(f'Garmin 活動 {len(acts)} 筆，跑步 {len(runs)} 筆，靜止心率 {len(rhr)} 天，睡眠 {len(sleep)} 晚；欄位：{sorted(acts[0].keys())[:40] if acts else "-"}')
    out = sys.argv[1] if len(sys.argv) > 1 else 'runs.enc.json'
    with open(out, 'w', encoding='utf-8') as f:
        today = datetime.fromisoformat(now).date()
        win = [(today - timedelta(days=DAYS)).isoformat(), (today - timedelta(days=1)).isoformat()]   # 這次檢查過靜止心率的日期範圍
        json.dump({**encrypt({'at': now, 'days': DAYS, 'runs': runs, 'rhr': rhr, 'rhrWin': win, 'sleep': sleep, 'zones': zones, 'profile': profile}, pw), 'at': now}, f)
    print(f'已寫出 {out}')


if __name__ == '__main__':
    main()
