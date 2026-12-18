#!/usr/bin/env bash
# Gracefully stops the isolated OpenCat MySQL test instance.
set -euo pipefail

BASE_DIR="${OPENCAT_TEST_MYSQL_DIR:-/tmp/opencat-mysql-test}"
SOCKET="${BASE_DIR}/mysql.sock"
PID_FILE="${BASE_DIR}/mysql.pid"

find_mysqladmin() {
  local candidate
  for candidate in \
    "${OPENCAT_TEST_MYSQL_BIN_DIR:-}" \
    "/opt/homebrew/opt/mysql@8.4/bin" \
    "/opt/homebrew/opt/mysql@8.0/bin" \
    "/usr/local/opt/mysql@8.4/bin" \
    "/usr/local/opt/mysql@8.0/bin" \
    "/opt/homebrew/opt/mysql/bin" \
    "/usr/local/opt/mysql/bin" \
    "/usr/local/mysql/bin"; do
    if [[ -n "${candidate}" && -x "${candidate}/mysqladmin" ]]; then
      echo "${candidate}/mysqladmin"
      return 0
    fi
  done
  return 1
}

if [[ ! -f "${PID_FILE}" ]] || ! kill -0 "$(cat "${PID_FILE}")" 2>/dev/null; then
  echo "OpenCat MySQL test instance is not running."
  rm -f "${PID_FILE}" "${SOCKET}" "${SOCKET}.lock"
  exit 0
fi

if MYSQLADMIN="$(find_mysqladmin)"; then
  "${MYSQLADMIN}" --no-defaults --socket="${SOCKET}" --user=root shutdown >/dev/null 2>&1 || true
fi

for _ in $(seq 1 50); do
  if ! kill -0 "$(cat "${PID_FILE}" 2>/dev/null || echo 0)" 2>/dev/null; then
    break
  fi
  sleep 0.2
done

if [[ -f "${PID_FILE}" ]] && kill -0 "$(cat "${PID_FILE}")" 2>/dev/null; then
  kill "$(cat "${PID_FILE}")" 2>/dev/null || true
fi

rm -f "${PID_FILE}" "${SOCKET}" "${SOCKET}.lock"
echo "OpenCat MySQL test instance stopped. Data remains in ${BASE_DIR}/data (delete it for a clean reset)."
