# compact-when-cold

A Claude Code mod. Claude Code keeps your conversation in a 1-hour prompt cache. Come back after a
longer break and the next message re-writes the whole context at full price. Other guards stop that
message and make you send it again. This one never pauses you: it compacts the old conversation first,
says so in one line, and then sends the same message.

## What it does

- **Compacts a big session before its cache lapses.** When a session with over 50k tokens of context
  has been idle for 55 minutes (the cache lives one hour), it compacts while the old context is still
  cheap to read, so the next message re-writes a short summary instead of the whole conversation. It
  works in the terminal and in SDK hosts such as T3 Code. Nothing is ever held or blocked: a message
  that arrives while the compaction runs waits for it to finish, like any message in a busy session.
- **A message that finds the cache already cold goes out at once.** The host does not allow compaction
  from inside the send, and a summary of a cold context re-writes it anyway, so the message is sent
  and the session compacts right after the answer lands. If compaction fails, the context stays.
- Sessions with `/keepwarm` on skip the idle compaction while the pings hold the cache.
- **Keeps the cache warm while you're away.** `/keepwarm` (six hours by default, or `/keepwarm 90m`)
  sends one small cache-read ping after 50 idle minutes. It stops by itself once a ping finds the
  cache already gone.
- **Keeps score.** `/cache-tax` shows warm or cold, context size, the cold price, the break-even and
  this session's cold writes. `/cache-tax guard warn` sends the full context with its price instead
  of compacting; `/cache-tax guard compact` switches back.

Compacting still reads the old conversation once, to write its summary. Every turn after that starts
from the short summary instead of the whole history.

Test knobs, unset in normal use: `COMPACT_WHEN_COLD_TTL_MS` (cache lifetime) and
`COMPACT_WHEN_COLD_BIG_TOKENS` (what counts as big). Set `COMPACT_WHEN_COLD_TTL_MS=2000` and
`COMPACT_WHEN_COLD_BIG_TOKENS=1` on a Haiku session to see a compaction after a few seconds of idle.
Run with `--debug-file` and look for `compact-when-cold` lines; SDK hosts also receive them as `ui_log` events.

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
