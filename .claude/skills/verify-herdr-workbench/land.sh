#!/bin/sh
# Gives a running test window a GitHub (o/r) and a GitLab (g/r) that take pushes and pull requests, and a branch that was
# never pushed. usage: WBV_DIR=... sh land.sh   (from the repo root). What they know is in $WBV_DIR/review.json.
set -e
W=${WBV_DIR:-$HOME/.cache/wb-verify/run}; D=$W/home/demo; mkdir -p "$W/srv/o" "$W/srv/g"
export GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL=a@example.com GIT_COMMITTER_NAME=a GIT_COMMITTER_EMAIL=a@example.com
git -C "$D" branch -M main
for r in o/r g/r; do git clone -q --bare "$D" "$W/srv/$r.git"; done
printf '#!/bin/sh\nfor last; do :; done\ncmd=${last%%%% *}; at=${last#*\\'"'"'}\nexec "$cmd" "%s/srv/${at%%\\'"'"'}"\n' "$W" > "$W/ssh.sh"; chmod +x "$W/ssh.sh"
git -C "$D" config core.sshCommand "$W/ssh.sh"; git -C "$D" config ssh.variant ssh
git -C "$D" remote add origin git@github.com:o/r.git; git -C "$D" remote add lab git@gitlab.com:g/r.git
git -C "$D" fetch -q --all; git -C "$D" checkout -q -b feat/answer
echo 'export const answer = 42;' > "$D/src/answer.js"; git -C "$D" add -A; git -C "$D" commit -qm "feat: keep the answer in one place"
echo 'export const question = "?";' >> "$D/src/answer.js"; git -C "$D" commit -qam "feat: ask the question"
node -e 'const [, W] = process.argv, repo = (id, p) => ({ id, bare: `${W}/srv/${p}.git`, parent: null, default: "main", people: ["me", "bob", "eve"] });
require("fs").writeFileSync(`${W}/review.json`, JSON.stringify({ me: "me", repo: "-", number: 0, log: [], faults: [], next: 12, pulls: [], repos: { "o/r": repo(70, "o/r"), "g/r": repo(71, "g/r") } }));' "$W"
for p in gh glab; do printf '#!/bin/sh\nFORGE_STATE="%s" exec "%s" "%s" %s "$@"\n' "$W/review.json" "$(command -v node)" "$PWD/tests/forge-stub.mjs" $p > "$W/bin/$p"; chmod +x "$W/bin/$p"; done
