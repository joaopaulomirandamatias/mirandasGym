#!/usr/bin/env bash
set -euo pipefail

frontend=$(cd "$(dirname "$0")/../.." && pwd)
repository=$(git -C "$frontend" rev-parse --show-toplevel)
baseline=9dc58b3e42ce78bdaa524307960ece72fad0a7b7 # Last revision before the backup exclusion change.
bundle=com.mirandastech.budboost
work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/budboost-offline-upgrade.XXXXXX")
report="$frontend/ios/build/offline-upgrade"
mkdir -p "$report"
device=''

cleanup() {
  if [[ -n "$device" ]]; then
    xcrun simctl shutdown "$device" || true
    xcrun simctl delete "$device" || true
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT

if ! git -C "$repository" cat-file -e "$baseline^{commit}" 2>/dev/null; then
  git -C "$repository" fetch --no-tags --depth=1 origin "$baseline"
fi
mkdir "$work/baseline"
git -C "$repository" archive "$baseline" | tar -xf - -C "$work/baseline"

build_flags=(ARCHS=x86_64 ONLY_ACTIVE_ARCH=NO CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY=)
(
  cd "$work/baseline/frontend"
  npm ci
  VITE_BUDBOOST_ACCOUNT=0 VITE_BUDBOOST_CATALOGUE_MEDIA=0 npm run build:mobile
  xcodebuild build -workspace ios/App/App.xcworkspace -scheme App -configuration Debug \
    -destination 'generic/platform=iOS Simulator' -derivedDataPath "$work/old-build" "${build_flags[@]}"
)

cd "$frontend"
device=$(xcrun simctl create 'BudBoost offline upgrade QA' com.apple.CoreSimulator.SimDeviceType.iPhone-17 "${SIMULATOR_RUNTIME:?}")
xcrun simctl boot "$device"
xcrun simctl bootstatus "$device" -b
destination="platform=iOS Simulator,id=$device,arch=x86_64"
xcodebuild build-for-testing -workspace ios/App/App.xcworkspace -scheme AppUITests -configuration Debug \
  -destination "$destination" -derivedDataPath "$work/new-build" "${build_flags[@]}" \
  'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) DEBUG BUDBOOST_UPGRADE_QA' CURRENT_PROJECT_VERSION=85

products="$work/new-build/Build/Products"
application="$products/Debug-iphonesimulator/BudBoost.app"
old_app="$work/old-build/Build/Products/Debug-iphonesimulator/BudBoost.app"
set -- "$products"/*.xctestrun
[[ "$#" -eq 1 && -f "$1" ]]
xctestrun="$1"

verify_install() {
  local installed
  installed=$(xcrun simctl get_app_container "$device" "$bundle" app)
  [[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$installed/Info.plist") == "$bundle" ]]
  [[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$installed/Info.plist") == "$1" ]]
  cmp -s "$installed/BudBoost" "$application/BudBoost"
}

run_case() {
  local name="$1" output="$2"
  xcodebuild test-without-building -xctestrun "$xctestrun" -destination "$destination" \
    -resultBundlePath "$report/$output.xcresult" -parallel-testing-enabled NO \
    "-only-testing:AppUITests/OpenGymUITests/$name" 2>&1 | \
    awk '/^Test (Case|Suite) |^Executed |^\*\* TEST/ { print; fflush(); next }
      /error:|Testing failed/ { print > "/dev/stderr" }' | tee -a "$report/qa.log"
  grep -F "Test Case '-[AppUITests.OpenGymUITests $name]' passed" "$report/qa.log" >/dev/null
}

fixture_workout_id() {
  python3 - "$1" <<'PY'
import json
import sys

with open(sys.argv[1], encoding='utf-8') as mirror:
    workouts = json.load(mirror)['workouts']
matches = [workout['id'] for workout in workouts if any(
    entry.get('note') == 'offline upgrade marker' and any(
        item.get('w') == 37 and item.get('r') == 13 and item.get('done') is True
        for item in entry.get('sets', [])
    ) for entry in workout.get('entries', [])
)]
if len(matches) != 1 or not isinstance(matches[0], str) or not matches[0]:
    raise SystemExit('The native mirror must have exactly one matching synthetic workout')
print(matches[0])
PY
}

printf 'Source before backup exclusion: %s (84)\nCandidate: %s (85)\n' \
  "$baseline" "$(git -C "$repository" rev-parse HEAD)" | tee "$report/qa.log"

# XCTest installs its target from the generated products directory. Start with the real old build.
mv "$application" "$work/candidate.app"
ditto "$old_app" "$application"
xcrun simctl install "$device" "$application"
verify_install 84
run_case test5WriteOfflineWorkoutBeforeUpgrade seed
verify_install 84
container=$(xcrun simctl get_app_container "$device" "$bundle" data)
mirror="$container/Documents/opengym-state.json"
workout_id=$(fixture_workout_id "$mirror")
cp "$mirror" "$work/original-mirror.json"
xcrun simctl terminate "$device" "$bundle" 2>/dev/null || true

mv "$application" "$work/installed-baseline.app"
mv "$work/candidate.app" "$application"
xcrun simctl install "$device" "$application"
verify_install 85
[[ $(xcrun simctl get_app_container "$device" "$bundle" data) == "$container" ]]
cmp -s "$mirror" "$work/original-mirror.json"
printf 'The app upgrade preserved the data container and the workout mirror before opening.\n' | tee -a "$report/qa.log"
run_case test6ReadOfflineWorkoutAfterUpgrade verify
verify_install 85
[[ $(xcrun simctl get_app_container "$device" "$bundle" data) == "$container" ]]
[[ $(fixture_workout_id "$mirror") == "$workout_id" ]]

xcrun swiftc ios/App/App/BudBoostBackupExclusion.swift ios/ci/check-backup-exclusion.swift -o "$work/backup-exclusion-qa"
"$work/backup-exclusion-qa" --simulator-data "$container" --offline-upgrade | tee -a "$report/qa.log"
