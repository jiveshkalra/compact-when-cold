import type { EngineInterface, Register } from 'claude-code'

const TTL_MS = 60 * 60 * 1000
const PING_AFTER_MS = 50 * 60 * 1000
const MIN_PING_MS = 60 * 1000
const AUTO_WARM_MS = 3 * 60 * 60 * 1000
const DEFAULT_WINDOW_MS = 6 * 60 * 60 * 1000
const BIG_TOKENS = 50000
// How long before the cache lapses the idle compaction runs: the summary request must still read a warm cache.
const COMPACT_AHEAD_MS = 5 * 60 * 1000
const PING_PROMPT = 'Reply with the single word: warm'
const KEY_DEADLINE = 'deadline'
const KEY_EVERY = 'every'
const KEY_GUARD = 'guard'
const KEY_ALWAYS = 'always'

// $ per million tokens, [cache read, 1h cache write, output], list prices September 2026.
// Longer family names first: a model id matches the first row it contains.
const PRICES: Array<[string, number, number, number]> = [
  ['fable-5-1', 0.25, 20, 50],
  ['fable-5', 1, 20, 50],
  ['opus-5', 0.5, 10, 25],
  ['opus-4', 0.5, 10, 25],
  ['sonnet-5', 0.2, 4, 10],
  ['sonnet', 0.3, 6, 15],
  ['haiku', 0.1, 2, 5],
]

type PingRecord = { at: number; read: number; write: number; usd: number | null; warm: boolean }
type Miss = { at: number; tokens: number; usd: number | null }
type GuardMode = 'compact' | 'warn'

export type State = {
  sid: string
  deadline: number
  every: number
  always: boolean
  lastRequestAt: number
  lastModel: string | null
  ctx: number
  compacted: boolean
  guard: GuardMode
  ttlMs: number
  bigTokens: number
  ackedAt: number
  coldWritePending: boolean
  misses: Miss[]
  pending: { cancel: () => void } | null
  compactTimer: { cancel: () => void } | null
  idleCompacted: boolean
  held: string[] | null
  testCommand: string
  compactions: number
  /** Who started the compaction in flight: this mod's idle layer or its hold-and-resend layer, or null when it is the person's or the engine's own. */
  compactKind: 'idle' | 'hold' | null
  last: PingRecord | null
  stopped: string | null
}

function priceOf(model: string | null): [number, number, number] | null {
  const m = (model ?? '').toLowerCase().replace(/[\s.]+/g, '-')
  for (const [family, read, write, output] of PRICES) if (m.includes(family)) return [read, write, output]
  return null
}

export function parseDuration(text: string): number | null {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(text.trim())
  if (!m || (m[1] === undefined && m[2] === undefined)) return null
  return (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 * 1000
}

export function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 60000))
  const h = Math.floor(total / 60)
  const m = total % 60
  if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h`
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`
}

function fmtUsd(usd: number | null): string {
  return usd == null ? 'n/a' : '$' + (usd >= 100 ? usd.toFixed(0) : usd.toFixed(2))
}

function fmtTok(n: number): string {
  return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n)
}

function coldUsd(s: State): number | null {
  const price = priceOf(s.lastModel)
  return price ? s.ctx * price[1] / 1e6 : null
}

function warmUsd(s: State): number | null {
  const price = priceOf(s.lastModel)
  return price ? s.ctx * price[0] / 1e6 : null
}

/** Everything a fork bills: the cache read, any cache write, uncached input at the base rate (half the 1h write rate), and the output. */
function pingUsd(u: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }, price: [number, number, number]): number {
  return (u.cache_read_input_tokens * price[0] + u.cache_creation_input_tokens * price[1] + u.input_tokens * price[1] / 2 + u.output_tokens * price[2]) / 1e6
}

/** The read-only upper bound: pings at the cache-read rate that cost as much as one cold write of the same context. */
function breakEvenPings(s: State): number | null {
  const price = priceOf(s.lastModel)
  if (!price || s.ctx <= 0) return null
  return Math.floor(price[1] / price[0])
}

function isCold(s: State, now: number): boolean {
  return s.lastRequestAt > 0 && !s.compacted && now - s.lastRequestAt >= s.ttlMs
}

function guardText(s: State, now: number): string {
  const price = priceOf(s.lastModel)
  const rate = price ? `$${price[1]}/MTok` : 'the cache-write rate'
  const warm = warmUsd(s)
  return `the prompt cache went cold ${fmtDuration(now - s.lastRequestAt - s.ttlMs)} ago. Sending this re-writes ` +
    `${s.ctx.toLocaleString('en-US')} tokens at ${rate} = ${fmtUsd(coldUsd(s))}` +
    (warm == null ? '' : ` (a warm turn would have cost ${fmtUsd(warm)})`) + '.'
}

export type ResumeFields = {
  source: string
  model?: string
  context_tokens?: number
  seconds_since_last_response?: number
  prompt_cache_likely_expired?: boolean
  estimated_cache_write_usd?: number
}

/** /clear starts a new conversation in the same process; nothing priced before it still exists. */
export function resetForClear(s: State) {
  s.ctx = 0
  s.lastRequestAt = 0
  s.compacted = false
  s.ackedAt = 0
  s.coldWritePending = false
  s.misses = []
  s.idleCompacted = false
  disarmCompact(s)
  disarm(s)
}

/** Applies a resumed session's fields to the state; returns the line to log, if any. */
export function seedFromResume(s: State, e: ResumeFields, now: number): string | null {
  if (e.source !== 'resume' && e.source !== 'fork') return null
  if (typeof e.context_tokens === 'number' && e.context_tokens > 0) s.ctx = e.context_tokens
  if (typeof e.seconds_since_last_response === 'number') s.lastRequestAt = now - e.seconds_since_last_response * 1000
  if (typeof e.model === 'string') s.lastModel = e.model
  s.compacted = false
  if (e.prompt_cache_likely_expired !== true || s.ctx < s.bigTokens) return null
  const usd = typeof e.estimated_cache_write_usd === 'number' ? fmtUsd(e.estimated_cache_write_usd) : fmtUsd(coldUsd(s))
  return `resuming cold. The first message re-writes ${s.ctx.toLocaleString('en-US')} tokens, about ${usd}. /clear and paste a summary if you only need the conclusions.`
}

function statusText(s: State, now: number): string | undefined {
  if (s.stopped) return `keepwarm stopped: ${s.stopped}`
  if (!s.deadline) return undefined
  const pingText = s.last ? ` · last ping read ${fmtTok(s.last.read)} ${fmtUsd(s.last.usd)}` : ''
  const nextText = s.lastRequestAt ? ` · ping in ${fmtDuration(s.lastRequestAt + s.every - now)}` : ' · waiting for the first turn'
  return `keepwarm ${fmtDuration(s.deadline - now)} left${nextText}${pingText}`
}

function disarmCompact(s: State) {
  if (s.compactTimer) s.compactTimer.cancel()
  s.compactTimer = null
}

function compactAhead(s: State): number {
  return Math.min(COMPACT_AHEAD_MS, Math.floor(s.ttlMs / 4))
}

/**
 * First layer: a big session that has sat idle compacts itself shortly before its cache lapses, between turns, while the
 * old context is still cheap to read (a summary of a cold context would re-write it in full). keepwarm sessions skip it:
 * their pings hold the cache. A message that still finds the cache cold is handled in prompt.submit.
 */
async function armCompact($: EngineInterface, s: State) {
  disarmCompact(s)
  if (s.guard !== 'compact' || s.compacted || s.idleCompacted || !s.lastRequestAt || s.ctx < s.bigTokens) return
  const now = await $.clock.now()
  if (s.deadline > now) return
  const delay = s.lastRequestAt + s.ttlMs - compactAhead(s) - now
  if (delay <= 0) return
  s.compactTimer = $.clock.after(delay, () => { void idleCompact($, s) })
}

async function idleCompact($: EngineInterface, s: State) {
  s.compactTimer = null
  const now = await $.clock.now()
  // A turn since re-armed the timer, so this callback is stale; a lapsed cache is handled when a message arrives.
  if (s.compacted || s.guard !== 'compact' || s.deadline > now) return
  if (now - s.lastRequestAt < s.ttlMs - compactAhead(s) - 1000 || isCold(s, now)) return
  // One per user turn: a compaction that leaves the context big must not repeat every hour of idle.
  s.idleCompacted = true
  $.ui.log(`compact-when-cold: idle ${fmtDuration(now - s.lastRequestAt)} with ${s.ctx.toLocaleString('en-US')} tokens of context; compacting now, while the cache is still warm, so the next message does not re-write it.`)
  s.compactKind = 'idle'
  const ok = await compactNow($, s)
  s.compactKind = null
  // A turn has to run before the cache can be called cold again; until then nothing is held.
  if (ok) s.compacted = true
}

/**
 * Says in the thread that this mod's compaction happened, with the sizes the engine reports. Two channels, because hosts differ:
 * `$.ui.log` is drawn by the terminal and desktop app; T3 Code (0.1.16) ignores it, but draws a plugin command's answer as an
 * assistant message. A command raised from inside its own hook is answered here, so it runs from the session.compact hook, not
 * awaited (the compaction itself holds the command queue) and not from a timer (the mod's own hooks are skipped there).
 */
function announceCompaction($: EngineInterface, s: State, before: number | undefined, after: number | undefined) {
  const sizes = before != null && after != null ? ` ${fmtTok(before)} → ${fmtTok(after)} tokens` : ''
  const held = s.held?.length ?? 0
  const line = s.compactKind === 'hold'
    ? `compacted${sizes}; sending ${held > 1 ? held + ' held messages' : 'your message'} now.`
    : `compacted while idle:${sizes || ' done'}.`
  $.ui.log(`compact-when-cold: ${line}`)
  notify($, line)
}

/** Shows one line in hosts that draw only a command's answer (T3 Code). Not awaited: see announceCompaction. The engine puts the plugin's name in front. */
function notify($: EngineInterface, line: string) {
  void $.command.run({ command: 'cache-tax', args: 'notice ' + line }).catch(err => $.ui.log(`compact-when-cold: could not show a notice (${err instanceof Error ? err.message : String(err)}).`))
}

/** Compacts through the path the session accepts; resolves false when it could not. */
async function compactNow($: EngineInterface, s: State): Promise<boolean> {
  try {
    const r = await $.session.compact()
    if (r.skip) $.ui.log(`compact-when-cold: compaction skipped (${r.skip}).`)
    return !r.skip
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    // Headless sessions (claude -p, the Agent SDK, so T3 Code) refuse $.session.compact but compact through the /compact command.
    if (!/headless/.test(why)) {
      $.ui.log(`compact-when-cold: could not compact (${why}).`)
      return false
    }
  }
  try {
    await $.command.run({ command: s.testCommand })
    return true
  } catch (err) {
    $.ui.log(`compact-when-cold: could not compact (${err instanceof Error ? err.message : String(err)}).`)
    return false
  }
}

/**
 * The host refuses a compaction from inside a prompt.submit hook (it would compact under the turn the hook holds), so the
 * hook drops the message, this runs detached, and the same text is submitted again once the compaction is over, in the
 * order it arrived. If the compaction fails nothing is sent: a cold full-context send is what the guard exists to stop,
 * so the person gets the held text back in one line, compacts, and sends it again. The next cold message tries again.
 */
async function compactThenResend($: EngineInterface, s: State) {
  s.compactKind = 'hold'
  const ok = await compactNow($, s)
  s.compactKind = null
  const texts = s.held ?? []
  s.held = null
  if (!ok) {
    const line = `compact-when-cold: the cache is cold and compaction failed, so ${texts.length === 1 ? 'your message was' : 'your ' + texts.length + ' messages were'} NOT sent. Run /compact, then send ${texts.length === 1 ? 'it' : 'them'} again: ${texts.map(t => JSON.stringify(t)).join(' | ')}`
    $.ui.log(line)
    $.ui.toast('Cache is cold and compaction failed: message not sent. Run /compact, then resend.')
    return
  }
  // A turn has to run before the cache can be called cold again; until then nothing is held a second time.
  s.compacted = true
  for (const text of texts) {
    try {
      await $.prompt.submit({ text, asUser: true })
    } catch (err) {
      $.ui.log(`compact-when-cold: could not resend a held message (${err instanceof Error ? err.message : String(err)}), so it was NOT sent. It was: ${JSON.stringify(text)}`)
    }
  }
}

function disarm(s: State) {
  if (s.pending) s.pending.cancel()
  s.pending = null
}

// The window and its ping period belong to the session that armed them, so a
// second session, or one resumed from another transcript, never inherits them
// and cannot turn them off. The always switch and the guard mode stay global.
function deadlineKey(s: State): string {
  return `${KEY_DEADLINE}:${s.sid}`
}

function everyKey(s: State): string {
  return `${KEY_EVERY}:${s.sid}`
}

/** Clears this session's own dead window and the bare keys a store written before 2.1.1 still holds. Other sessions' keys are never touched: a read followed by a delete cannot be made atomic against their renewal. */
async function prune($: EngineInterface, s: State, now: number) {
  for (const key of [KEY_DEADLINE, deadlineKey(s)]) {
    const deadline = await $.store.get(key)
    if (deadline === undefined) continue
    if (typeof deadline === 'number' && deadline > now) continue
    await $.store.delete(key)
    await $.store.delete(KEY_EVERY + key.slice(KEY_DEADLINE.length))
  }
}

async function stop($: EngineInterface, s: State, why: string | null, forgetAlways = false) {
  s.deadline = 0
  s.every = PING_AFTER_MS
  s.stopped = why
  disarm(s)
  await $.store.delete(deadlineKey(s))
  await $.store.delete(everyKey(s))
  if (forgetAlways) {
    s.always = false
    await $.store.delete(KEY_ALWAYS)
  }
  $.ui.status(statusText(s, await $.clock.now()))
  // keepwarm no longer holds the cache, so the idle compaction takes over.
  await armCompact($, s)
}

async function arm($: EngineInterface, s: State) {
  disarm(s)
  if (!s.deadline) return
  const now = await $.clock.now()
  if (now >= s.deadline) return stop($, s, null)
  if (s.lastRequestAt && !s.compacted) {
    const delay = Math.max(1000, s.lastRequestAt + s.every - now)
    s.pending = $.clock.after(delay, () => { void ping($, s) })
  }
  $.ui.status(statusText(s, now))
}

async function ping($: EngineInterface, s: State) {
  s.pending = null
  if (!s.deadline) return
  const now = await $.clock.now()
  if (now >= s.deadline) return arm($, s)
  // A turn in the meantime re-armed the timer; this callback is stale.
  if (now - s.lastRequestAt < s.every - 1000) return
  let reply
  try {
    reply = await $.model.fork({ prompt: PING_PROMPT })
  } catch (err) {
    return stop($, s, `the ping failed, ${err instanceof Error ? err.message : String(err)}`)
  }
  if (reply === null) return stop($, s, 'the engine did not send the ping, either the snapshot was cold or the API call failed')
  // This build answers { isAnswered: false } when there is no snapshot to fork; no request was made.
  if ('isAnswered' in reply && reply.isAnswered === false) return stop($, s, 'the engine had no snapshot of this conversation to ping from')
  const u = reply.usage
  const price = priceOf(s.lastModel)
  // A warm ping reads the prefix and writes only its own message; a write of a tenth of the read or more means the prefix broke.
  const warm = u.cache_read_input_tokens > 0 && u.cache_creation_input_tokens < 0.1 * u.cache_read_input_tokens
  const usd = price ? pingUsd(u, price) : null
  s.last = { at: now, read: u.cache_read_input_tokens, write: u.cache_creation_input_tokens, usd, warm }
  if (!warm) return stop($, s, `the ping read ${fmtTok(u.cache_read_input_tokens)} and wrote ${fmtTok(u.cache_creation_input_tokens)} tokens (${fmtUsd(usd)}), the cache was already gone`)
  s.lastRequestAt = now
  await arm($, s)
}

async function startWindow($: EngineInterface, s: State, windowMs: number, every: number) {
  const now = await $.clock.now()
  s.every = every
  if (every === PING_AFTER_MS) await $.store.delete(everyKey(s))
  else await $.store.set(everyKey(s), every)
  s.deadline = now + windowMs
  s.stopped = null
  await $.store.set(deadlineKey(s), s.deadline)
  await arm($, s)
}

function card(s: State, now: number): string {
  const lines: string[] = []
  lines.push(`${s.lastModel ?? 'model not seen yet'}`)
  if (s.compacted) lines.push('state       reset by compaction, waiting for the first turn')
  else if (!s.lastRequestAt) lines.push('state       no request yet this session')
  else if (isCold(s, now)) lines.push(`state       COLD, last request ${fmtDuration(now - s.lastRequestAt)} ago`)
  else lines.push(`state       warm, ${fmtDuration(s.lastRequestAt + s.ttlMs - now)} left`)
  lines.push(`context     ${s.ctx.toLocaleString('en-US')} tokens`)
  lines.push(`cold cost   ${fmtUsd(coldUsd(s))} to re-write it (warm turn ${fmtUsd(warmUsd(s))})`)
  const always = s.always ? ' (always)' : ''
  const idle = s.always ? 'off until the next session start, which arms 6h00m (always)' : 'off (/keepwarm to arm it for 6h00m)'
  lines.push(`keepwarm    ${s.deadline ? (statusText(s, now) ?? '').replace(/^keepwarm /, 'on, ') + always : s.stopped ? `stopped, ${s.stopped}${always}` : idle}`)
  const pings = breakEvenPings(s)
  if (pings != null) lines.push(`break-even  up to ${pings} pings at the read rate cost one cold write, about ${fmtDuration(pings * s.every)} of idle at one ping per ${fmtDuration(s.every)}`)
  lines.push(`guard       ${s.guard === 'compact' ? 'compact first, then send (/cache-tax guard warn to send the full context)' : 'warn only (/cache-tax guard compact to compact a cold send first)'}`)
  lines.push(`compactions  ${s.compactions} this session`)
  const paid = s.misses.reduce((a, m) => a + (m.usd ?? 0), 0)
  lines.push(`session     ${s.misses.length} cold write${s.misses.length === 1 ? '' : 's'} paid, ${fmtUsd(paid)}`)
  return lines.join('\n')
}

export function freshState(): State {
  return {
    sid: '', deadline: 0, every: PING_AFTER_MS, always: false, lastRequestAt: 0, lastModel: null, ctx: 0, compacted: false,
    guard: 'compact', ttlMs: TTL_MS, bigTokens: BIG_TOKENS, ackedAt: 0, coldWritePending: false, misses: [], pending: null, compactTimer: null, idleCompacted: false, held: null, testCommand: 'compact', compactions: 0, compactKind: null, last: null, stopped: null,
  }
}

export const register: Register = on => {
  const s = freshState()

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    s.sid = await $.session.id()
    const now = await $.clock.now()
    await prune($, s, now)
    const saved = await $.store.get(deadlineKey(s))
    const savedEvery = await $.store.get(everyKey(s))
    const savedGuard = await $.store.get(KEY_GUARD)
    s.deadline = typeof saved === 'number' && saved > now ? saved : 0
    s.every = typeof savedEvery === 'number' && savedEvery >= MIN_PING_MS ? savedEvery : PING_AFTER_MS
    s.guard = savedGuard === 'warn' ? 'warn' : 'compact'
    s.always = (await $.store.get(KEY_ALWAYS)) === true
    // Test knobs, unset in normal use: a shorter cache lifetime and a smaller "big" make a cold send reproducible in seconds.
    const ttlKnob = Number(await $.env.get('COMPACT_WHEN_COLD_TTL_MS'))
    const bigKnob = Number(await $.env.get('COMPACT_WHEN_COLD_BIG_TOKENS'))
    s.ttlMs = ttlKnob > 0 ? ttlKnob : TTL_MS
    s.bigTokens = bigKnob > 0 ? bigKnob : BIG_TOKENS
    // Test knob: name a command that does not exist to make the compaction fail the way the engine refuses a bad command.
    s.testCommand = (await $.env.get('COMPACT_WHEN_COLD_TEST_COMMAND')) || 'compact'
    // Always means a fresh default window every session, whatever the last one left behind.
    if (s.always) await startWindow($, s, DEFAULT_WINDOW_MS, PING_AFTER_MS)
    const usage = await $.session.usage()
    if (usage.context.tokens) s.ctx = usage.context.tokens
    await $.command.register({
      name: 'keepwarm',
      description: 'Keep the prompt cache warm: bare for 6h, a window such as 90m, always, off, or status (cache-tax)',
      argumentHint: '[6h | always | off | status]',
      immediate: true,
    })
    await $.command.register({
      name: 'cache-tax',
      description: 'Prompt cache state, cold price and this session\'s cold writes; guard warn|compact (compact-when-cold)',
      argumentHint: '[status | guard warn | guard compact]',
      immediate: true,
    })
    // The hook form of cache-tax ships a /cache-tax:status skill; both installed means two guards.
    const commands = await $.command.list()
    if (commands.some(c => c.name === 'cache-tax:status')) {
      $.ui.log('the hook form (cache-tax@claude-code-hooks) is also installed, so a cold send is warned about or refused twice. Uninstall it, or /cache-tax guard warn here.')
    }
    $.ui.status(statusText(s, now))
    return r
  })

  // The resume fields Claude Code computes for settings hooks seed the guard
  // before any turn of the resumed session has run. The test kit cannot raise
  // classic events, so the seeding itself is the exported pure function.
  on('classic.SessionStart', async ($, e, next) => {
    const r = await next(e)
    if (e.source === 'clear') {
      await stop($, s, null)
      s.stopped = null
      resetForClear(s)
      s.sid = await $.session.id()
      $.ui.status(statusText(s, await $.clock.now()))
      return r
    }
    const line = seedFromResume(s, e, await $.clock.now())
    // The resume payload may omit the model; without it the guard cannot price the cold write.
    if (!s.lastModel) s.lastModel = await $.session.model()
    if (line) $.ui.log(line)
    await armCompact($, s)
    return r
  })

  on('command.run', { command: 'keepwarm' }, async ($, e) => {
    const words = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    const now = await $.clock.now()
    if (words[0] === 'off') {
      const wasAlways = s.always
      await stop($, s, null, true)
      return { text: wasAlways ? 'keepwarm is off, and no longer arms itself at session start' : 'keepwarm is off' }
    }
    if (words[0] === 'always') {
      s.always = true
      await $.store.set(KEY_ALWAYS, true)
      await startWindow($, s, DEFAULT_WINDOW_MS, PING_AFTER_MS)
      return { text: `keepwarm always on: every session starts with a ${fmtDuration(DEFAULT_WINDOW_MS)} window; /keepwarm off turns it off for good` }
    }
    if (!words.length) {
      await startWindow($, s, DEFAULT_WINDOW_MS, PING_AFTER_MS)
      return { text: `keepwarm on for ${fmtDuration(DEFAULT_WINDOW_MS)}, a ping ${fmtDuration(PING_AFTER_MS)} after each idle stretch keeps the cache read, not re-written` }
    }
    if (words[0] !== 'status') {
      const window = parseDuration(words[0] ?? '')
      if (window == null) return { text: 'keepwarm takes a window such as 6h or 90m, or always, off, or status' }
      // "every 2m" is a testing knob and lasts only for the window it was given with.
      let every = PING_AFTER_MS
      if (words[1] === 'every') {
        const period = parseDuration(words[2] ?? '')
        if (period == null || period < MIN_PING_MS) return { text: 'every takes a period of at least 1m' }
        every = period
      }
      await startWindow($, s, window, every)
      return { text: `keepwarm on for ${fmtDuration(window)}, a ping ${fmtDuration(every)} after each idle stretch keeps the cache read, not re-written` }
    }
    return { text: statusText(s, now) ?? 'keepwarm is off' }
  })

  on('command.run', { command: 'cache-tax' }, async ($, e) => {
    const words = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    const now = await $.clock.now()
    // Raised by this mod itself after a compaction it started (see session.compact); the text is the line shown.
    if (words[0] === 'notice') return { text: words.slice(1).join(' ') }
    if (words[0] === 'guard') {
      if (words[1] !== 'warn' && words[1] !== 'compact') return { text: '/cache-tax guard takes warn or compact' }
      s.guard = words[1]
      await $.store.set(KEY_GUARD, s.guard)
      return { text: s.guard === 'compact' ? 'guard set to compact: a cold send compacts the old conversation first, then goes through' : 'guard set to warn: a cold send goes through with its price shown' }
    }
    return { text: card(s, now) }
  })

  // The message that pays. Only its first character is read.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'plugin') return next(e)
    s.idleCompacted = false
    if (typeof e.text !== 'string' || e.text.trimStart().startsWith('/')) return next(e)
    // Held while a compaction runs, whether or not it is cold by the clock any more: it goes out after, in order.
    if (s.held) {
      s.held.push(e.text)
      return { drop: 'compact-when-cold: compacting the old conversation first; this message follows the earlier one.' }
    }
    const now = await $.clock.now()
    if (!isCold(s, now) || s.ctx < s.bigTokens) return next(e)
    if (s.guard === 'warn') {
      $.ui.log(`${guardText(s, now)} Sending anyway; keepwarm will hold the cache for ${fmtDuration(AUTO_WARM_MS)} once it lands.`)
      s.coldWritePending = true
      return next(e)
    }
    // A resubmitted prompt is the person's words as plain text: images, system notices and context blocks cannot be carried, so those go out as they are.
    if (e.isMeta || (e.attachments?.length ?? 0) > 0 || (e.context?.length ?? 0) > 0) {
      $.ui.log(`compact-when-cold: ${guardText(s, now)} This message carries more than text, so it is sent as it is.`)
      s.coldWritePending = true
      return next(e)
    }
    $.ui.log(`compact-when-cold: ${guardText(s, now)} Holding this message, compacting, then sending the same message. If compaction fails it stays unsent.`)
    s.held = [e.text]
    s.coldWritePending = true
    // Detached: a command cannot run inside the hook the turn waits on.
    void $.clock.after(0, () => { void compactThenResend($, s) })
    return { drop: 'compact-when-cold: the prompt cache is cold, so the conversation is compacted before this message is sent. If compaction fails the message stays unsent and you are told to run /compact and resend.' }
  })

  on('turn.step', async function* ($, e, next) {
    if (!e.agentId) s.lastRequestAt = await $.clock.now()
    yield* next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) return r
    const now = await $.clock.now()
    // turn.step stamps the exact request time; when no step of this turn did, the turn's end is the floor.
    if (now - s.lastRequestAt > e.durationMs) s.lastRequestAt = now
    s.compacted = false
    s.ackedAt = 0
    const u = e.usage
    if (u) {
      if (u.model) s.lastModel = u.model
      const prev = s.ctx
      // A turn's usage is its responses summed, so a ten-step turn reports ten
      // reads of the context. The live window is the engine's figure; the sum
      // is only the fallback for a host that reports no tokens.
      const write = u.cache_creation_input_tokens
      const live = (await $.session.usage()).context.tokens
      s.ctx = live && live > 0 ? live : u.input_tokens + u.cache_read_input_tokens + write
      const full = prev > 20000 && write >= 0.5 * prev
      if (full || s.coldWritePending) {
        const price = priceOf(s.lastModel)
        const usd = price ? write * price[1] / 1e6 : null
        s.misses.push({ at: now, tokens: write, usd })
        if (s.deadline < now + AUTO_WARM_MS) {
          await startWindow($, s, AUTO_WARM_MS, s.every)
          $.ui.log(`cold write of ${fmtTok(write)} tokens paid (${fmtUsd(usd)}). Keeping the cache warm for ${fmtDuration(AUTO_WARM_MS)} so it is not paid again today; /keepwarm off to stop.`)
          // Once per turn: this block runs once per top-level turn, and only while no 3h window is already running.
          notify($, `cold write of ${fmtTok(write)} tokens paid${usd == null ? '' : ` (${fmtUsd(usd)})`}; keeping the cache warm for ${fmtDuration(AUTO_WARM_MS)}.`)
        }
      }
    }
    s.coldWritePending = false
    await arm($, s)
    await armCompact($, s)
    return r
  })

  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    if (!e.agentId && !r.skip && s.compactKind) announceCompaction($, s, r.tokensBefore, r.tokensAfter)
    if (!e.agentId) {
      s.compacted = true
      s.compactions += 1
      s.ctx = 0
      s.ackedAt = 0
      disarm(s)
      disarmCompact(s)
    }
    return r
  })
}
