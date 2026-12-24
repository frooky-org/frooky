#!/usr/bin/env bash
set -euo pipefail

bash "$(dirname "$0")/start-appium.sh"
python scripts/devices.py test-integration --platform android -- --report-log=test-results-android.json
