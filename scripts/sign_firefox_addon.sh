#!/bin/bash
# Has Mozilla sign the Firefox add-on, so that Firefox keeps it after a restart.
# The result goes to signed/firefox.xpi; the next build puts it into the app.
#
# You need a (free) account and an API key from
#   https://addons.mozilla.org/developers/addon/api/key/
# usage: AMO_JWT_ISSUER=user:… AMO_JWT_SECRET=… scripts/sign_firefox_addon.sh
#
# This uploads the add-on to Mozilla. "unlisted": it does not appear in the store.
# Mozilla signs every version number only once; raise it in the manifest first.
# By hand, or for the public store: docs/FIREFOX_LISTING.md
set -euo pipefail
cd "$(dirname "$0")/.."
: "${AMO_JWT_ISSUER:?set AMO_JWT_ISSUER, see the top of this file}" "${AMO_JWT_SECRET:?set AMO_JWT_SECRET, see the top of this file}"
export WEB_EXT_API_KEY="$AMO_JWT_ISSUER" WEB_EXT_API_SECRET="$AMO_JWT_SECRET"   # not on the command line, where other programs see them
OUT="$(mktemp -d)"; trap 'rm -rf "$OUT"' EXIT
npx --yes web-ext@10 lint --source-dir firefox-extension --ignore-files README.md
npx --yes web-ext@10 sign --channel=unlisted --source-dir firefox-extension --ignore-files README.md --artifacts-dir "$OUT"
mkdir -p signed; mv "$OUT"/*.xpi signed/firefox.xpi
echo "signed/firefox.xpi is ready. Now run scripts/build_release.sh"
