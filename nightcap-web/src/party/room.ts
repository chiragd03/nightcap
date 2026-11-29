// The party room's words and what it shows, worked out from the party's state: a port of the Android
// TV's room (PartyActivity: seats, steps and verdict, the live line, the tally, the code card and the
// buttons), so a browser's room says what a TV's says. Pure: room.test.ts checks the TV's rules. Where a
// browser isn't a TV (owner decisions D2, D6): lines about this device say "Nightcap" or "copy" rather
// than "TV", and a browser that can't play any of its copies says so.

import type { State } from './client'
import { deviceWords } from './deviceWords'
import { pickOf, type Found } from './check'
import type { Member } from './wire'
import { languageName } from './languageNames'

export { languageName }

type Json = Record<string, unknown>

export type Ring = 'plain' | 'spin' | 'ok' | 'warn' | 'bad' | 'info' | 'dashed'
export type Look = { ring: Ring; icon: string | null; color: string; words: string }
export const COLORS = { ok: '#7edfa3', bad: '#ff8a80', info: '#8ec8ff', wait: 'rgba(238, 241, 247, 0.9)', lamp: 'var(--lamp)', muted: 'var(--muted)' }

const text = (v: unknown) => (typeof v === 'string' && v && v !== 'null' ? v : null)
export const titleId = (t: Json | null | undefined) => text(t?.id)

/** The party's version as the room shows it: how long it runs and its language ("2 h 09 min  ·  Hindi"). */
export function versionWords(pick: Json): string | null {
  const ms = typeof pick.length === 'number' ? pick.length : 0
  // (Kotlin's Math.round: halves up.)
  const m = Math.floor(ms / 60_000 + 0.5)
  const runs = ms <= 0 ? null : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`
  const l = text(pick.language)
  const lang = l ? languageName(l) : null
  return [runs, lang].filter(Boolean).join('  ·  ') || null
}

/** What a person's seat says. [checkingSecs]: how long their seat has said "Checking…". */
export function lookOf(m: Member, tid: string | null, started: boolean, behindMs: number, checkingSecs: number): Look {
  const C = COLORS
  if (!m.here) return { ring: 'dashed', icon: null, color: C.muted, words: 'Away' }
  if (tid === null) return { ring: 'plain', icon: null, color: C.muted, words: 'Here' }
  const s = m.status && m.status.title === tid ? m.status : null
  // (Every device checks as soon as a title is picked.)
  if (!s) return { ring: 'spin', icon: null, color: C.wait, words: 'Checking…' }
  if (started) {
    // (Left the film for another page or app, still in the party.)
    if (s.watching === false) return { ring: 'dashed', icon: null, color: C.muted, words: 'Away' }
    const behind = typeof s.behindMs === 'number' ? Math.trunc(s.behindMs) : 0
    if (behind > behindMs) return { ring: 'warn', icon: 'party_behind', color: C.lamp, words: `${Math.trunc(behind / 1000)} s behind` }
    if (s.paused === true) return { ring: 'plain', icon: 'party_pause', color: C.muted, words: 'Paused' }
  }
  switch (s.copy) {
    case 'checking': return { ring: 'spin', icon: null, color: C.wait, words: checkingSecs >= 15 ? `Checking…  ${checkingSecs} s` : 'Checking…' }
    case 'exact': case 'close': case 'unsure': return { ring: 'ok', icon: 'party_check', color: C.ok, words: 'Ready' }
    case 'other': return { ring: 'warn', icon: 'party_wave', color: C.lamp, words: 'May go out of step' }
    case 'language': return { ring: 'warn', icon: 'party_wave', color: C.lamp, words: 'Different language' }
    case 'waiting': return { ring: 'plain', icon: null, color: C.muted, words: 'Waiting' }
    case 'different': return { ring: 'warn', icon: 'party_length', color: C.lamp, words: 'May go out of step' }
    case 'notReady': return { ring: 'info', icon: 'party_wait', color: C.info, words: 'Downloading' }
    case 'none': return { ring: 'bad', icon: 'party_cross', color: C.bad, words: "Doesn't have it" }
    case 'unknown': return { ring: 'dashed', icon: 'party_alert', color: C.muted, words: "Couldn't check" }
    default: return s.ready === true ? { ring: 'ok', icon: 'party_play', color: C.ok, words: 'Ready' } : { ring: 'plain', icon: null, color: C.muted, words: 'Here' }
  }
}

/** The line a seat's check result gives the room, once it stops checking. */
export function eventFor(m: Member, look: Look): string | null {
  switch (look.words) {
    case 'Ready': { const q = text(m.status?.q); return `${m.name} is ready` + (q ? `, in ${q}.` : '.') }
    case 'May go out of step': return `${m.name}'s copy is a bit different. Some scenes may go out of step.`
    case 'Different language': return `${m.name}'s copy is in a different language.`
    case 'Downloading': return `${m.name}'s copy is still downloading.`
    case "Doesn't have it": return `${m.name} doesn't have this.`
    case "Couldn't check": return `Couldn't reach ${m.name}'s Nightcap.`
    default: return null
  }
}

/** You first, then the host, then in the order they came (at most the room's limit). */
export const seatOrder = (st: State, most: number) =>
  st.members.map((m, i) => [m, i] as const).sort(([a, ia], [b, ib]) => (rank(a, st) - rank(b, st)) || (ia - ib)).map(([m]) => m).slice(0, most)
const rank = (m: Member, st: State) => (m.id === st.me ? 0 : m.host ? 1 : 2)

const copyFor = (m: Member, tid: string | null | undefined) => (m.status && m.status.title === tid ? (typeof m.status.copy === 'string' ? m.status.copy : '') : null)

/** Everyone here is set: nobody checking, nobody without a copy (the host's own file found). */
export function allSet(st: State): boolean {
  const tid = titleId(st.snap?.title)
  if (tid === null) return false
  return st.members.filter(m => m.here).every(m => {
    const c = copyFor(m, tid)
    return c !== null && c !== 'checking' && c !== 'waiting' && c !== 'none' && c !== 'unknown'
  })
}

/** The code card's hint, and whether it's shown smaller (once the host has gathered everyone). */
export function codeCard(st: State, started: boolean, most: number): { hint: string; small: boolean } {
  const others = st.members.filter(m => !m.host && m.here).length
  const set = others > 0 && allSet(st)
  const hint = st.members.length >= most ? `Party full (${most})` : !st.host ? 'Share this code to invite more'
    : others > 0 && (started || allSet(st)) ? 'Late friends can still join' : 'On their TV: Join party, then this code'
  return { hint, small: !st.host || started || set }
}

/** This device's check, as the room knows it. [json]: its server answered (its copies told); [failed]:
 * it couldn't be asked; [found]: its file for the party's version (null: looking, or no version yet). */
export type Mine = { failed: boolean; told: boolean; found: Found | null; sources: number; empty: boolean; unplayable: boolean }

const checking = (mine: Mine | null) => mine === null || (mine.found === null && !mine.failed)

/** One step of this device's check: done (a tick), now (a turning ring), next (a dot). */
export type Step = { state: 'done' | 'now' | 'next'; words: string }
export type Verdict = { icon: string; color: string; head: string; sub: string | null }

/** This device's check, step by step, then its verdict. [secs]: seconds since the check began; [fresh]:
 * the check (or the room's pick) has only just come. */
export function stepsOf(o: { st: State; mine: Mine | null; hostName: string; started: boolean; secs: number; freshDone: boolean; freshShared: boolean
  ownDiffers: boolean }): { heading: string | null; steps: Step[]; verdict: Verdict | null } {
  const { st, mine, hostName, started } = o
  const steps: Step[] = []
  let verdict: Verdict | null = null
  const snap = st.snap
  const busy = checking(mine)
  const secs = busy && o.secs >= 5 ? `   ${o.secs} s` : ''
  const sources = (n: number) => (n === 0 ? 'Your Nightcap found nothing for it' : `Your Nightcap found ${n} source${n === 1 ? '' : 's'}`)
  const C = COLORS
  const failed: Verdict = { icon: 'party_alert', color: C.muted, head: "Couldn't reach your Nightcap.", sub: 'Check again in a moment.' }
  const lang = languageName(text(snap?.pick?.language) ?? '')
  if (snap && st.ended === null && st.link === 'connected') {
    if (st.host && !started) {
      const f = mine?.found
      if (busy) {
        steps.push({ state: 'now', words: `${deviceWords().finding}${secs}` }, { state: 'next', words: "Comparing everyone's copies" },
          { state: 'next', words: 'Picking the one most of you have' })
      } else if (mine!.failed) verdict = failed
      else if (f!.copy === 'none') verdict = mine!.unplayable || f!.unplayable
        ? { icon: 'party_cross', color: C.bad, head: deviceWords().noneHere, sub: 'Pick something else.' }
        : { icon: 'party_cross', color: C.bad, head: "You don't have this.", sub: 'Pick something else.' }
      else if (snap.pick === null || o.freshShared) {
        steps.push({ state: 'done', words: sources(f!.sources) }, { state: 'done', words: "Compared everyone's copies" },
          { state: snap.pick === null ? 'now' : 'done', words: 'Picked the one most of you have' })
      } else if (f!.copy === 'other' && o.ownDiffers) {
        // (Most homes have another version than this one: some scenes won't line up.)
        verdict = { icon: 'party_wave', color: C.lamp, head: "Your copy is a bit different from your friends'.",
          sub: `Some scenes may go out of step. ${deviceWords().matchInstead}, or start anyway.` }
      } else if (f!.copy === 'language') {
        verdict = { icon: 'party_wave', color: C.lamp, head: `Your copy isn't in ${lang}.`, sub: 'Pick another language, or start anyway.' }
      }
    } else if (!st.host) {
      const f = mine?.found ?? null
      // (Its own copies told, the party's version not picked yet.)
      const told = !!mine?.told && f === null
      if (busy && !told) {
        steps.push({ state: 'now', words: `${deviceWords().finding}${secs}` }, { state: 'next', words: 'Telling the party what you have' },
          { state: 'next', words: 'Matching with the party' })
      } else if (told) {
        steps.push({ state: 'done', words: sources(mine!.sources) }, { state: 'done', words: 'Told the party what you have' },
          { state: 'now', words: `Waiting for ${hostName}'s TV` })
      } else if (o.freshDone && f !== null) {
        steps.push({ state: 'done', words: sources(f.sources) }, { state: 'done', words: 'Told the party what you have' }, { state: 'done', words: 'Matched with the party' })
      } else if (mine!.failed) verdict = failed
      else {
        switch (f!.copy) {
          case 'exact': case 'close': verdict = { icon: 'party_check', color: C.ok, head: "You're ready. You'll be in sync.", sub: null }; break
          case 'notReady': verdict = { icon: 'party_wait', color: C.info, head: 'Your copy is still downloading.', sub: 'It plays once it\'s ready.' }; break
          case 'none': verdict = { icon: 'party_cross', color: C.bad, head: mine!.unplayable || f!.unplayable ? deviceWords().noneHere : "You don't have this.", sub: null }; break
          case 'language': verdict = { icon: 'party_wave', color: C.lamp, head: 'Your copy is in a different language.',
            sub: `You can still watch along. To hear ${lang}, add a source in ${lang}, then Check again.` }; break
          case 'unsure': verdict = { icon: 'party_check', color: C.ok, head: "You're ready.", sub: null }; break
          default: {
            const v = snap.pick ? versionWords(snap.pick) : null
            verdict = { icon: 'party_wave', color: C.lamp, head: 'Your copy is a bit different. Some scenes may go out of step.',
              sub: v ? `Look for a source that runs ${v}, then Check again.` : 'Add another source for it, then Check again.' }
          }
        }
      }
    }
  }
  return { heading: !st.host && steps.length ? 'MATCHING WITH THE PARTY' : null, steps, verdict }
}

/** Names as a list: "A", "A and B", else a count. */
const two = (names: string[], one: (a: string) => string, pair: (a: string, b: string) => string, many: (n: number) => string) =>
  names.length === 1 ? one(names[0]) : names.length === 2 ? pair(names[0], names[1]) : many(names.length)

/** The room's live line (unless ended, connecting, asking or an event): how things stand. */
export function standing(o: { st: State; looks: Map<string, Look>; tid: string | null; hostName: string; started: boolean; mine: Mine | null }): string {
  const { st, looks, tid, hostName, started, mine } = o
  const others = st.members.filter(m => !m.host && looks.has(m.id))
  const here = others.filter(m => m.here)
  const said = (w: string) => here.filter(m => looks.get(m.id)?.words === w).map(m => m.name)
  const missing = said("Doesn't have it")
  const checkingN = here.filter(m => looks.get(m.id)?.ring === 'spin').length
  const downloading = said('Downloading')
  const unchecked = said("Couldn't check")
  const unsure = here.filter(m => { const w = looks.get(m.id)?.words; return w === 'Here' || w === 'Waiting' }).map(m => m.name)
  const hostCopy = copyFor(st.members.find(m => m.host) ?? ({} as Member), tid)
  const own = mine?.found ?? null
  if (tid === null) return st.host ? 'Pick a film or show, then Watch together.' : `Waiting for ${hostName} to pick something to watch.`
  if (st.host) {
    if (started) return 'Playing for everyone'
    if (here.length === 0) return 'Waiting for friends. Share the code.'
    // (This device's own check: its friends wait on it, not the other way round.)
    if (mine?.failed) return "Couldn't reach your Nightcap. Check again in a moment."
    if (mine?.empty) return mine.unplayable ? `${deviceWords().noneHere} Pick something else.` : "You don't have this. Pick something else."
    if (checkingN > 0) return `Checking ${checkingN} TV${checkingN === 1 ? '' : 's'}…`
    if (downloading.length) return two(downloading, a => `${a}'s copy is still downloading.`, (a, b) => `${a} and ${b}'s copies are still downloading.`, n => `${n} copies are still downloading.`)
    if (missing.length) return two(missing, a => `Everyone else is set. ${a} doesn't have it.`, (a, b) => `Everyone else is set. ${a} and ${b} don't have it.`, n => `Everyone else is set. ${n} people don't have it.`)
    if (unchecked.length) return unchecked.length === 1 ? `Couldn't reach ${unchecked[0]}'s TV. You can start without them.` : `Couldn't reach ${unchecked.length} TVs. You can start without them.`
    if (unsure.length) return two(unsure, a => `Waiting to hear from ${a}'s TV.`, (a, b) => `Waiting to hear from ${a} and ${b}'s TVs.`, n => `Waiting to hear from ${n} TVs.`)
    return "Everyone's set. Start when you're ready."
  }
  if (started && own?.copy === 'none') return 'The party started without you.'
  if (started) return 'Playing now'
  if (mine === null || (!mine.told && !mine.failed)) return 'Checking your Nightcap…'
  if (mine.failed) return "Couldn't reach your Nightcap. Check again in a moment."
  if (own?.copy === 'none') return `${hostName} can start without you.`
  if (!st.snap?.pick) {
    if (hostCopy === 'none') return `${hostName}'s Nightcap didn't find this. Waiting for ${hostName}.`
    if (hostCopy === 'unknown') return `${hostName}'s Nightcap couldn't check. Waiting for ${hostName}.`
    return `Waiting for ${hostName}'s TV…`
  }
  if (own === null) return 'Matching with the party…'
  if (own.copy === 'notReady') return `Your copy is still downloading. Waiting for ${hostName} to start.`
  return `You're set. Waiting for ${hostName} to start.`
}

/** The tally under the seats: everyone but the host, as their seats go (zero counts left out); and one
 * bar segment each. */
export function tallyOf(looks: Look[]): string {
  const n = (f: (l: Look) => boolean) => looks.filter(f).length
  const parts: [number, string][] = [
    [n(l => l.words === 'Ready'), 'ready'],
    [n(l => l.ring === 'warn' && !l.words.endsWith('behind') && l.words !== 'Different language'), 'may go out of step'],
    [n(l => l.words === 'Different language'), 'different language'],
    [n(l => l.words.endsWith('behind')), 'behind'],
    [n(l => l.words === 'Downloading'), 'downloading'],
    [n(l => l.ring === 'spin'), 'checking'],
    [n(l => l.words === "Doesn't have it"), "don't have it"],
    [n(l => l.words === "Couldn't check"), "couldn't check"],
    [n(l => l.words === 'Away'), 'away'],
    [n(l => l.words === 'Waiting' || l.words === 'Here' || l.words === 'Paused'), 'waiting'],
  ]
  return parts.filter(([c]) => c > 0).map(([c, w]) => `${c} ${w}`).join('  ·  ')
}

/** How long the host has waited for a good match: [quality] the host's ("1080p", "best"; "": none), [waitedMs]
 * since its check began, [goodMatchMs] how long Start says "still finding a good match". */
export type Matching = { quality: string; waitedMs: number; goodMatchMs: number }

/** The host's Start (always allowed): without the ones whose Nightcap didn't find it (or couldn't check); else
 * when everyone here has the party's very file in the host's quality ("best": any), so; else still finding a
 * good match for a while, then the best found. */
export function startLabel(st: State, m: Matching = { quality: '', waitedMs: 0, goodMatchMs: 60_000 }): string {
  const tid = titleId(st.snap?.title)
  const others = st.members.filter(x => x.here && !x.host)
  const missing = others.filter(x => { const c = copyFor(x, tid); return c === 'none' || c === 'unknown' }).map(x => x.name)
  if (missing.length === 1) return `Start without ${missing[0]}`
  if (missing.length === 2) return `Start without ${missing[0]} and ${missing[1]}`
  if (missing.length) return `Start without ${missing.length} people`
  const pick = pickOf(st.snap?.pick)
  const everyoneHasIt = !!pick && pick.files.length > 0 && others.every(x => copyFor(x, tid) === 'exact') &&
    (!m.quality || m.quality === 'best' || pick.quality.toLowerCase() === m.quality.toLowerCase())
  const what = [pick?.quality ?? '', pick?.language ? languageName(pick.language) : ''].filter(Boolean).join(' ')
  if (everyoneHasIt) return what ? `Start  ·  everyone has ${what}` : 'Start for everyone'
  if (m.waitedMs < m.goodMatchMs) return 'Start now  ·  still finding a good match'
  return 'Start with the best found'
}

/** One button: [tag] keeps it the same button across updates; no [act]: shown, not pressed. */
export type Btn = { tag: 'start' | 'again' | 'pick' | 'back' | 'busy' | 'leave' | 'lang' | 'own'; label: string; act: string | null }

/** The room's buttons, as the TV's (End or Leave last; a dimmed "Checking your Nightcap…" where there's
 * nothing to press yet). [hostsOwn]: the host asked for its own copy's version; [langs]: how many
 * languages the homes have; [language]: the party's. */
export function buttonsOf(o: { st: State; title: Json | null; started: boolean; mine: Mine | null; hostName: string; leave: string
  langs: number; language: string; hostsOwn: boolean; ownDiffers: boolean; matching?: Matching }): Btn[] {
  const { st, title, started, mine, hostName } = o
  const list: Btn[] = []
  const found = !!mine?.found && mine.found.copy !== 'none'
  const again: Btn = { tag: 'again', label: '↻  Check again', act: 'again' }
  const leave: Btn = { tag: 'leave', label: o.leave, act: 'leave' }
  if (st.ended !== null) return [{ tag: 'back', label: 'Back', act: 'back' }]
  if (st.host) {
    if (title === null) list.push({ tag: 'pick', label: 'Pick something', act: 'pick' })
    else if (started) list.push({ tag: 'start', label: '▶  Back to the film', act: 'film' })
    else if (checking(mine)) list.push({ tag: 'busy', label: 'Checking your Nightcap…', act: null })
    else if (mine!.found?.copy === 'none') list.push(again, { tag: 'pick', label: 'Pick something else', act: 'pick' })
    // (Not connected to the room: a Start would reach nobody.)
    else if (st.link !== 'connected') list.push({ tag: 'start', label: `▶  Start  ·  ${st.link === 'connecting' ? 'connecting…' : 'reconnecting…'}`, act: null })
    else if (mine!.failed) list.push({ tag: 'start', label: `▶  ${startLabel(st, o.matching)}`, act: 'start' }, again)
    else {
      list.push({ tag: 'start', label: `▶  ${startLabel(st, o.matching)}`, act: 'start' })
      // (The party's language, when homes have more than one: everyone hears the same.)
      if (o.langs > 1) list.push({ tag: 'lang', label: `Language: ${languageName(o.language)}`, act: 'lang' })
      // (Only when it changes something; and it can be undone.)
      if (o.hostsOwn || (o.ownDiffers && mine!.found?.copy === 'other')) list.push({ tag: 'own', label: o.hostsOwn ? 'Match most TVs' : deviceWords().matchMine, act: 'own' })
    }
    list.push(leave)
    return list
  }
  const retry = mine !== null && (mine.failed || mine.found?.copy === 'none' || mine.found?.copy === 'other')
  if (title !== null && started && (found || !st.snap?.pick || mine?.failed === true)) list.push({ tag: 'start', label: '▶  Watch with the party', act: 'film' })
  else {
    list.push({ tag: 'busy', act: null, label: title === null ? `Waiting for ${hostName} to pick something` : !started ? `Waiting for ${hostName} to start`
      // (D6, Q1: its Nightcap has copies, none of which plays on this device.)
      : mine?.found?.copy === 'none' ? (mine.unplayable || mine.found.unplayable ? deviceWords().noneHereShort : "You don't have this")
      : 'Checking your Nightcap…' })
  }
  if (title !== null && retry) list.push(again)
  list.push(leave)
  return list
}

/** The language sheet's rows: each language the homes have, the most homes first, with how many of the
 * homes here have it. */
export function languageRows(languages: Map<string, number>, chosen: string, homesHere: number): { code: string; label: string; chosen: boolean }[] {
  const homes = Math.max(1, homesHere)
  return [...languages.entries()].filter(([c]) => c !== '').map((e, i) => [e, i] as const)
    .sort(([[, a], ia], [[, b], ib]) => (b - a) || (ia - ib))
    .map(([[c, n]]) => ({ code: c, label: `${languageName(c)}  ·  ${n} of ${homes} home${homes === 1 ? '' : 's'}`, chosen: c === chosen }))
}
