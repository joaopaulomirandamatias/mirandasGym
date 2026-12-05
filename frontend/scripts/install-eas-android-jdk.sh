#!/usr/bin/env bash
set -eu

if [ "${EAS_BUILD_RUNNER:-}" = 'local-build-plugin' ] && [ "${EAS_BUILD_PROFILE:-}" = 'android-emulator' ] &&
   [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/javac" ] &&
   "$JAVA_HOME/bin/javac" -version 2>&1 | grep -Eq '^javac 21(\.|$)'; then
  set-env JAVA_HOME "$JAVA_HOME"
  exit 0
fi

jdk_dir="$HOME/.budboost-jdk-21"
archive="$(mktemp)"
trap 'rm -f "$archive"' EXIT
curl --fail --silent --show-error --location --retry 2 -o "$archive" \
  'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz'
printf '%s  %s\n' bb8a93f9ae6e7a693b2b721e85dbeff26ae1a77447985a8d7afcdd9c7cf6222e "$archive" | sha256sum -c -
mkdir -p "$jdk_dir"
tar -xzf "$archive" -C "$jdk_dir" --strip-components=1
"$jdk_dir/bin/javac" -version
set-env JAVA_HOME "$jdk_dir"
