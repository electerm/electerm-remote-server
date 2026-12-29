#!/usr/bin/env python3
"""Shared UTC egress budget for one native broker and coturn on Linux."""
import json
import os
import re
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

TABLE = 'inet electerm_remote'
STATE = Path(os.environ['STATE_DIRECTORY']) / 'checkpoint.json'
LIVE = Path(os.environ['RUNTIME_DIRECTORY']) / 'quota.json'
LIMIT = int(os.environ['MAX_DAILY_GB']) * 1_000_000_000
DEVICE = os.environ['EGRESS_DEVICE']
UID = int(os.environ['SERVICE_UID'])
PORT = int(os.environ['SIGNAL_PORT'])
if not (0 < LIMIT <= 9_000_000_000_000_000 and 0 < PORT < 65536 and
        UID > 0 and re.fullmatch(r'[A-Za-z0-9_.-]{1,15}', DEVICE)):
    raise ValueError('Invalid egress meter configuration')


def nft(*args, script=None):
    return subprocess.run(['nft', *args], text=True, input=script, timeout=5,
                          check=True, stdout=subprocess.PIPE).stdout


def save(path, data):
    temp = path.with_suffix('.new')
    temp.write_text(json.dumps(data) + '\n')
    temp.replace(path)


def read_quota():
    items = json.loads(nft('-j', 'list', 'quotas', 'inet'))['nftables']
    return next((q for item in items if (q := item.get('quota')) and
                 q['table'] == 'electerm_remote'), None)


def install(day, used):
    # Filter before reverse DNAT. Match only sockets owned by the service.
    # The broker must still deliver rejection messages after the cap.
    match = f'oifname "{DEVICE}" meta skuid {UID}'
    rule = f'quota name "{day}"'
    nft('-f', '-', script=f"""
add table {TABLE}
delete table {TABLE}
table {TABLE} {{
    quota {day} {{ over {LIMIT} bytes used {min(LIMIT, used)} bytes }}
    chain output {{
        type filter hook output priority 5; policy accept;
        {match} tcp sport {PORT} {rule} return
        {match} tcp sport {{ 3478, 5349 }} {rule} drop
        {match} udp sport {{ 3478, 62000-62063 }} {rule} drop
    }}
}}
""")


def main():
    saved = json.loads(STATE.read_text()) if STATE.exists() else {}
    first = True
    while True:
        now = datetime.now(timezone.utc)
        day = now.date().isoformat()
        name = 'd' + day.replace('-', '')
        current = read_quota()
        if first or not current or current['name'] != name or current['bytes'] != LIMIT:
            used = saved['used'] if saved.get('day') == day else 0
            if current and current['name'] == name:
                used = max(used, current['used'])
            install(name, used)
            current = read_quota()
            first = False
        # The kernel includes blocked attempts in the over-quota count.
        used = min(current['used'], LIMIT)
        record = dict(day=day, used=used, bytes=LIMIT)
        if record != saved:
            save(STATE, record)
            saved = record
        save(LIVE, dict(record, timestamp=int(now.timestamp() * 1000)))
        time.sleep(1)


if __name__ == '__main__':
    main()
