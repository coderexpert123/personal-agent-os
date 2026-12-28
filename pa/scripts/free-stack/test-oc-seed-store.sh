#!/usr/bin/env bash
# oc-seed-store.mjs contract: a new private store gets the model list and the migration ledger,
# never sessions or credentials; without a usable source it leaves no file and still exits 0.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
fail=0; ok(){ if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: want [$2] got [$3]"; fail=1; fi; }
q(){ node --no-warnings -e 'const{DatabaseSync}=require("node:sqlite");const d=new DatabaseSync(process.argv[1]);const s=process.argv[2];if(/^select/i.test(s))console.log(Object.values(d.prepare(s).get()).join("|"));else d.exec(s);d.close()' "$1" "$2"; }
seed(){ node --no-warnings "$HERE/oc-seed-store.mjs" "$@"; }
q "$W/src.db" "CREATE TABLE migration(id text primary key); INSERT INTO migration VALUES('m1'),('m2');
CREATE TABLE kv(key text primary key, value text not null); INSERT INTO kv VALUES('models-dev:catalog','LIST'),('other','x');
CREATE TABLE session(id text); CREATE INDEX s_i ON session(id); INSERT INTO session VALUES('old');
CREATE TABLE credential(id text); INSERT INTO credential VALUES('secret');"
seed "$W/a.db" "$W/src.db"; ok "exit code" 0 $?
ok "model list only" "1|LIST" "$(q "$W/a.db" 'select count(*), max(value) from kv')"
ok "migration ledger" 2 "$(q "$W/a.db" 'select count(*) from migration')"
ok "no sessions" 0 "$(q "$W/a.db" 'select count(*) from session')"
ok "no credentials" 0 "$(q "$W/a.db" 'select count(*) from credential')"
seed "$W/b.db" "$W/missing.db"; ok "no source: exit code" 0 $?
ok "no source: no file" "" "$(ls "$W" | grep '^b' )"
q "$W/src.db" "DELETE FROM kv"; seed "$W/c.db" "$W/src.db"
ok "source without a list: no file" "" "$(ls "$W" | grep '^c')"
echo junk > "$W/bad.db"; seed "$W/d.db" "$W/bad.db"; ok "damaged source: exit code" 0 $?
ok "damaged source: no file" "" "$(ls "$W" | grep '^d')"
[ "$fail" = 0 ] && echo "ALL PASS"; exit $fail
