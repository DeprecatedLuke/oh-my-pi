# patch

> List, search, apply, reapply, or drop the durable patches isolated subagents leave behind.

## Source

- Entry: `packages/coding-agent/src/tools/patch.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/native-patch.md`
- Store, apply and conflict handling: `packages/coding-agent/src/patches/`
- `patch://` URLs: `packages/coding-agent/src/internal-urls/patch-protocol.ts`

## Where patches come from

- `task.isolation.merge: patch-tool` stores the edits of each isolated subagent as patches instead of merging them.
- The edits of an aborted or failed isolated task are kept as a recovery patch, whatever the merge mode.

One patch covers one repository, so a task that edits nested repositories leaves several. Patches survive restarts.

## Input

| Field | Used by | Meaning |
| --- | --- | --- |
| `op` | all | `list`, `search`, `apply`, `reapply` or `drop` |
| `list_dropped` | `list` | Include dropped patches |
| `query` | `search` | Case-insensitive match on ids, statuses, descriptions, tasks, messages and file paths, across all history |
| `patch` | `apply`, `reapply`, `drop` | Patch id |
| `message` | `apply`, `reapply` | Commit message; generated when omitted |

`list` and `search` are read-approved; the other operations need write approval. Only the main agent has the tool.

## Behavior

- `apply` checks the whole patch first. In a clean Git repository it stages and commits the files; outside Git it edits them in place.
- A dirty Git repository is refused before anything changes.
- When a file changed since the patch was made, `apply` writes conflict markers into it and returns `applied: false`. Resolve them through `conflict://` URLs, then run `reapply`. Until then the repository accepts no other patch.
- Conflicts that markers cannot express, such as binary or missing files, leave the target untouched. Edit `patch://<id>/<file>` to fit, or `drop` the patch.
- Commits run the repository's hooks and respect commit signing, like `git commit`.

## Related surfaces

- `patch://<id>` reads a patch's status; `patch://<id>/<file>` reads or edits a patched file.
- `task`: see [task](./task.md) for isolation.
