# Prompt library

A person browses saved prompts, writes and edits their own, and fills one into a terminal.

## Sub-features

- `prompt-browse` lists and searches prompts.
- `prompt-create` saves a new prompt.
- `prompt-draft` keeps unsaved text when the person leaves the form.
- `prompt-fill` puts a prompt into a terminal without pressing Enter.

## How to get to it (user POV)

- Click `Prompt` at the top of the sidebar, or press `cmd-shift-k` (dock) or `ctrl-cmd-k` (tab).
- `+新建` at the top right starts a new prompt.

## Driving it with verify.mjs

Preconditions:

- Fresh `up`, with the 25 starter prompts.

- **Browse.** `node $V key ctrl-cmd-k`, `node $V see "25/25"`.
- **Open the form.** `node $V do prompt-manager.new`, `node $V see "Prompt 指令"`. The title field has the focus.
- **Leave with a draft.** `node $V type "draft title"`, `node $V see "draft title"`, `node $V shot prompt-draft`, `node $V key escape`, `node $V shot prompt-after-escape`. A dialog says `有未保存的修改`. Enter and Esc keep editing; `放弃修改` closes the form. Closing the tab instead keeps the text, and the form opens again with it.
- **Create.** Fresh `up`, `node $V key ctrl-cmd-k`, `node $V click "+新建" --nth 2`, `node $V type "Verify prompt" --at "Prompt 标题"`, `node $V type "Say hi 你好" --at "输入Prompt正文"`, `node $V click "保存"`, `node $V see "26/26"`. After `node $V restart` it still reads `26/26`.
- **Switch while editing.** Saving leaves the new prompt open at the right. `node $V click "编辑"`, `node $V type " UNSAVED" --at "Say hi"`, `node $V see UNSAVED`, `node $V click "顶级行家四问法" --nth 1`. The same dialog shows. `保存` saves and then opens the prompt that was clicked.

## Gotchas

- `0/0` means the panel could not read its store. Check `doctor` before calling it a bug.
- There are two `+新建` buttons. The one in the left column makes a category; the blue one at the top right makes a prompt.
- A new prompt goes to the end of the list. After `restart`, find it with the search box.
- Copy buttons write to the person's real clipboard.
