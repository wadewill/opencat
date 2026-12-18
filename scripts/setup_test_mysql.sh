#!/usr/bin/env bash
# Starts an isolated MySQL 8 test instance under /tmp/opencat-mysql-test.
# This never touches the user's system MySQL data directory or service.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${ROOT_DIR}/.." && pwd)"

BASE_DIR="${OPENCAT_TEST_MYSQL_DIR:-/tmp/opencat-mysql-test}"
DATA_DIR="${BASE_DIR}/data"
SOCKET="${BASE_DIR}/mysql.sock"
PID_FILE="${BASE_DIR}/mysql.pid"
LOG_FILE="${BASE_DIR}/mysqld.log"
CONF_FILE="${BASE_DIR}/my.cnf"
PORT="${OPENCAT_TEST_MYSQL_PORT:-3307}"
DB_USER="${OPENCAT_TEST_MYSQL_USER:-opencat}"
DB_PASS="${OPENCAT_TEST_MYSQL_PASS:-opencat_local_test_password}"

find_mysql_bin_dir() {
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
    if [[ -n "${candidate}" && -x "${candidate}/mysqld" ]]; then
      echo "${candidate}"
      return 0
    fi
  done
  return 1
}

if ! BIN_DIR="$(find_mysql_bin_dir)"; then
  echo "MySQL 8 binaries were not found. Install with: brew install mysql@8.4" >&2
  exit 1
fi

MYSQLD="${BIN_DIR}/mysqld"
MYSQL="${BIN_DIR}/mysql"
MYSQLADMIN="${BIN_DIR}/mysqladmin"
MYSQL_VERSION="$("${MYSQLD}" --version)"
echo "Using ${MYSQL_VERSION} (${BIN_DIR})"

case "${MYSQL_VERSION}" in
  *"Ver 8."*) ;;
  *)
    echo "Expected MySQL 8.x, but found: ${MYSQL_VERSION}" >&2
    exit 1
    ;;
esac

mkdir -p "${BASE_DIR}"

cat > "${CONF_FILE}" <<EOF
[mysqld]
datadir=${DATA_DIR}
pid-file=${PID_FILE}
socket=${SOCKET}
port=${PORT}
bind-address=127.0.0.1
mysqlx=0
character-set-server=utf8mb4
collation-server=utf8mb4_unicode_ci
log-error=${LOG_FILE}
skip-log-bin
max_connections=150
local_infile=0

[client]
socket=${SOCKET}
port=${PORT}
default-character-set=utf8mb4
EOF

if [[ ! -d "${DATA_DIR}/mysql" ]]; then
  echo "Initializing isolated data directory at ${DATA_DIR}..."
  mkdir -p "${DATA_DIR}"
  "${MYSQLD}" --defaults-file="${CONF_FILE}" --initialize-insecure \
    --datadir="${DATA_DIR}" --basedir="$(dirname "${BIN_DIR}")" \
    --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci
fi

is_running() {
  [[ -f "${PID_FILE}" ]] && kill -0 "$(cat "${PID_FILE}")" 2>/dev/null
}

if is_running; then
  echo "Isolated MySQL test instance is already running (PID $(cat "${PID_FILE}"))."
else
  # Remove stale socket/PID files left by an unclean shutdown.
  rm -f "${SOCKET}" "${SOCKET}.lock" "${PID_FILE}"
  echo "Starting isolated MySQL test instance on 127.0.0.1:${PORT}..."
  "${MYSQLD}" --defaults-file="${CONF_FILE}" --daemonize \
    --datadir="${DATA_DIR}" --basedir="$(dirname "${BIN_DIR}")" \
    --port="${PORT}" --socket="${SOCKET}" --pid-file="${PID_FILE}" \
    >/dev/null 2>&1

  for _ in $(seq 1 100); do
    if "${MYSQLADMIN}" --no-defaults --socket="${SOCKET}" --user=root ping --silent >/dev/null 2>&1; then
      break
    fi
    if [[ -f "${PID_FILE}" ]] && ! is_running; then
      echo "mysqld exited during startup. Last log lines:" >&2
      tail -n 40 "${LOG_FILE}" >&2 || true
      exit 1
    fi
    sleep 0.2
  done
  if ! "${MYSQLADMIN}" --no-defaults --socket="${SOCKET}" --user=root ping --silent >/dev/null 2>&1; then
    echo "Timed out waiting for isolated MySQL. Last log lines:" >&2
    tail -n 40 "${LOG_FILE}" >&2 || true
    exit 1
  fi
fi

# Provision the test account idempotently through the dedicated socket.
escape_sql() { printf "%s" "$1" | sed "s/'/''/g"; }
USER_SQL="$(escape_sql "${DB_USER}")"
PASS_SQL="$(escape_sql "${DB_PASS}")"
"${MYSQL}" --no-defaults --socket="${SOCKET}" --user=root --default-character-set=utf8mb4 <<SQL
CREATE DATABASE IF NOT EXISTS opencat_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS '${USER_SQL}'@'127.0.0.1' IDENTIFIED BY '${PASS_SQL}';
CREATE USER IF NOT EXISTS '${USER_SQL}'@'localhost' IDENTIFIED BY '${PASS_SQL}';
ALTER USER '${USER_SQL}'@'127.0.0.1' IDENTIFIED BY '${PASS_SQL}';
ALTER USER '${USER_SQL}'@'localhost' IDENTIFIED BY '${PASS_SQL}';
GRANT ALL PRIVILEGES ON \`opencat_test\`.* TO '${USER_SQL}'@'127.0.0.1';
GRANT ALL PRIVILEGES ON \`opencat_test\`.* TO '${USER_SQL}'@'localhost';
GRANT ALL PRIVILEGES ON \`opencat_tmp_%\`.* TO '${USER_SQL}'@'127.0.0.1';
GRANT ALL PRIVILEGES ON \`opencat_tmp_%\`.* TO '${USER_SQL}'@'localhost';
GRANT PROCESS ON *.* TO '${USER_SQL}'@'127.0.0.1';
GRANT PROCESS ON *.* TO '${USER_SQL}'@'localhost';
FLUSH PRIVILEGES;
SQL

echo "Seeding opencat_test..."
"${MYSQL}" --no-defaults --socket="${SOCKET}" --user=root --default-character-set=utf8mb4 \
  < "${ROOT_DIR}/seed_test_mysql.sql"

echo "Isolated MySQL 8 test instance is ready (127.0.0.1:${PORT}, socket ${SOCKET})."
"${MYSQL}" --no-defaults --socket="${SOCKET}" --user=root -N -B -e \
  "SELECT CONCAT('benchmark_wide_10k=', COUNT(*)) FROM opencat_test.benchmark_wide_10k; SELECT CONCAT('users_cjk=', COUNT(*)) FROM opencat_test.users_cjk; SELECT CONCAT('server_version=', VERSION());"

echo "Connection: host=127.0.0.1 port=${PORT} user=${DB_USER} password=${DB_PASS} database=opencat_test"
