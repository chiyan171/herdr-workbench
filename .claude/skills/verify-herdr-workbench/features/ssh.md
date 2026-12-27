# SSH machines

Files, Editor, Git, Search, Documents and Sessions work on another computer over SSH. The test machine is `sshbox.sh`: an sshd on this Mac with its own key, home and Herdr core.

## Sub-features

- `ssh-attach` adds a machine and opens a space on it.
- `ssh-edit` opens, edits and saves a remote file.
- `ssh-files` renames, deletes and copies remote files.
- `ssh-git` shows and commits a remote repo.
- `ssh-offline` says so when the link is down, and changes nothing.
- `ssh-queue` keeps what is queued for an agent on a machine that is away.
- `ssh-port` opens a port of the machine in the browser here, through an SSH tunnel in an hc terminal of its own.
- `ssh-session` gives this person a separate session on a shared machine.

## How to get to it (user POV)

- Workbench add entry points (`Add machine…` in Spaces/side menus and the `⚠` icon) route to `machine-add-isolated` (defaulting to `--session <slug>`); built-in Settings → Machines opens via `管理 Machines…`. `sshbox.sh add` omits `--session` so `box` uses shared `default` (allowing `专属 Session 隔离…` testing). Its spaces appear in the sidebar under its name.
- In a space on that machine, use the same keys as on this computer.

## Driving it with verify.mjs

Preconditions:

- `X=.claude/skills/verify-herdr-workbench/sshbox.sh`, `bash $X up`, fresh `node $V up`, `bash $X add`, then wait 5 s: Herdr does not know the machine at once.
- `Q=~/.cache/wb-verify/box/home/remote-demo` is the remote repo. `printf 'one\n' > $Q/a.txt`.
- `node $V do space.new '{"name":"rem","machine":"box","folder":"'$HOME'/.cache/wb-verify/box/home/remote-demo"}'`, wait 2 s.

- **Edit and save.** `node $V key cmd-o`, wait 1.5 s, `node $V type a.txt`, wait 1.5 s, `node $V key enter`, `node $V key cmd-down`, `node $V type "MINE"`, `node $V key cmd-s`. `cat $Q/a.txt` has `MINE` and the status bar says `SSH`.
- **Changed by someone else.** Type more, write other text to the file from a shell, `node $V key cmd-s`. The bar `This file changed on disk` shows and the other text is still on disk.
- **Cut and restore.** `bash $X cut`, type, `node $V key cmd-s`: `Couldn't save`, the disk is unchanged, the text stays `Unsaved`. `bash $X restore`, wait 12 s, save again: it is written.
- **Queue while away.** Queue three prompts for an agent on the box behind a draft (see [agents.md](agents.md)). `bash $X cut`, `node $V hc server stop`, wait 12 s: the queue file still has all three, `paused`, and the dialog says `不在线`. `bash $X restore`, wait 20 s: still three, still paused, nothing in the box's `stub-agent.log`. A cut alone changes nothing: Herdr goes on listing the terminals of a machine that is away until this computer's core restarts.
- **Git.** `node $V do tabs-names.toggle-git`, `node $V see "remote-demo"`. The changes of the remote repo show.
- **Close tabs.** Press `cmd-w` several times fast. Only tabs close; the space keeps one.
- **Sessions.** `node $V do tab.new '{"name":"Sessions","mod":"session-manager"}'`. The list is headed `box` and shows the sessions in the remote home.
- **Separate session.** `node $V restart` with the box attached. Open the machine's menu, `专属 Session 隔离…`, type a name, Enter. `node $V hc machine ls` shows it under `session`, and the machine keeps its pin and group. The dialog and Enter were driven; the menu row is **Not driven yet**.
- **A port of the machine.** `node $V hc send box/t1 'node dev.mjs'` with a server on 5173, `node $V do spaces-sidebar.dev-servers`, `node $V key enter`, `node $V shot x` (the screen draws only when asked). A tab `box:5173` opens and the server logs `GET /`. `node $V hc ls` shows the terminal `tunnel-5173-…`; `ps -axo command= | grep 'ssh -N -T -L'` shows the ssh. The box is this Mac, so the port here gets another number.
  - Opening it again adds no second tunnel. `tab.close` ends it, `node $V restart` too: the tab is still there and says the tunnel is closed, and `node $V do web-viewer.reload` connects again.
  - `bash $X cut`: the tab hides the page and says so. `kill -STOP` the `tunnel.mjs` for 23 s, then `-CONT`: it takes this for a sleep and ends.
  - A click on `http://localhost:5173` in the machine's terminal is **Not driven yet**: a click with cmd needs the test window in front of the person's. The Space's right-click menu, the drop (`sshbox.sh cut`) and 重新连接 (after `restore`) are driven. `tests/dev-servers.property.test.mjs` calls its handler.
- **Right-click rename, delete, download.** **Not driven yet**: they need an unlocked screen.
- **Finish.** `node $V down`, then `bash $X down`.

## Gotchas

- A Markdown file opens as a preview, so typing does nothing. Use a text file.
- `hc exec` keeps only the first 8 MB of output and still exits 0, and refuses more than 8 MB of input. Downloads and uploads in Files, documents (PDF, Office) and the editor's previews (pictures, big CSV and text) go in pieces: the first two compare `cksum`, previews the size.
- With the screen locked the machine list is not refreshed, so a machine that is back can still say `asleep`, `connecting` or `unreachable`. Ask `node $V hc machine ls`.
- The box shares this disk. To prove a change was made there and not here, cut the link first: nothing under `$Q` may change.
- A machine added with `--via` gets a tunnel only when that command is `ssh`. `ssh` here would ask for a password in the tunnel's terminal: after 4 s the window shows it.
- A tunnel says 已通 only when `ssh -v` says that the session has begun, not when something answers at the port here. An `ssh` that prints no `-v` line at all is believed after 3 s if the port answers.
- The notice that a tunnel dropped waits until the window can be seen, so it does not come while the screen is locked.
- Each `up` is a new computer to the box, so its spaces stay and the sidebar may say that several people share it.
- The box still has `/usr/bin/python3`, but no `rg`.
- `LINT-SSH-TIMEOUT-1` (`scripts/lint-invariants.mjs`) enforces remote `hc get` timeout `>= 10000ms`, pre-await snapshot on `matchesArmedConfirm`, and remote-branching quiet timers in `typed-screen.mjs`.
