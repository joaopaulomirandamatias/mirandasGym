#!/usr/bin/env bash
set -euo pipefail

app='ios/build/Build/Products/Release-iphonesimulator/BudBoost.app'
bundle='com.mirandastech.budboost'
evidence='ios/build/simulator-smoke'
screenshot="$evidence/entry.png"
candidate="$evidence/entry-next.png"
device_type='com.apple.CoreSimulator.SimDeviceType.iPhone-16'
device=''
diagnostics=''
predicate='subsystem == "com.mirandastech.budboost" AND category == "entry-smoke"'
mkdir -p "$evidence"
test -f "$app/Info.plist"
rm -f -- "$screenshot" "$candidate" "$evidence/entry-startup.log"

run_bounded() {
  node -e '
    const { spawnSync } = require("node:child_process")
    const [seconds, command, ...args] = process.argv.slice(1)
    const result = spawnSync(command, args, { timeout: Number(seconds) * 1000, killSignal: "SIGKILL", stdio: "inherit" })
    if (result.error?.code === "ETIMEDOUT") {
      console.error(`${command} timed out after ${seconds}s.`)
      process.exit(124)
    }
    if (result.error) throw result.error
    process.exit(result.status ?? 1)
  ' "$@"
}

cleanup() {
  local result=$?
  local stages
  rm -f -- "$candidate"
  if [ -n "$device" ]; then
    if [ -n "$diagnostics" ]; then
      kill "$diagnostics" 2>/dev/null || true
      if ! grep -q 'probe-installed' "$evidence/entry-startup.log"; then
        run_bounded 12 xcrun simctl spawn "$device" log show --last 20m --style compact \
          --predicate "$predicate" >> "$evidence/entry-startup.log" 2>&1 || true
      fi
      if [ "$result" -ne 0 ]; then
        # Keep evidence in the job log even when the artifact upload fails. Only report probe stages.
        stages=$(sed -nE 's/^(.*\] )?(probe-installed|document-start|document-ready|bridge-available|root-rendered|root-still-empty|boot-visible-after-timeout|script-error|asset-error|promise-rejected)$/\2/p' \
          "$evidence/entry-startup.log" | awk '!seen[$0]++' || true)
        if [ -n "$stages" ]; then
          printf '%s\n' "$stages" | sed 's/^/Startup stage: /' >&2
        else
          echo 'No startup stages recorded.' >&2
        fi
      fi
    fi
    run_bounded 30 xcrun simctl shutdown "$device" || true
    run_bounded 30 xcrun simctl delete "$device" || true
  fi
}
trap cleanup EXIT

complete_png() {
  [ -s "$1" ] && node -e '
    const png = require("node:fs").readFileSync(process.argv[1])
    const complete = png.length >= 45 && png.subarray(0, 16).toString("hex") === "89504e470d0a1a0a0000000d49484452" &&
      png.subarray(-12).toString("hex") === "0000000049454e44ae426082"
    process.exit(complete ? 0 : 1)
  ' "$1"
}

run_in_window() {
  local maximum=$1
  shift
  local remaining=$((deadline - SECONDS))
  if [ "$remaining" -le 0 ]; then return 124; fi
  if [ "$remaining" -gt "$maximum" ]; then remaining=$maximum; fi
  run_bounded "$remaining" "$@"
}

host_arch=$(uname -m)
echo "Simulator host architecture: $host_arch"
xcodebuild -version
if [ "$host_arch" = arm64 ]; then
  if ! run_bounded 10 /usr/bin/arch -x86_64 /usr/bin/uname -m; then
    echo 'Rosetta is unavailable on this build worker.' >&2
    exit 1
  fi
fi

pick_runtime() {
  xcrun simctl list runtimes -j | node -e '
    const { runtimes } = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
    const ios = runtimes.filter(runtime => runtime.identifier.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-"))
    for (const { name, supportedArchitectures, isAvailable } of ios) {
      console.error(name, supportedArchitectures?.join(",") || "unknown architecture", isAvailable ? "available" : "unavailable")
    }
    // CoreSimulator can resolve a duplicate runtime ID to the installed arm64 variant.
    const armOnly = new Set(ios.filter(runtime => runtime.isAvailable &&
      !runtime.supportedArchitectures?.includes("x86_64")).map(runtime => runtime.identifier))
    const compatible = ios.filter(runtime => runtime.isAvailable && Number.parseInt(runtime.version, 10) >= 18 &&
      runtime.supportedArchitectures?.includes("x86_64") && !armOnly.has(runtime.identifier))
    compatible.sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }))
    const preferred = process.env.BUDBOOST_IOS_SMOKE_RUNTIME
    const picked = compatible.find(runtime => runtime.version === preferred) ?? compatible[0]
    if (picked) process.stdout.write(picked.identifier)
  '
}

runtime=$(pick_runtime)
runtime_version=${BUDBOOST_IOS_SIMULATOR_RUNTIME_VERSION:-}
if [ -z "$runtime" ] && [ -n "$runtime_version" ]; then
  if ! [[ "$runtime_version" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]]; then
    echo 'BUDBOOST_IOS_SIMULATOR_RUNTIME_VERSION must be an iOS version.' >&2
    exit 1
  fi
  echo "Installing the Apple iOS $runtime_version universal Simulator runtime."
  run_bounded 1200 xcodebuild -downloadPlatform iOS -buildVersion "$runtime_version" -architectureVariant universal
  runtime=$(pick_runtime)
fi
if [ -z "$runtime" ]; then
  echo 'No unambiguous iOS Simulator runtime supports x86_64.' >&2
  exit 1
fi

test -s "$app/public/index.html"
run_bounded 240 swiftc scripts/ios-simulator-smoke.swift -o "$evidence/check-entry"
echo "Using $runtime with an iPhone 16 simulator."
started=$SECONDS
device=$(xcrun simctl create 'BudBoost smoke' "$device_type" "$runtime")
if [ "$host_arch" = arm64 ]; then
  run_bounded 90 xcrun simctl boot "$device" --arch=x86_64
else
  run_bounded 90 xcrun simctl boot "$device"
fi
run_bounded 360 xcrun simctl bootstatus "$device" -b
echo "Simulator booted in $((SECONDS - started)) seconds."
echo 'Installing the Release app on the booted simulator.'
started=$SECONDS
run_bounded 240 xcrun simctl install "$device" "$app"
echo "App installed in $((SECONDS - started)) seconds."
xcrun simctl spawn "$device" log stream --style compact \
  --predicate "$predicate" \
  > "$evidence/entry-startup.log" 2>&1 &
diagnostics=$!
echo 'Launching the Release app.'
launch_status=0
run_bounded 120 xcrun simctl launch "$device" "$bundle" -BudBoostEntrySmoke || launch_status=$?
if [ "$launch_status" -eq 124 ]; then
  echo 'The simulator did not acknowledge launch. Retrying once.'
  launch_status=0
  run_bounded 120 xcrun simctl launch "$device" "$bundle" -BudBoostEntrySmoke || launch_status=$?
fi
case "$launch_status" in
  0) ;;
  124) echo 'Launch is unconfirmed. Checking the actual simulator screen.' ;;
  *) echo "Simulator launch failed with exit $launch_status." >&2; exit "$launch_status" ;;
esac

started=$SECONDS
deadline=$((started + 270))
captures=0
capture_failures=0
ocr_timeouts=0
ocr_errors=0
no_match=0
review_pending=false

check_entry() {
  local status
  if run_in_window 60 "$evidence/check-entry" "$screenshot"; then return 0; else status=$?; fi
  if [ "$status" -ne 124 ] || [ "$SECONDS" -ge "$deadline" ]; then return "$status"; fi
  ocr_timeouts=$((ocr_timeouts + 1))
  echo 'Retrying OCR on the same complete screenshot.'
  run_in_window 60 "$evidence/check-entry" "$screenshot"
}

for ((attempt = 1; attempt <= 12 && SECONDS < deadline; attempt++)); do
  rm -f -- "$candidate"
  capture_status=0
  run_in_window 45 xcrun simctl io "$device" screenshot "$candidate" || capture_status=$?
  # A failed capture may have left a partial PNG. Keep the last complete image in place.
  if [ "$capture_status" -ne 0 ]; then
    capture_failures=$((capture_failures + 1))
    echo "Screenshot attempt $attempt exited $capture_status."
  fi
  if { [ "$capture_status" -eq 0 ] || [ ! -f "$screenshot" ]; } && complete_png "$candidate"; then
    mv -f -- "$candidate" "$screenshot"
    captures=$((captures + 1))
    review_pending=true
  elif [ "$capture_status" -eq 0 ]; then
    capture_failures=$((capture_failures + 1))
    echo "Screenshot attempt $attempt returned an incomplete PNG."
  fi

  ocr_status=0
  if "$review_pending"; then
    check_entry || ocr_status=$?
  fi
  if "$review_pending" && [ "$ocr_status" -eq 0 ]; then
    echo "Sign-in verified in $((SECONDS - started)) seconds of screen checks."
    exit 0
  fi
  case "$ocr_status" in
    1) no_match=$((no_match + 1)); review_pending=false ;;
    124) ocr_timeouts=$((ocr_timeouts + 1)) ;;
    0) ;;
    *) ocr_errors=$((ocr_errors + 1)); echo "OCR exited $ocr_status." ;;
  esac
  if [ "$attempt" -lt 12 ] && [ "$((deadline - SECONDS))" -gt 5 ]; then sleep 5; fi
done
echo "Portuguese sign-in could not be verified after $((SECONDS - started))s ($captures complete screenshots, $capture_failures capture failures, $ocr_timeouts OCR timeouts, $ocr_errors OCR errors, $no_match screenshots without all expected text)." >&2
if [ -f "$screenshot" ]; then echo "Last complete screenshot: $screenshot" >&2; fi
echo "Startup diagnostics: $evidence/entry-startup.log" >&2
exit 1
