#!/usr/bin/env bash
set -euo pipefail

app='ios/build/Build/Products/Release-iphonesimulator/BudBoost.app'
bundle='com.mirandastech.budboost'
evidence='ios/build/simulator-smoke'
device_type='com.apple.CoreSimulator.SimDeviceType.iPhone-16'
device=''
diagnostics=''
predicate='subsystem == "com.mirandastech.budboost" AND category == "entry-smoke"'
mkdir -p "$evidence"
test -f "$app/Info.plist"

run_bounded() {
  node -e '
    const { spawnSync } = require("node:child_process")
    const [seconds, command, ...args] = process.argv.slice(1)
    const result = spawnSync(command, args, { timeout: Number(seconds) * 1000, stdio: "inherit" })
    if (result.error) throw result.error
    process.exit(result.status ?? 1)
  ' "$@"
}

cleanup() {
  if [ -n "$device" ]; then
    if [ -n "$diagnostics" ]; then
      kill "$diagnostics" 2>/dev/null || true
      if ! grep -q 'probe-installed' "$evidence/entry-startup.log"; then
        run_bounded 12 xcrun simctl spawn "$device" log show --last 20m --style compact \
          --predicate "$predicate" >> "$evidence/entry-startup.log" 2>&1 || true
      fi
    fi
    run_bounded 30 xcrun simctl shutdown "$device" || true
    run_bounded 30 xcrun simctl delete "$device" || true
  fi
}
trap cleanup EXIT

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
run_bounded 120 xcrun simctl launch "$device" "$bundle" -BudBoostEntrySmoke

started=$SECONDS
for attempt in $(seq 20); do
  run_bounded 20 xcrun simctl io "$device" screenshot "$evidence/entry.png"
  if run_bounded 15 "$evidence/check-entry" "$evidence/entry.png"; then
    echo "Sign-in verified in $((SECONDS - started)) seconds after launch."
    exit 0
  fi
  sleep 3
done
echo "The sign-in screen did not render in iOS Simulator after $((SECONDS - started)) seconds." >&2
exit 1
