#!/usr/bin/env python3
"""Run systemd disk guard with a synthetic capture and an escaped session."""
import os
from pathlib import Path
import subprocess
import time

REPO = Path(__file__).resolve().parents[2]
UNITS = REPO / 'scripts/deploy/protected-backup/systemd'
SYSTEM = Path('/etc/systemd/system')
STATE = Path('/var/lib/epilaniya-protected-backup')
SERVICE = 'epilaniya-protected-capture.service'
TIMER = 'epilaniya-protected-watchdog.timer'
WATCHDOG = 'epilaniya-protected-watchdog.service'


def run(*args, **kwargs):
    return subprocess.run([str(x) for x in args], check=True, **kwargs)


def value(unit, prop):
    return subprocess.check_output(['systemctl', 'show', unit, '-p', prop, '--value'], text=True).strip()


def reset_failed():
    for unit in (SERVICE, WATCHDOG):
        if value(unit, 'ActiveState') == 'failed':
            assert value(unit, 'LoadState') == 'loaded'
            run('systemctl', 'reset-failed', unit)


def main():
    assert os.geteuid() == 0
    assert Path('/proc/1/comm').read_text().strip() == 'systemd'
    assert not STATE.exists()
    STATE.mkdir(mode=0o700)
    partial = STATE / '.partial-synthetic'
    partial.mkdir(mode=0o700)
    marker = partial / 'database.dump'
    child_file = STATE / 'child.pid'
    fixture = Path('/usr/local/libexec/ep025-synthetic-capture')
    fixture.parent.mkdir(mode=0o755, exist_ok=True)
    fixture.write_text('#!/bin/sh\nprintf partial > ' + str(marker) + '\n/usr/bin/setsid /bin/sleep 120 &\necho $! > ' + str(child_file) + '\nwait\n')
    fixture.chmod(0o755)
    original = (UNITS / SERVICE).read_text()
    current = next(line for line in original.splitlines() if line.startswith('ExecStart='))
    synthetic = original.replace(current, 'ExecStart=' + str(fixture))
    (SYSTEM / SERVICE).write_text(synthetic)
    (SYSTEM / TIMER).write_text((UNITS / TIMER).read_text())
    watchdog_source = (UNITS / WATCHDOG).read_text()
    (SYSTEM / WATCHDOG).write_text(watchdog_source.replace('MIN_FREE_BYTES=2147483648', 'MIN_FREE_BYTES=1'))
    failure = 'epilaniya-protected-watchdog-failure.service'
    (SYSTEM / failure).write_text((UNITS / failure).read_text())
    run('systemctl', 'daemon-reload')
    run('systemctl', 'start', '--no-block', SERVICE)
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        if value(WATCHDOG, 'ExecMainStartTimestampMonotonic') not in ('', '0'):
            break
        time.sleep(0.25)
    else:
        raise AssertionError('watchdog did not run with sufficient space')
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and value(WATCHDOG, 'ActiveState') == 'activating':
        time.sleep(0.1)
    assert value(WATCHDOG, 'Result') == 'success'
    assert value(SERVICE, 'ActiveState') == 'active'
    run('systemctl', 'stop', SERVICE)
    assert marker.read_bytes() == b'partial'
    (SYSTEM / WATCHDOG).write_text(watchdog_source.replace('MIN_FREE_BYTES=2147483648', 'MIN_FREE_BYTES=999999999999'))
    run('systemctl', 'daemon-reload')
    reset_failed()
    run('systemctl', 'start', '--no-block', SERVICE)
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        if value(SERVICE, 'ActiveState') == 'failed':
            break
        time.sleep(0.25)
    else:
        raise AssertionError('watchdog did not fail the capture')
    assert value(SERVICE, 'Result') != 'success'
    assert marker.read_bytes() == b'partial'
    assert child_file.exists()
    child = int(child_file.read_text())
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        try:
            state = (Path('/proc') / str(child) / 'stat').read_text().split()[2]
        except FileNotFoundError:
            break
        if state == 'Z':
            break
        time.sleep(0.1)
    else:
        raise AssertionError('setsid child survived cgroup stop')
    assert value(SERVICE, 'ControlGroup') in ('', '[not set]')
    assert not Path('/var/lib/ep025-nonexistent-volume').exists()
    bad_path_watchdog = watchdog_source.replace('MIN_FREE_BYTES=2147483648', 'MIN_FREE_BYTES=1').replace('/var/lib/epilaniya-protected-backup', '/var/lib/ep025-nonexistent-volume')
    (SYSTEM / WATCHDOG).write_text(bad_path_watchdog)
    run('systemctl', 'daemon-reload')
    reset_failed()
    run('systemctl', 'start', '--no-block', SERVICE)
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        if value(SERVICE, 'ActiveState') == 'failed':
            break
        time.sleep(0.25)
    else:
        raise AssertionError('df failure did not fail the capture')
    assert value(SERVICE, 'Result') != 'success'
    assert marker.read_bytes() == b'partial'
    print('normal disk kept capture running; low disk and df failure stopped capture; partial preserved')


if __name__ == '__main__':
    main()
