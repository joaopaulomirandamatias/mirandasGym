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

echo "Simulator host architecture: $(uname -m)"
xcodebuild -version
if [ "$(uname -m)" = arm64 ]; then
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
    const compatible = ios.filter(runtime => runtime.isAvailable && Number.parseInt(runtime.version, 10) >= 18 &&
      runtime.supportedArchitectures?.includes("x86_64"))
    compatible.sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }))
    if (compatible[0]) process.stdout.write(compatible[0].identifier)
  '
}

runtime=$(pick_runtime)
if [ -z "$runtime" ]; then
  sdk=$(xcrun --sdk iphonesimulator --show-sdk-version)
  echo "Installing the Apple iOS $sdk universal Simulator runtime."
  run_bounded 1200 xcodebuild -downloadPlatform iOS -buildVersion "$sdk" -architectureVariant universal
  runtime=$(pick_runtime)
fi
if [ -z "$runtime" ]; then
  echo 'No available iOS Simulator runtime supports x86_64.' >&2
  exit 1
fi

echo "Using $runtime with an iPhone 16 simulator."
device=$(xcrun simctl create 'BudBoost smoke' "$device_type" "$runtime")
run_bounded 90 xcrun simctl boot "$device" --arch=x86_64
run_bounded 180 xcrun simctl bootstatus "$device" -b
run_bounded 90 xcrun simctl install "$device" "$app"
run_bounded 60 xcrun simctl launch "$device" "$bundle"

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
