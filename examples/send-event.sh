#!/usr/bin/env sh
# Send one event to a running HookRelay. Usage:
#   HOOKRELAY_URL=http://127.0.0.1:8080 HOOKRELAY_API_KEY=hr_... ./examples/send-event.sh order.created '{"order_id":"ord_1"}'
set -eu
TYPE="${1:-order.created}"
DATA="${2:-{\"order_id\":\"ord_example\"\}}"
curl -sS -X POST "${HOOKRELAY_URL:-http://127.0.0.1:8080}/api/v1/events" \
  -H "Authorization: Bearer ${HOOKRELAY_API_KEY:?set HOOKRELAY_API_KEY}" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(date +%s)-$$" \
  -d "{\"type\":\"${TYPE}\",\"data\":${DATA}}"
echo
