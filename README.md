# pi-split-merge

[Pi](https://github.com/earendil-works/pi-mono) extension for branching a session into a new terminal pane and merging the results back.

```
/split                  clone the current session and open it in a new vertical pane
... work in the split pane (full pi session, tools and all) ...
/merge [instructions]   summarize what happened since the split and deliver it to the parent session
```

## How it works

- **`/split`** copies the current session `.jsonl`, rewrites the header (new `id`, `parentSession` pointing to the original), and opens `pi --session <clone>` in a new pane:
  - **tmux** (`$TMUX` set) → `tmux split-window -h` — this is also the path for terminals without a scripting API (e.g. Termius)
  - **iTerm2** → AppleScript vertical split with the same profile
  - otherwise it prints the command to run manually
- **`/merge`** (run in the split session) diffs the current branch against the parent session file by entry ids, summarizes only the messages created after the split (decisions, outcomes, changed files), and drops the summary into `~/.pi/agent/merge-inbox/`.
- Every pi instance with this extension polls the inbox (2s) for files addressed to its session and injects incoming summaries as a custom message (`deliverAs: "steer"` — shows up immediately when idle, between turns when streaming).

If the parent pi isn't running, the summary waits in the inbox and is delivered the next time the session is opened. Splits chain — a split of a split merges into its own parent.

## Install

Install globally (all projects):

```bash
pi install git:github.com/Krystofee/pi-split-merge
```

Install for the current project only (writes to `.pi/settings.json`, shareable with your team):

```bash
pi install -l git:github.com/Krystofee/pi-split-merge
```

Try it without installing:

```bash
pi -e git:github.com/Krystofee/pi-split-merge
```

Or just copy `extensions/split-merge.ts` into `~/.pi/agent/extensions/` (global) or `.pi/extensions/` (project).

After installing into a running pi, run `/reload`. Both panes need the extension loaded — the parent instance runs the inbox watcher that receives `/merge` summaries.

## Notes

- Sessions must be on disk (not ephemeral) for `/split` to work.
- `/merge` accepts optional extra instructions for the summarizer: `/merge focus on the API changes`.
- Empty-summary failures are logged to `~/.pi/agent/merge-error.log`.
- Summary generation uses the currently selected model with low thinking effort.
