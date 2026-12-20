#!/bin/sh
# 把 redrock-web 的計分引擎（純函式）複製到後端 src/comp-engine，讓前後端用同一份原始碼。
# 用法：
#   sh scripts/sync-comp-engine.sh [redrock-web 路徑]            複製（覆蓋 src/comp-engine）；複製後務必跑 node --test src/services/comp/
#   sh scripts/sync-comp-engine.sh --check [redrock-web 路徑]    只檢查：後端副本是否與前端來源逐檔相同，不同就列出差異並以代碼 1 結束（不改任何檔案）
set -e
CHECK=0; [ "$1" = "--check" ] && { CHECK=1; shift; }
WEB="${1:-$HOME/Downloads/redrock-web}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DST="$ROOT/src/comp-engine"
[ -d "$WEB/src/comp/engine" ] || { echo "找不到前端引擎來源：$WEB/src/comp/engine" >&2; exit 2; }

build() { # $1＝輸出目錄（不含 fixtures；fixtures 只在正式複製時更新）
  OUT="$1"; mkdir -p "$OUT"
  for f in constants model scoring rank order standings advance ifscEdit exportRows team index; do cp "$WEB/src/comp/engine/$f.js" "$OUT/$f.js"; done
  sed "s#'../engine/constants.js'#'./constants.js'#" "$WEB/src/comp/migrate/fromNew.js" > "$OUT/fromNew.js"
  echo "export { fromNew } from './fromNew.js';" >> "$OUT/index.js"
  echo '{ "type": "module" }' > "$OUT/package.json"
  sed "s#'../engine/constants.js'#'./constants.js'#" "$WEB/src/comp/migrate/toNew.js" > "$OUT/toNew.js"
}

if [ "$CHECK" = "1" ]; then
  TMP="$(mktemp -d)"; build "$TMP"
  if diff -r -x __fixtures__ -x SOURCE_COMMIT.txt "$TMP" "$DST"; then echo "引擎副本與前端來源一致"; rm -rf "$TMP"; exit 0; fi
  echo "✖ 後端引擎副本與前端來源不一致，請執行 sh scripts/sync-comp-engine.sh 重新同步並跑測試" >&2; rm -rf "$TMP"; exit 1
fi

rm -rf "$DST"; mkdir -p "$DST/__fixtures__"
build "$DST"
cp "$WEB"/src/comp/__fixtures__/legacy-comp2.json "$WEB"/src/comp/__fixtures__/expected-comp2.json "$DST/__fixtures__/"
( cd "$WEB" && git rev-parse --short HEAD ) > "$DST/SOURCE_COMMIT.txt"
echo "已同步，來源 commit：$(cat "$DST/SOURCE_COMMIT.txt")"
