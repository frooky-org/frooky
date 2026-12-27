#!/usr/bin/env bash
set -euo pipefail

bash .github/scripts/start-appium.sh --allow-insecure=uiautomator2:adb_shell
python scripts/devices.py test-integration --platform android -- --report-log=test-results-android.json
