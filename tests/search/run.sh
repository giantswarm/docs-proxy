#!/bin/sh
# Runs the /searchapi gateway integration test: builds docs-proxy, starts it
# with OpenSearch and fixture indices, runs the checks and cleans up. On
# failure it prints the containers' logs.
set -eu
cd "$(dirname "$0")"
compose="docker compose -p docs-proxy-search-test -f compose.yaml"
trap '$compose down -v >/dev/null 2>&1' EXIT
$compose up -d --build sitesearch-app docs-app coredns.kube-system.svc.cluster.local docs-proxy
if ! $compose run --rm tests; then
    $compose logs || true
    exit 1
fi

# The test container cannot see the proxy's stdout, so the access log checks
# run here. The canaries come from test_gateway.py.
log=$($compose logs --no-log-prefix docs-proxy)
fail=0
if echo "$log" | grep -q "searchquerycanary"; then
    echo "FAIL: a /searchapi query reached the log" >&2
    echo "$log" | grep "searchquerycanary" >&2
    fail=1
fi
if ! echo "$log" | grep -q "GET /searchapi/ HTTP/1.1"; then
    echo "FAIL: no /searchapi line in the access log" >&2
    fail=1
fi
if ! echo "$log" | grep -q "otherquerycanary"; then
    echo "FAIL: another path stopped logging its query string" >&2
    fail=1
fi
[ "$fail" -eq 0 ] || exit 1
