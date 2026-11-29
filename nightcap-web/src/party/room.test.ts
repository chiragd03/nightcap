import { describe, expect, it } from 'vitest'
import type { State } from './client'
import type { Found } from './check'
import { allSet, buttonsOf, codeCard, eventFor, languageName, languageRows, lookOf, seatOrder, standing, startLabel, stepsOf, tallyOf, versionWords, type Look, type Mine } from './room'
import type { Member, Snap } from './wire'

// The room's words and rules, as the Android TV's PartyActivity has them (with the browser's own words
// for this device, D2 and D6).

const mem = (id: string, o: Partial<Member> = {}): Member => ({ id, name: id.toUpperCase(), host: false, here: true, status: null, avatar: null, copies: null, ...o })
const st = (members: Member[], o: Partial<State> = {}, snap: Partial<Snap> | null = {}): State => ({
  code: '123456', host: true, link: 'connected', me: 'h', members, hostHere: true, ended: null,
  snap: snap === null ? null : { n: 1, title: { kind: 'vod', id: 'tt1', type: 'movie', name: 'Film' }, pick: null, playing: false, pos: 0, at: 0, open: false,
    started: false, stall: false, jumpWait: 6000, countdown: 3000, seq: null, ...snap }, ...o,
})
const said = (copy: string, extra: Record<string, unknown> = {}) => ({ status: { ready: false, title: 'tt1', copy, ...extra } })
const found = (copy: Found['copy'], o: Partial<Found> = {}): Found => ({ link: null, copy, sources: 3, quality: '1080p', size: 1, unplayable: false, ...o })
const mine = (o: Partial<Mine> = {}): Mine => ({ failed: false, told: true, found: null, sources: 3, empty: false, unplayable: false, ...o })
const looksOf = (s: State) => new Map(s.members.map(m => [m.id, lookOf(m, 'tt1', s.snap?.open === true, 3000, 0)] as const))

describe('seats', () => {
  it('every word the TV’s seats say', () => {
    const w = (o: Partial<Member>, started = false, secs = 0) => lookOf(mem('a', o), 'tt1', started, 3000, secs).words
    expect(w({ here: false })).toBe('Away')
    expect(lookOf(mem('a'), null, false, 3000, 0).words).toBe('Here')
    expect(w({})).toBe('Checking…')
    expect(w({ status: { title: 'other', copy: 'exact' } })).toBe('Checking…')
    expect(w(said('exact', { behindMs: 5000 }), true)).toBe('5 s behind')
    expect(w(said('exact', { behindMs: 3000 }), true)).toBe('Ready')
    expect(w(said('exact', { paused: true }), true)).toBe('Paused')
    // (Left the film, still in the party: Away once started, before behind or paused.)
    expect(w(said('exact', { watching: false, ready: false, behindMs: 5000 }), true)).toBe('Away')
    expect(w(said('exact', { watching: false }), false)).toBe('Ready')
    expect(w(said('checking'), false, 14)).toBe('Checking…')
    expect(w(said('checking'), false, 15)).toBe('Checking…  15 s')
    for (const c of ['exact', 'close', 'unsure']) expect(w(said(c))).toBe('Ready')
    expect(w(said('other'))).toBe('May go out of step')
    expect(w(said('different'))).toBe('May go out of step')
    expect(w(said('language'))).toBe('Different language')
    expect(w(said('waiting'))).toBe('Waiting')
    expect(w(said('notReady'))).toBe('Downloading')
    expect(w(said('none'))).toBe("Doesn't have it")
    expect(w(said('unknown'))).toBe("Couldn't check")
    expect(w({ status: { title: 'tt1', ready: true } })).toBe('Ready')
    expect(w({ status: { title: 'tt1' } })).toBe('Here')
  })

  it('events when a seat stops checking', () => {
    const look = (copy: string, extra = {}) => lookOf(mem('a', said(copy, extra)), 'tt1', false, 3000, 0)
    expect(eventFor(mem('a', said('exact', { q: '4K' })), look('exact'))).toBe('A is ready, in 4K.')
    expect(eventFor(mem('a', said('exact')), look('exact'))).toBe('A is ready.')
    expect(eventFor(mem('a'), look('other'))).toBe("A's copy is a bit different. Some scenes may go out of step.")
    expect(eventFor(mem('a'), look('language'))).toBe("A's copy is in a different language.")
    expect(eventFor(mem('a'), look('notReady'))).toBe("A's copy is still downloading.")
    expect(eventFor(mem('a'), look('none'))).toBe("A doesn't have this.")
    expect(eventFor(mem('a'), look('unknown'))).toBe("Couldn't reach A's Nightcap.")
    expect(eventFor(mem('a'), look('waiting'))).toBeNull()
  })

  it('you first, then the host, then in the order they came; at most the room’s limit', () => {
    const s = st([mem('b'), mem('h', { host: true }), mem('a'), mem('me')], { me: 'me', host: false })
    expect(seatOrder(s, 10).map(m => m.id)).toEqual(['me', 'h', 'b', 'a'])
    expect(seatOrder(s, 3).map(m => m.id)).toEqual(['me', 'h', 'b'])
  })
})

describe('the code card', () => {
  it('its hint and size', () => {
    const host = mem('h', { host: true, ...said('exact') })
    expect(codeCard(st([host]), false, 10)).toEqual({ hint: 'On their TV: Join party, then this code', small: false })
    expect(codeCard(st([host, mem('a', said('checking'))]), false, 10).hint).toBe('On their TV: Join party, then this code')
    expect(codeCard(st([host, mem('a', said('exact'))]), false, 10)).toEqual({ hint: 'Late friends can still join', small: true })
    expect(codeCard(st([host, mem('a')]), true, 10)).toEqual({ hint: 'Late friends can still join', small: true })
    expect(codeCard(st([host, mem('a')], { host: false, me: 'a' }), false, 10)).toEqual({ hint: 'Share this code to invite more', small: true })
    expect(codeCard(st([host, mem('a')]), false, 2).hint).toBe('Party full (2)')
  })
  it('all set: nobody checking, waiting, without a copy or unchecked', () => {
    const host = mem('h', { host: true, ...said('exact') })
    expect(allSet(st([host, mem('a', said('other'))]))).toBe(true)
    for (const c of ['checking', 'waiting', 'none', 'unknown']) expect(allSet(st([host, mem('a', said(c))]))).toBe(false)
    expect(allSet(st([host, mem('a', { here: false })]))).toBe(true)
    expect(allSet(st([host], {}, null))).toBe(false)
  })
})

describe('Start', () => {
  const host = mem('h', { host: true, ...said('exact') })
  const pick = { files: [['aaaaaaaaaaaa']], torrent: '', quality: '1080p', size: 4, length: 0, language: 'hi', original: 'en' }
  const early = { quality: '1080p', waitedMs: 10_000, goodMatchMs: 60_000 }
  const late = { ...early, waitedMs: 61_000 }
  it('without the ones who don’t have it; everyone has a good match; still finding one; the best found', () => {
    expect(startLabel(st([host, mem('a', said('none'))]))).toBe('Start without A')
    expect(startLabel(st([host, mem('a', said('none')), mem('b', said('unknown'))]))).toBe('Start without A and B')
    expect(startLabel(st([host, mem('a', said('none')), mem('b', said('unknown')), mem('c', said('none'))]))).toBe('Start without 3 people')
    // ("Start without" wins, whatever the match.)
    expect(startLabel(st([host, mem('a', said('none')), mem('b', said('exact'))], {}, { pick }), early)).toBe('Start without A')
    // Everyone here has the party's very file in the host's quality.
    expect(startLabel(st([host, mem('a', said('exact'))], {}, { pick }), early)).toBe('Start  ·  everyone has 1080p Hindi')
    expect(startLabel(st([host, mem('a', said('exact'))], {}, { pick }), { ...early, quality: 'best' })).toBe('Start  ·  everyone has 1080p Hindi')
    expect(startLabel(st([host, mem('a', said('exact'))], {}, { pick: { ...pick, quality: '', language: '' } }), { ...early, quality: '' })).toBe('Start for everyone')
    // (Away: not waited for.)
    expect(startLabel(st([host, mem('a', { here: false })], {}, { pick }), early)).toBe('Start  ·  everyone has 1080p Hindi')
    // Not yet: another quality, a close copy, someone still checking or with add-ons still answering, no party file.
    expect(startLabel(st([host, mem('a', said('exact'))], {}, { pick }), { ...early, quality: '4K' })).toBe('Start now  ·  still finding a good match')
    expect(startLabel(st([host, mem('a', said('close'))], {}, { pick }), early)).toBe('Start now  ·  still finding a good match')
    expect(startLabel(st([host, mem('a')], {}, { pick }), early)).toBe('Start now  ·  still finding a good match')
    expect(startLabel(st([host, mem('a', said('checking', { more: 2 }))], {}, { pick }), early)).toBe('Start now  ·  still finding a good match')
    expect(startLabel(st([host, mem('a', said('exact'))]), early)).toBe('Start now  ·  still finding a good match')
    // After the wait: the best found.
    expect(startLabel(st([host, mem('a', said('close'))], {}, { pick }), late)).toBe('Start with the best found')
    expect(startLabel(st([host, mem('a', said('exact'))], {}, { pick }), late)).toBe('Start  ·  everyone has 1080p Hindi')
  })

  it('the host’s buttons', () => {
    const b = (s: State, m: Mine | null, o: Partial<Parameters<typeof buttonsOf>[0]> = {}) =>
      buttonsOf({ st: s, title: s.snap?.title ?? null, started: s.snap?.open === true, mine: m, hostName: 'H', leave: 'End party', langs: 1, language: 'en',
        hostsOwn: false, ownDiffers: false, ...o }).map(x => `${x.label}${x.act ? '' : ' (shown)'}`)
    expect(b(st([host], {}, null), null)).toEqual(['Pick something', 'End party'])
    expect(b(st([host], {}, { open: true }), mine({ found: found('exact') }))).toEqual(['▶  Back to the film', 'End party'])
    expect(b(st([host]), null)).toEqual(['Checking your Nightcap… (shown)', 'End party'])
    expect(b(st([host]), mine({ found: found('none') }))).toEqual(['↻  Check again', 'Pick something else', 'End party'])
    expect(b(st([host], { link: 'connecting' }), mine({ found: found('exact') }))).toEqual(['▶  Start  ·  connecting… (shown)', 'End party'])
    expect(b(st([host], { link: 'reconnecting' }), mine({ found: found('exact') }))).toEqual(['▶  Start  ·  reconnecting… (shown)', 'End party'])
    const p = (o: Partial<State> = {}) => st([host], o, { pick })
    expect(b(p(), mine({ failed: true, told: false }), { matching: early })).toEqual(['▶  Start  ·  everyone has 1080p Hindi', '↻  Check again', 'End party'])
    expect(b(p(), mine({ found: found('exact') }), { langs: 2, language: 'hi', matching: late })).toEqual(['▶  Start  ·  everyone has 1080p Hindi', 'Language: Hindi', 'End party'])
    expect(b(st([host, mem('a', said('close'))], {}, { pick }), mine({ found: found('other') }), { ownDiffers: true, matching: early }))
      .toEqual(['▶  Start now  ·  still finding a good match', 'Match my copy', 'End party'])
    expect(b(st([host, mem('a', said('close'))], {}, { pick }), mine({ found: found('exact') }), { ownDiffers: true, matching: late }))
      .toEqual(['▶  Start with the best found', 'End party'])
    expect(b(p(), mine({ found: found('exact') }), { hostsOwn: true, matching: early })).toEqual(['▶  Start  ·  everyone has 1080p Hindi', 'Match most TVs', 'End party'])
    expect(b(st([host], { ended: 'host' }), null)).toEqual(['Back'])
  })

  it('a guest’s buttons', () => {
    const g = (s: State, m: Mine | null) => buttonsOf({ st: { ...s, host: false, me: 'a' }, title: s.snap?.title ?? null, started: s.snap?.open === true,
      mine: m, hostName: 'H', leave: 'Leave party', langs: 0, language: '', hostsOwn: false, ownDiffers: false }).map(x => x.label)
    const people = [host, mem('a')]
    expect(g(st(people, {}, null), null)).toEqual(['Waiting for H to pick something', 'Leave party'])
    expect(g(st(people), mine({ found: found('exact') }))).toEqual(['Waiting for H to start', 'Leave party'])
    expect(g(st(people), mine({ found: found('other') }))).toEqual(['Waiting for H to start', '↻  Check again', 'Leave party'])
    expect(g(st(people, {}, { open: true, pick: { codes: [] } }), mine({ found: found('exact') }))).toEqual(['▶  Watch with the party', 'Leave party'])
    expect(g(st(people, {}, { open: true, pick: { codes: [] } }), mine({ found: found('none') }))).toEqual(["You don't have this", '↻  Check again', 'Leave party'])
    expect(g(st(people, {}, { open: true, pick: { codes: [] } }), null)).toEqual(['Checking your Nightcap…', 'Leave party'])
    // (D6: copies, none of which plays in this browser.)
    expect(g(st(people, {}, { open: true, pick: { codes: [] } }), mine({ found: found('none', { unplayable: true }), unplayable: true })))
      .toEqual(["Doesn't play in this browser", '↻  Check again', 'Leave party'])
    // (No version (nobody comparable), or its own check failed: it watches along anyway.)
    expect(g(st(people, {}, { open: true }), null)).toEqual(['▶  Watch with the party', 'Leave party'])
  })
})

describe('the live line', () => {
  const host = mem('h', { host: true, ...said('exact') })
  const line = (s: State, m: Mine | null = mine({ found: found('exact') }), started = s.snap?.open === true) =>
    standing({ st: s, looks: looksOf(s), tid: s.snap ? 'tt1' : null, hostName: 'H', started, mine: m })
  it('the host’s', () => {
    expect(line(st([host], {}, null))).toBe('Pick a film or show, then Watch together.')
    expect(line(st([host, mem('a')], {}, { open: true }))).toBe('Playing for everyone')
    expect(line(st([host]))).toBe('Waiting for friends. Share the code.')
    expect(line(st([host, mem('a')]), mine({ failed: true, told: false }))).toBe("Couldn't reach your Nightcap. Check again in a moment.")
    expect(line(st([host, mem('a')]), mine({ empty: true }))).toBe("You don't have this. Pick something else.")
    expect(line(st([host, mem('a')]), mine({ empty: true, unplayable: true }))).toBe("Your copies don't play in this browser. Pick something else.")
    expect(line(st([host, mem('a')]))).toBe('Checking 1 TV…')
    expect(line(st([host, mem('a'), mem('b', said('checking'))]))).toBe('Checking 2 TVs…')
    expect(line(st([host, mem('a', said('notReady'))]))).toBe("A's copy is still downloading.")
    expect(line(st([host, mem('a', said('notReady')), mem('b', said('notReady'))]))).toBe("A and B's copies are still downloading.")
    expect(line(st([host, mem('a', said('notReady')), mem('b', said('notReady')), mem('c', said('notReady'))]))).toBe('3 copies are still downloading.')
    expect(line(st([host, mem('a', said('none'))]))).toBe("Everyone else is set. A doesn't have it.")
    expect(line(st([host, mem('a', said('none')), mem('b', said('none'))]))).toBe("Everyone else is set. A and B don't have it.")
    expect(line(st([host, mem('a', said('none')), mem('b', said('none')), mem('c', said('none'))]))).toBe("Everyone else is set. 3 people don't have it.")
    expect(line(st([host, mem('a', said('unknown'))]))).toBe("Couldn't reach A's TV. You can start without them.")
    expect(line(st([host, mem('a', said('unknown')), mem('b', said('unknown'))]))).toBe("Couldn't reach 2 TVs. You can start without them.")
    expect(line(st([host, mem('a', said('waiting'))]))).toBe("Waiting to hear from A's TV.")
    expect(line(st([host, mem('a', said('waiting')), mem('b', { status: { title: 'tt1' } })]))).toBe("Waiting to hear from A and B's TVs.")
    expect(line(st([host, mem('a', said('exact'))]))).toBe("Everyone's set. Start when you're ready.")
  })
  it('a guest’s', () => {
    const g = (s: State, m: Mine | null) => line({ ...s, host: false, me: 'a' }, m)
    const people = (hostCopy = 'exact') => [mem('h', { host: true, ...said(hostCopy) }), mem('a')]
    expect(g(st(people(), {}, null), null)).toBe('Waiting for H to pick something to watch.')
    expect(g(st(people(), {}, { open: true }), mine({ found: found('none') }))).toBe('The party started without you.')
    expect(g(st(people(), {}, { open: true }), mine({ found: found('exact') }))).toBe('Playing now')
    expect(g(st(people()), null)).toBe('Checking your Nightcap…')
    expect(g(st(people()), mine({ told: false }))).toBe('Checking your Nightcap…')
    expect(g(st(people()), mine({ told: false, failed: true }))).toBe("Couldn't reach your Nightcap. Check again in a moment.")
    expect(g(st(people()), mine({ found: found('none') }))).toBe('H can start without you.')
    expect(g(st(people('none')), mine())).toBe("H's Nightcap didn't find this. Waiting for H.")
    expect(g(st(people('unknown')), mine())).toBe("H's Nightcap couldn't check. Waiting for H.")
    expect(g(st(people()), mine())).toBe("Waiting for H's TV…")
    expect(g(st(people(), {}, { pick: { codes: [] } }), mine())).toBe('Matching with the party…')
    expect(g(st(people(), {}, { pick: { codes: [] } }), mine({ found: found('notReady') }))).toBe('Your copy is still downloading. Waiting for H to start.')
    expect(g(st(people(), {}, { pick: { codes: [] } }), mine({ found: found('close') }))).toBe("You're set. Waiting for H to start.")
  })
})

describe('the steps and the verdict', () => {
  const host = mem('h', { host: true })
  const run = (s: State, m: Mine | null, o: Partial<Parameters<typeof stepsOf>[0]> = {}) =>
    stepsOf({ st: s, mine: m, hostName: 'H', started: s.snap?.open === true, secs: 0, freshDone: false, freshShared: false, ownDiffers: false, ...o })
  const words = (r: ReturnType<typeof stepsOf>) => r.steps.map(x => `${x.state}:${x.words}`)
  it('the host’s, before Start', () => {
    expect(words(run(st([host]), null, { secs: 7 }))).toEqual(['now:Finding it on your Nightcap…   7 s', "next:Comparing everyone's copies", 'next:Picking the one most of you have'])
    expect(words(run(st([host]), null, { secs: 4 }))[0]).toBe('now:Finding it on your Nightcap…')
    expect(run(st([host]), mine({ failed: true, told: false })).verdict).toMatchObject({ head: "Couldn't reach your Nightcap.", sub: 'Check again in a moment.' })
    expect(run(st([host]), mine({ found: found('none') })).verdict).toMatchObject({ head: "You don't have this.", sub: 'Pick something else.' })
    expect(run(st([host]), mine({ found: found('none'), unplayable: true })).verdict).toMatchObject({ head: "Your copies don't play in this browser." })
    expect(words(run(st([host]), mine({ found: found('exact', { sources: 1 }) })))).toEqual(['done:Your Nightcap found 1 source', "done:Compared everyone's copies", 'now:Picked the one most of you have'])
    expect(words(run(st([host], {}, { pick: { codes: [] } }), mine({ found: found('exact', { sources: 0 }) }), { freshShared: true })))
      .toEqual(['done:Your Nightcap found nothing for it', "done:Compared everyone's copies", 'done:Picked the one most of you have'])
    const picked = st([host], {}, { pick: { codes: [], language: 'hi' } })
    expect(run(picked, mine({ found: found('exact') }))).toEqual({ heading: null, steps: [], verdict: null })
    expect(run(picked, mine({ found: found('other') }), { ownDiffers: true }).verdict).toMatchObject({ head: "Your copy is a bit different from your friends'.",
      sub: 'Some scenes may go out of step. Match your copy instead, or start anyway.' })
    expect(run(picked, mine({ found: found('other') })).verdict).toBeNull()
    expect(run(picked, mine({ found: found('language') })).verdict).toMatchObject({ head: "Your copy isn't in Hindi.", sub: 'Pick another language, or start anyway.' })
    // (Started, ended, or not connected: nothing.)
    expect(run(st([host], {}, { open: true }), null).steps).toEqual([])
    expect(run(st([host], { link: 'reconnecting' }), null).steps).toEqual([])
  })
  it('a guest’s', () => {
    const g = (snap: Partial<Snap>, m: Mine | null, o = {}) => run(st([host, mem('a')], { host: false, me: 'a' }, snap), m, o)
    const r = g({}, null)
    expect(r.heading).toBe('MATCHING WITH THE PARTY')
    expect(words(r)).toEqual(['now:Finding it on your Nightcap…', 'next:Telling the party what you have', 'next:Matching with the party'])
    expect(words(g({}, mine({ sources: 2 })))).toEqual(['done:Your Nightcap found 2 sources', 'done:Told the party what you have', "now:Waiting for H's TV"])
    expect(words(g({}, mine({ found: found('exact') }), { freshDone: true }))).toEqual(['done:Your Nightcap found 3 sources', 'done:Told the party what you have', 'done:Matched with the party'])
    expect(g({}, mine({ failed: true, told: false })).verdict?.head).toBe("Couldn't reach your Nightcap.")
    const v = (copy: Found['copy'], o: Partial<Found> = {}, pick: Record<string, unknown> | null = { codes: [], length: 7_740_000, language: 'hi' }) =>
      g({ pick }, mine({ found: found(copy, o) })).verdict
    expect(v('exact')).toMatchObject({ head: "You're ready. You'll be in sync.", sub: null })
    expect(v('close')?.head).toBe("You're ready. You'll be in sync.")
    expect(v('notReady')).toMatchObject({ head: 'Your copy is still downloading.', sub: "It plays once it's ready." })
    expect(v('none')).toMatchObject({ head: "You don't have this.", sub: null })
    expect(v('none', { unplayable: true })?.head).toBe("Your copies don't play in this browser.")
    expect(v('language')).toMatchObject({ head: 'Your copy is in a different language.', sub: 'You can still watch along. To hear Hindi, add a source in Hindi, then Check again.' })
    expect(v('unsure')).toMatchObject({ head: "You're ready.", sub: null })
    expect(v('other')).toMatchObject({ head: 'Your copy is a bit different. Some scenes may go out of step.', sub: 'Look for a source that runs 2 h 09 min  ·  Hindi, then Check again.' })
    expect(v('different', {}, { codes: [] })?.sub).toBe('Add another source for it, then Check again.')
    // (A guest's steps go on after Start.)
    expect(g({ open: true }, null).steps).toHaveLength(3)
  })
})

describe('the tally, names, the language sheet', () => {
  const l = (words: string, ring: Look['ring'] = 'plain'): Look => ({ ring, icon: null, color: '', words })
  it('counts as the seats go, zeros left out', () => {
    expect(tallyOf([l('Ready', 'ok'), l('Ready', 'ok'), l('May go out of step', 'warn'), l('Different language', 'warn'), l('5 s behind', 'warn'),
      l('Downloading', 'info'), l('Checking…', 'spin'), l("Doesn't have it", 'bad'), l("Couldn't check", 'dashed'), l('Away', 'dashed'),
      l('Waiting'), l('Here'), l('Paused')]))
      .toBe("2 ready  ·  1 may go out of step  ·  1 different language  ·  1 behind  ·  1 downloading  ·  1 checking  ·  1 don't have it  ·  1 couldn't check  ·  1 away  ·  3 waiting")
    expect(tallyOf([l('Ready', 'ok')])).toBe('1 ready')
  })
  it('language names in English, as the TV’s Java names them', () => {
    expect(languageName('hi')).toBe('Hindi')
    expect(languageName('en')).toBe('English')
    expect(languageName('ta')).toBe('Tamil')
    expect(languageName('es')).toBe('Spanish')
    expect(languageName('ja')).toBe('Japanese')
    expect(languageName('qq')).toBe('QQ')
    expect(languageName('HI')).toBe('Hindi')
    // (Java takes a region tag as a language it has no name for: its code, in capitals.)
    expect(languageName('pt-BR')).toBe('PT-BR')
    expect(languageName('en-us')).toBe('EN-US')
    expect(languageName('hin')).toBe('HIN')
    // (Java's own names: the old codes it keeps, Tagalog not Filipino, Bangla.)
    expect(languageName('iw')).toBe('Hebrew')
    expect(languageName('he')).toBe('Hebrew')
    expect(languageName('in')).toBe('Indonesian')
    expect(languageName('tl')).toBe('Tagalog')
    expect(languageName('nb')).toBe('Norwegian Bokmål')
    expect(languageName('zh')).toBe('Chinese')
    expect(languageName('')).toBe('')
  })
  it('a version’s length and language', () => {
    expect(versionWords({ length: 7_740_000, language: 'hi' })).toBe('2 h 09 min  ·  Hindi')
    expect(versionWords({ length: 45 * 60_000 })).toBe('45 min')
    expect(versionWords({ length: 0, language: '' })).toBeNull()
  })
  it('the language sheet: most homes first, out of the homes here', () => {
    expect(languageRows(new Map([['en', 1], ['hi', 2], ['', 1]]), 'hi', 4)).toEqual([
      { code: 'hi', label: 'Hindi  ·  2 of 4 homes', chosen: true }, { code: 'en', label: 'English  ·  1 of 4 homes', chosen: false }])
    expect(languageRows(new Map([['en', 1]]), 'hi', 1)[0].label).toBe('English  ·  1 of 1 home')
  })
})
