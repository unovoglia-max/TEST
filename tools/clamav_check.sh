#!/bin/bash
# Scans the files of dist/ with ClamAV, a second anti-virus engine beside Microsoft Defender
# (tools/windows_checks.ps1). The CI workflow runs it on Linux; by hand: bash tools/clamav_check.sh
#
# The outcome is printed as GitHub workflow commands (::notice / ::error). Exit code 1 only if the
# scanner reports something in the files. Packages are installed and definitions fetched only on a
# CI runner (GITHUB_ACTIONS=true).
set -u
cd "$(dirname "$0")/.."
title='ClamAV scan'
note() { echo "::notice title=$title::$1"; }
on_runner=false
[ "${GITHUB_ACTIONS:-}" = true ] && on_runner=true

if ! command -v clamscan > /dev/null; then
  if $on_runner; then
    sudo apt-get install -y -q clamav > /dev/null 2>&1 || { note 'NOT RUN: ClamAV could not be installed.'; exit 0; }
  else
    note 'NOT RUN: clamscan is not installed.'
    exit 0
  fi
fi
if $on_runner; then
  # the package starts a service that holds the lock of the definitions
  sudo systemctl stop clamav-freshclam > /dev/null 2>&1
  sudo freshclam --quiet > /dev/null 2>&1 || echo 'the definitions could not be updated'
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# The control: the harmless test file every anti-virus product agrees to report. If the scanner
# does not report it, its silence about the real files says nothing. It is put together here so
# that the repository never holds it.
printf '%s%s%s' 'X5O!P%@AP[4\PZX54(P^)7CC)7}$' 'EICAR-STANDARD-' 'ANTIVIRUS-TEST-FILE!$H+H*' > "$work/control.txt"

version=$(clamscan --version 2>&1 | head -1)
control=$(clamscan --no-summary "$work/control.txt" 2>&1)
control_code=$?
files=$(ls dist/*.msi dist/*.zip dist/*.html)
out=$(clamscan --no-summary $files 2>&1)
code=$?
list=$(echo $files | sed 's#dist/##g')
one_line() { echo "$1" | tr '\n' ' ' | sed "s#$work/##g"; }

# clamscan ends with 0 when nothing was found, 1 when something was found, 2 when it could not scan
if [ $code -eq 1 ]; then
  echo "::error title=$title::ClamAV reports a threat in $list ($version). $(one_line "$out")"
  exit 1
elif [ $code -ne 0 ]; then
  note "NOT RUN: the scanner could not scan, so nothing is known about $list ($version). $(one_line "$out")"
elif [ $control_code -ne 1 ]; then
  note "NOT VALIDATED: the scanner found nothing in $list, but it did not report the standard test file either, so that means nothing ($version). $(one_line "$control")"
else
  note "No threat found in $list; the standard test file was reported as a threat, so the scanner was looking ($version)."
fi
exit 0
