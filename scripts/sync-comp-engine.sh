#!/bin/sh
# 把 redrock-web 的計分引擎（純函式）複製到後端 src/comp-engine，讓前後端用同一份原始碼。
# 用法：sh scripts/sync-comp-engine.sh [redrock-web 路徑]；複製後務必執行 node --test src/comp-engine/ 與 src/services/comp/
set -e
WEB="${1:-$HOME/Downloads/redrock-web}"
DST="$(cd "$(dirname "$0")/.." && pwd)/src/comp-engine"
rm -rf "$DST"; mkdir -p "$DST/__fixtures__"
for f in constants model scoring rank order standings advance ifscEdit exportRows index; do cp "$WEB/src/comp/engine/$f.js" "$DST/$f.js"; done
sed "s#'../engine/constants.js'#'./constants.js'#" "$WEB/src/comp/migrate/fromNew.js" > "$DST/fromNew.js"
echo "export { fromNew } from './fromNew.js';" >> "$DST/index.js"
echo '{ "type": "module" }' > "$DST/package.json"
cp "$WEB"/src/comp/__fixtures__/legacy-comp2.json "$WEB"/src/comp/__fixtures__/expected-comp2.json "$DST/__fixtures__/"
sed "s#'../engine/constants.js'#'./constants.js'#" "$WEB/src/comp/migrate/toNew.js" > "$DST/toNew.js"
( cd "$WEB" && git rev-parse --short HEAD ) > "$DST/SOURCE_COMMIT.txt"
echo "已同步，來源 commit：$(cat "$DST/SOURCE_COMMIT.txt")"
