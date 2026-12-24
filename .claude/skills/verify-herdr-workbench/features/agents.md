# Agents: queue, profiles, handoff, compact, unread, usage, hidden names

Small tools around running agents: prompts that wait until an agent is free, saved ways to start one, handing work to another, compacting, unread marks, usage figures, and made-up names for screenshots.

## Sub-features

- `agent-queue` holds prompts per terminal and sends them in order when the agent is idle.
- `agent-profiles` starts an agent with saved arguments and environment.
- `agent-handoff` packs the terminal's text and the Git state for another agent.
- `agent-compact` sends the agent its compact command.
- `agent-unread` marks an idle agent as not read yet.
- `agent-usage` shows tokens and limits by project and model.
- `hide-names` replaces names of spaces, tabs, branches and machines.

## How to get to it (user POV)

- `Queue`, `Handoff` and the compact icon are in the header of a terminal pane.
- `cmd-alt-k` compacts, `cmd-shift-u` opens usage, `cmd-shift-h` hides names. The rest is in the palette, `cmd-shift-p`.

## Driving it with verify.mjs

Preconditions:

- Fresh `up`. `D=~/.cache/wb-verify/run`, `L=$D/home/stub-agent.log`, `Q=$D/home/.config/herdr-app/data/agent-orchestrator/queues.json`.

- **Open the queue.** `node $V do agent-orchestrator.queue`, `node $V key tab`, `node $V type "next task"`, `node $V shot queue`. The text is in the box. Without the Tab the box has no focus.
- **Add to the queue.** `node $V agent`, wait 3 s, open the queue and type as above, then `node $V key cmd-enter`. Within 5 s `$L` shows `got next task`.
- **Compact.** `node $V agent`, `node $V key cmd-alt-k`. `$L` shows `got /compact`.
- **Compact with a draft.** `node $V agent`, `node $V type "half draft"`, `node $V key cmd-alt-k`. `$L` shows no new `got`, and the draft is still there.
- **Handoff preview.** `node $V do agent-orchestrator.handoff`, `node $V shot handoff`. The preview holds the folder, the branch and the terminal's last lines.
- **Send a handoff.** **Not driven yet.** Click `立即交接`.
- **Profiles.** `node $V do agent-orchestrator.profiles`, `node $V shot profiles`. Making and editing one: **Not driven yet.**
- **Unread.** `node $V agent`, wait 3 s, `node $V do mark-agents-unread.toggle`, `node $V restart`, `node $V shot unread`. The agent is still under `Done`.
- **Usage with no data.** `node $V key cmd-shift-u`, wait 6 s, `node $V see "No weekly limit reading yet"`.
- **Usage from files.** `node overlay/mods/agent-usage/collect.mjs --home <dir> --state <dir>/state --no-devcontainers --now <ms>` prints the figures as JSON. Set `TZ` to try day boundaries.
- **Hide names.** `node $V do hide-names.toggle`, `node $V see "puffin"`. The space `demo` reads `puffin` in the sidebar. The same command shows the names again.

## Gotchas

- A queue sends only to an agent. In a plain shell the dialog says ready, but the prompt stays in the queue.
- Herdr holds a send for 60 s when the terminal has unsent text, then sends anyway. Clear the draft before a queue step.
- The stub never asks for permission, so a queue behind a permission question is not covered.
- Hidden names are shown again after `restart`. This is on purpose.
- Terminal text is never hidden.
