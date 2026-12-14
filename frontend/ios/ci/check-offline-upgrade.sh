#!/usr/bin/env bash
set -euo pipefail

frontend=$(cd "$(dirname "$0")/../.." && pwd)
repository=$(git -C "$frontend" rev-parse --show-toplevel)
baseline=9dc58b3e42ce78bdaa524307960ece72fad0a7b7 # Last revision before the backup exclusion change.

prepare_baseline() {
  local attempt
  if git -C "$repository" cat-file -e "$baseline^{commit}" 2>/dev/null; then
    return 0
  fi
  for attempt in 1 2 3; do
    if git -C "$repository" fetch --no-tags --depth=1 origin "$baseline" &&
      git -C "$repository" cat-file -e "$baseline^{commit}"; then
      return 0
    fi
    if [[ "$attempt" -lt 3 ]]; then
      sleep "$((attempt * 5))"
    fi
  done
  printf 'Could not prepare the offline upgrade baseline %s after 3 attempts.\n' "$baseline" >&2
  return 1
}

prepare_baseline
if [[ "${1:-}" == --prepare-baseline ]]; then
  exit 0
fi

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

record() {
  printf '%s\n' "$1" | tee -a "$report/qa.log"
}

fail() {
  record "$1" >&2
  exit 1
}

same_file() {
  [[ -f "$1" && -f "$2" ]] || fail "$3: one or both files are missing."
  cmp -s "$1" "$2" || fail "$3: the files could not be verified as identical."
}

locate_data_container() {
  local container
  container=$(xcrun simctl get_app_container "$device" "$bundle" data) || fail "Could not locate the app data container $1."
  [[ -d "$container" ]] || fail "Could not access the app data container $1."
  printf '%s\n' "$container"
}

verify_install() {
  local version="$1" installed identifier actual installed_executable built_executable
  installed=$(xcrun simctl get_app_container "$device" "$bundle" app) || fail "Could not locate the installed version $version."
  identifier=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$installed/Info.plist") || fail "Could not read the installed bundle identifier."
  actual=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$installed/Info.plist") || fail "Could not read the installed bundle version."
  [[ "$identifier" == "$bundle" && "$actual" == "$version" ]] || fail "The installed bundle did not match the expected identifier and version $version."
  installed_executable=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$installed/Info.plist") || fail "Could not identify the installed executable for version $version."
  built_executable=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$application/Info.plist") || fail "Could not identify the built executable for version $version."
  same_file "$installed/$installed_executable" "$application/$built_executable" "Executable comparison for version $version"
  record "Installed version $version and executable verified."
}

run_case() {
  local name="$1" output="$2"
  xcodebuild test-without-building -xctestrun "$xctestrun" -destination "$destination" \
    -resultBundlePath "$report/$output.xcresult" -parallel-testing-enabled NO \
    "-only-testing:AppUITests/OpenGymUITests/$name" 2>&1 | \
    awk '/^Test (Case|Suite) |^Executed |^\*\* TEST/ { print; fflush(); next }
      /error:|Testing failed/ { print > "/dev/stderr" }' | tee -a "$report/qa.log" || {
      local codes=("${PIPESTATUS[@]}")
      fail "XCTest $name returned xcodebuild=${codes[0]}, awk=${codes[1]}, tee=${codes[2]}."
    }
  grep -F "Test Case '-[AppUITests.OpenGymUITests $name]' passed" "$report/qa.log" >/dev/null || fail "XCTest did not record a pass for $name."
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
xcrun simctl install "$device" "$application" || fail 'The simulator could not install the baseline app.'
verify_install 84
run_case test5WriteOfflineWorkoutBeforeUpgrade seed
verify_install 84
mirror_relative='Documents/opengym-state.json'
original_container=$(locate_data_container 'after saving the workout in version 84')
original_mirror="$original_container/$mirror_relative"
workout_id=$(fixture_workout_id "$original_mirror") || fail 'Could not verify the synthetic workout in the version 84 mirror.'
cp "$original_mirror" "$work/original-mirror.json"
record 'Version 84 wrote the synthetic workout to the native mirror.'
xcrun simctl terminate "$device" "$bundle" 2>/dev/null || true

mv "$application" "$work/installed-baseline.app"
mv "$work/candidate.app" "$application"
record 'Installing version 85 over version 84.'
xcrun simctl install "$device" "$application" || fail 'The simulator could not install the candidate over the baseline.'
verify_install 85
updated_container=$(locate_data_container 'before opening version 85')
if [[ "$updated_container" != "$original_container" ]]; then
  record 'The simulator data container path changed during the update.'
fi
same_file "$updated_container/$mirror_relative" "$work/original-mirror.json" 'Workout mirror before opening version 85'
record 'The app upgrade preserved the workout mirror before opening version 85.'
run_case test6ReadOfflineWorkoutAfterUpgrade verify
verify_install 85
opened_container=$(locate_data_container 'after opening version 85')
updated_workout_id=$(fixture_workout_id "$opened_container/$mirror_relative") || fail 'Could not verify the synthetic workout in the version 85 mirror.'
[[ "$updated_workout_id" == "$workout_id" ]] || fail 'The synthetic workout identifier changed after opening version 85.'
record 'Version 85 opened the same synthetic workout and persisted its original identifier.'

xcrun swiftc ios/App/App/BudBoostBackupExclusion.swift ios/ci/check-backup-exclusion.swift -o "$work/backup-exclusion-qa"
"$work/backup-exclusion-qa" --simulator-data "$opened_container" --offline-upgrade | tee -a "$report/qa.log"
