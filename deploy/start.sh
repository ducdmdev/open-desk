#!/bin/sh
set -eu
APP_VERSION="${APP_VERSION:-$(cat /app/VERSION)}"
export APP_VERSION
exec "$@"
