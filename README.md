# compact-when-cold

A Claude Code mod. Claude Code keeps your conversation in a 1-hour prompt cache. Come back after a
longer break and the next message re-writes the whole context at full price. Other guards stop that
message and make you send it again. This one never pauses you: it compacts the old conversation first,
says so in one line, and then sends the same message.

## What it does

- **An idle big session compacts itself before its cache lapses.** After 55 idle minutes with over 50k
  tokens of context, it compacts while the old context is still cheap to read, so the next message
  re-writes a short summary instead of the whole conversation. Sessions with `/keepwarm` on skip this
  while the pings hold the cache.
- **A message that finds the cache cold and the context big is held, the session compacts, and the same
  message is sent again automatically.** This covers a session resumed after a long break, or one the idle
  compaction did not reach. Nobody has to resend; messages that arrive during the compaction are held
  too and sent in order. It works in the terminal and in SDK hosts such as T3 Code, automation messages
  included. The sender first sees a "prompt dropped by a hook" line (that is the hold), then one line that
  the compaction worked and how big the context was and is (`compacted 170k → 22k tokens; sending your
  message now.`); the real answer follows. The idle compaction says the same after it ran (`compacted while
  idle: 103k → 33k tokens.`). T3 Code draws a mod's `$.ui.log` lines nowhere, so the mod also raises its own
  `/cache-tax notice` command, whose answer T3 shows as a message from the mod. The same channel carries the
  cost line after a cold write is paid (`cold write of 25k tokens paid ($0.05); keeping the cache warm for 3h00m.`).
- **If that compaction fails, the message is not sent.** One line says the cache is cold and compaction
  failed, to run `/compact` and send it again, and repeats the held text so nothing is lost. A cold full
  context is never sent without a person acting. (`/cache-tax guard warn` sends it with its price instead.)
  Messages with images, or notices the engine adds itself, cannot be resent as plain text, so they are
  sent as they are.
- **Keeps the cache warm while you're away.** `/keepwarm` (six hours by default, or `/keepwarm 90m`)
  sends one small cache-read ping after 50 idle minutes. It stops by itself once a ping finds the
  cache already gone.
- **Keeps score.** `/cache-tax` shows warm or cold, context size, the cold price, the break-even and
  this session's cold writes. `/cache-tax guard warn` sends the full context with its price instead
  of compacting; `/cache-tax guard compact` switches back.

Compacting still reads the old conversation once, to write its summary. Every turn after that starts
from the short summary instead of the whole history.

Test knobs, unset in normal use: `COMPACT_WHEN_COLD_TTL_MS` (cache lifetime), `COMPACT_WHEN_COLD_BIG_TOKENS`
(what counts as big) and `COMPACT_WHEN_COLD_TEST_COMMAND` (a bad command name, to make compaction fail).
Resume a Haiku session with `COMPACT_WHEN_COLD_TTL_MS=2000 COMPACT_WHEN_COLD_BIG_TOKENS=1000` and send a message
to see the hold, the compaction and the answer.
Run with `--debug-file` and look for `compact-when-cold` lines; SDK hosts also receive them as `ui_log` events.

## Install

With [jstack](https://github.com/jiveshkalra/jstack), `jstack setup` and `jstack update` do all of this
(`claude-cache-mod`, which also keeps the mod current). By hand:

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
claude plugin marketplace add jiveshkalra/compact-when-cold
claude plugin install compact-when-cold@compact-when-cold
```

The plugin has no `version` field, so every pushed commit is a new version. Update with
`claude plugin marketplace update compact-when-cold && claude plugin update compact-when-cold@compact-when-cold`
and start a new session; `claude plugin list` shows the installed commit.

If you run [cache-tax](https://github.com/karanb192/claude-code-mods), turn it off
(`claude plugin disable cache-tax@claude-code-mods`). With both on, cache-tax pauses the message
before this mod can compact. The two also share the `/keepwarm` and `/cache-tax` commands.

## Credit

Built on [cache-tax](https://github.com/karanb192/claude-code-mods) by Karan Bansal (MIT). The
changes: a cold send compacts first instead of being dropped, and the keepwarm ping stops cleanly
when there is no conversation snapshot to fork.
