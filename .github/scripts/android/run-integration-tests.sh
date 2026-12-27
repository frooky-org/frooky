#!/usr/bin/env bash
set -euo pipefail

# the log of the adb server says why the emulator went offline, which frooky only sees as a lost device
trap 'cp "/tmp/adb.$(id -u).log" adb-server.log || true' EXIT

bash .github/scripts/start-appium.sh --allow-insecure=uiautomator2:adb_shell
python scripts/devices.py test-integration --platform android -- --report-log=test-results-android.json
