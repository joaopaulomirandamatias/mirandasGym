#!/bin/sh
set -eu

# The same unprivileged user writes these documents and serves them through nginx.
umask 077
directory="${1:-/tmp/budboost-app-links}/.well-known"
mkdir -p "$directory"
android="$directory/assetlinks.json"
ios="$directory/apple-app-site-association"
rm -f "$android" "$ios"

certificates=${BUDBOOST_ANDROID_APP_LINK_SHA256:-}
retired_file=${2:-/etc/nginx/budboost-retired-release-certificate.sha256}
certificate_pattern='([A-Fa-f0-9]{2}:){31}[A-Fa-f0-9]{2}'
case "$certificates" in
    '') ;;
    *[!A-Fa-f0-9:,]*) echo 'BudBoost: invalid Android App Links certificate list' >&2 ;;
    *)
        if printf '%s\n' "$certificates" | grep -Eq "^$certificate_pattern(,$certificate_pattern)*$"; then
            if ! grep -Eq '^[a-f0-9]{64}$' "$retired_file" ||
                printf '%s\n' "$certificates" | tr '[:upper:],' '[:lower:]\n' | tr -d ':' | grep -Fqx -f "$retired_file"; then
                echo 'BudBoost: Android App Links certificate list could not be approved' >&2
            else
                fingerprints=$(printf '%s' "$certificates" | tr '[:lower:]' '[:upper:]' | sed 's/,/","/g')
                printf '[{"relation":["delegate_permission/common.handle_all_urls"],"target":{"namespace":"android_app","package_name":"com.mirandastech.budboost","sha256_cert_fingerprints":["%s"]}}]\n' "$fingerprints" > "$android"
            fi
        else
            echo 'BudBoost: invalid Android App Links certificate list' >&2
        fi
        ;;
esac

identifier=${BUDBOOST_IOS_APP_LINK_IDENTIFIER:-}
case "$identifier" in
    '') ;;
    *[!A-Z0-9.a-z]*) echo 'BudBoost: invalid iOS application identifier' >&2 ;;
    *)
        if printf '%s\n' "$identifier" | grep -Eq '^[A-Z0-9]{10}\.com\.mirandastech\.budboost$'; then
            printf '{"applinks":{"details":[{"appIDs":["%s"],"components":[{"/":"/abrir/desafios"},{"/":"/abrir/rotina"},{"/":"/nfc"}]}]}}\n' "$identifier" > "$ios"
        else
            echo 'BudBoost: invalid iOS application identifier' >&2
        fi
        ;;
esac
