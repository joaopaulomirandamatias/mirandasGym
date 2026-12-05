#!/usr/bin/env bash
set -euo pipefail

app='ios/build/Build/Products/Release-iphonesimulator/BudBoost.app'
bundle='com.mirandastech.budboost'
evidence='ios/build/simulator-smoke'
device_type='com.apple.CoreSimulator.SimDeviceType.iPhone-16'
device=''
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
    if (compatible[0]) process.stdout.write(compatible[0].identifier)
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

echo "Using $runtime with an iPhone 16 simulator."
device=$(xcrun simctl create 'BudBoost smoke' "$device_type" "$runtime")
if [ "$host_arch" = arm64 ]; then
  run_bounded 90 xcrun simctl boot "$device" --arch=x86_64
else
  run_bounded 90 xcrun simctl boot "$device"
fi
run_bounded 360 xcrun simctl bootstatus "$device" -b
echo 'Installing the Release app on the booted simulator.'
run_bounded 240 xcrun simctl install "$device" "$app"
run_bounded 120 xcrun simctl launch "$device" "$bundle"

swiftc scripts/ios-simulator-smoke.swift -o "$evidence/check-entry"
for attempt in $(seq 20); do
  run_bounded 20 xcrun simctl io "$device" screenshot "$evidence/entry.png"
  if "$evidence/check-entry" "$evidence/entry.png"; then
    exit 0
  fi
  sleep 3
done
echo 'The sign-in screen did not render in iOS Simulator.' >&2
exit 1
