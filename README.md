# compact-when-cold

A Claude Code mod. Claude Code keeps your conversation in a 1-hour prompt cache. Come back after a
longer break and the next message re-writes the whole context at full price. Other guards stop that
message and make you send it again. This one never pauses you: it compacts the old conversation first,
says so in one line, and then sends the same message.

## What it does

- **Compacts a cold, big session before your message goes out.** When the cache has lapsed and the
  context is over 50k tokens, it runs the same compaction `/compact` does, then sends your message.
  If compaction is refused or fails, the message still goes out with the full context.
- **Keeps the cache warm while you're away.** `/keepwarm` (six hours by default, or `/keepwarm 90m`)
  sends one small cache-read ping after 50 idle minutes. It stops by itself once a ping finds the
  cache already gone.
- **Keeps score.** `/cache-tax` shows warm or cold, context size, the cold price, the break-even and
  this session's cold writes. `/cache-tax guard warn` sends the full context with its price instead
  of compacting; `/cache-tax guard compact` switches back.

Compacting still reads the old conversation once, to write its summary. Every turn after that starts
from the short summary instead of the whole history.

## Install

Mods need function hooks, which are early access. Add this to `~/.claude/settings.json`:

```json
{ "env": { "CLAUDE_CODE_ENABLE_FUNCTION_HOOKS": "1" } }
```

Then, at the prompt of a terminal Claude Code session:

```
/plugin install compact-when-cold --marketplace jiveshkalra/compact-when-cold
```

Answer `y` to add the marketplace, then press Enter for the user scope. From a shell instead:

```sh
claude plugin install compact-when-cold --marketplace jiveshkalra/compact-when-cold
```

If you run [cache-tax](https://github.com/karanb192/claude-code-mods), turn it off
(`claude plugin disable cache-tax@claude-code-mods`). With both on, cache-tax pauses the message
before this mod can compact. The two also share the `/keepwarm` and `/cache-tax` commands.

## Credit

Built on [cache-tax](https://github.com/karanb192/claude-code-mods) by Karan Bansal (MIT). The
changes: a cold send compacts first instead of being dropped, and the keepwarm ping stops cleanly
when there is no conversation snapshot to fork.
