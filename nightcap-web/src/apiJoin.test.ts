import { afterEach, describe, expect, it, vi } from 'vitest'

// This browser's households (api.ts with signIns.ts): joining another keeps the first; a switch, a join or a
// sign-out leaves this household's watch party first and clears its state, never another household's;
// signing out leaves only this tab's household, keeps the tab signed out and forgets the owner key; an answer
// for a household switched away from isn't used; and the owner key goes only with a household's admin
// actions and page loads, checked again each minute, dropped in every tab when refused.

function memory() {
  const m = new Map<string, string>()
  const s = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v) }, removeItem: (k: string) => { m.delete(k) }, clear: () => m.clear() }
  return new Proxy(s, { ownKeys: () => [...m.keys()], getOwnPropertyDescriptor: (_, k) => (m.has(String(k)) ? { enumerable: true, configurable: true, value: m.get(String(k)) } : undefined) }) as unknown as Storage & { getItem(k: string): string | null }
}

type Sent = { path: string; headers: Headers; body: string }
type Answer = { status?: number; body: unknown; headers?: Record<string, string> }
async function rig(answers: Record<string, Answer | ((n: number) => Answer)> = {}, before: (local: Storage, session: Storage) => void = () => {}) {
  const local = memory(), session = memory()
  before(local, session)
  vi.stubGlobal('localStorage', local)
  vi.stubGlobal('sessionStorage', session)
  vi.stubGlobal('navigator', { userAgent: 'Chrome/1 Mac OS', onLine: true })
  const sent: Sent[] = []
  let joins = 0
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    sent.push({ path, headers: new Headers(init.headers), body: String(init.body ?? '') })
    const n = sent.filter(x => x.path === path).length - 1
    const given = answers[path]
    const a = (typeof given === 'function' ? given(n) : given) ?? (path === '/join' ? { body: [{ household: { id: 'h1', name: 'Home' }, key: 'k1' }, { household: { id: 'h2', name: 'Cabin' }, key: 'k2' }][joins++] } : { body: { ok: true } })
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, headers: { 'Content-Type': 'application/json', ...a.headers } })
  })
  const api = await import('./api')
  return { api, local, session, sent }
}

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules() })

/** Two households kept (h1 Home, h2 Cabin); this tab on [on]; party state of both; before the API loads. */
const both = (on: 'h1' | 'h2') => (local: Storage, session: Storage) => {
  local.setItem('nightcap.signIns', JSON.stringify([{ id: 'h1', name: 'Home', key: 'k1', profile: 'p1', at: 1 }, { id: 'h2', name: 'Cabin', key: 'k2', profile: 'p2', at: 2 }]))
  local.setItem('nightcap.signIn.last', on)
  session.setItem('nightcap.signIn.active', on)
  for (const h of ['h1', 'h2']) {
    local.setItem(`nightcap.party.@${h}.saved`, '{}')
    local.setItem(`nightcap.party.@${h}.hosts`, '{}')
    local.setItem(`nightcap.party.@${h}.pendingEnd`, '{}')
    local.setItem(`nightcap.h.${h}.profiles`, '[]')
  }
}

describe('households on this browser', () => {
  it('joining another keeps the first (no leave); this household\'s party is left first', async () => {
    const { api, sent } = await rig()
    await api.join({ household: 'h1' })
    api.profile.set('p1')
    const order: string[] = []
    api.beforeSignOut(async () => { order.push('party left') })
    await api.join({ code: 'ABC' })
    expect(sent.map(s => s.path)).toEqual(['/join', '/join'])
    expect(order).toEqual(['party left'])
    expect(api.device.get()).toBe('k2')
    expect(api.profile.get()).toBeNull()
    expect(api.myHouseholds().map(h => [h.name, h.active])).toEqual([['Cabin', true], ['Home', false]])
  })

  it('a switch on Cabin clears Cabin\'s party state only; Home\'s party and kept profiles stay', async () => {
    const { api, local } = await rig({}, both('h2'))
    let told = 0
    api.onIdentityChange(() => { told++ })
    await api.switchHousehold('h1')
    expect(told).toBe(1)
    expect(api.device.get()).toBe('k1')
    expect(api.profile.get()).toBe('p1')
    expect(local.getItem('nightcap.party.@h2.saved')).toBeNull()
    expect(local.getItem('nightcap.party.@h2.pendingEnd')).not.toBeNull()
    expect(local.getItem('nightcap.party.@h1.saved')).not.toBeNull()
    expect(local.getItem('nightcap.party.@h1.hosts')).not.toBeNull()
    expect(local.getItem('nightcap.h.h1.profiles')).not.toBeNull()
  })

  it('signing out leaves only this tab\'s household, its kept things, the owner key; the others stay', async () => {
    const { api, local, session, sent } = await rig({}, both('h2'))
    session.setItem('nightcap.owner', 'secret')
    session.setItem('nightcap.owner.ok', String(Date.now()))
    session.setItem('nightcap.admin', 'adm')
    await api.signOut()
    expect(sent.filter(s => s.path === '/launcher/leave').map(s => s.headers.get('X-Device-Key'))).toEqual(['k2'])
    expect(api.device.get()).toBeNull()
    expect(api.myHouseholds().map(h => h.name)).toEqual(['Home'])
    expect(session.getItem('nightcap.owner')).toBeNull()
    expect(session.getItem('nightcap.owner.ok')).toBeNull()
    expect(session.getItem('nightcap.admin')).toBeNull()
    expect(local.getItem('nightcap.h.h2.profiles')).toBeNull()
    expect(local.getItem('nightcap.party.@h2.saved')).toBeNull()
    expect(local.getItem('nightcap.party.@h1.saved')).not.toBeNull()
    expect(local.getItem('nightcap.h.h1.profiles')).not.toBeNull()
  })

  it('a tab signed out stays signed out, though another tab used another household last (challenger M3)', async () => {
    const { api, local } = await rig({}, both('h2'))
    local.setItem('nightcap.signIn.last', 'h1')
    await api.signOut()
    expect(api.device.get()).toBeNull()
    expect(api.myHouseholds().some(h => h.active)).toBe(false)
  })

  it('leaving another household sends its own key; this tab stays where it is', async () => {
    const { api, sent } = await rig()
    await api.join({ household: 'h1' })
    await api.join({ code: 'ABC' })
    await api.leaveHousehold('h1')
    expect(sent.filter(s => s.path === '/launcher/leave').map(s => s.headers.get('X-Device-Key'))).toEqual(['k1'])
    expect(api.device.get()).toBe('k2')
    expect(api.myHouseholds().map(h => h.name)).toEqual(['Cabin'])
  })

  it('a key the server no longer knows ends that sign-in only', async () => {
    const { api } = await rig({ '/launcher/home.json': { status: 401, body: {}, headers: { 'X-Join-Again': '1' } } })
    await api.join({ household: 'h1' })
    await api.join({ code: 'ABC' })
    await expect(api.homeFeed()).rejects.toBeInstanceOf(api.NotSignedIn)
    expect(api.device.get()).toBeNull()
    expect(api.myHouseholds().map(h => h.name)).toEqual(['Home'])
  })

  it('an answer that comes after a switch isn\'t used', async () => {
    let release: () => void = () => {}
    const { api } = await rig({}, both('h2'))
    vi.stubGlobal('fetch', () => new Promise(done => { release = () => done(new Response('{"rows":[]}', { status: 200, headers: { 'Content-Type': 'application/json' } })) }))
    const asked = api.homeFeed()
    await api.switchHousehold('h1')
    release()
    await expect(asked).rejects.toBeInstanceOf(api.SwitchedAway)
  })

  it('the sign-in kept before becomes the first household; profiles.json names it (and every join)', async () => {
    const { api, local } = await rig({ '/launcher/profiles.json': { body: { profiles: [], me: null, household: { id: 'hx', name: 'Our home' } } } },
      l => { l.setItem('nightcap.device', 'old'); l.setItem('nightcap.profile', 'p9') })
    expect(api.device.get()).toBe('old')
    expect(local.getItem('nightcap.device')).toBeNull()
    await api.profiles()
    expect(api.myHouseholds().map(h => [h.id, h.name, h.profile])).toEqual([['hx', 'Our home', 'p9']])
    expect(api.device.get()).toBe('old')
  })

  it('identifying every sign-in by its own key: one kept twice for a household kept once (the working one); a dead key goes', async () => {
    const { api, sent } = await rig({}, l => {
      l.setItem('nightcap.signIns', JSON.stringify([
        { id: 'earlier', name: null, key: 'old', profile: 'p1', at: 1 },
        { id: 'h1', name: 'Home', key: 'dead', profile: null, at: 2 },
        { id: 'h2', name: 'Cabin', key: 'k2', profile: null, at: 3 },
      ]))
      l.setItem('nightcap.signIn.last', 'h2')
    })
    vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
      const key = new Headers(init.headers).get('X-Device-Key')
      sent.push({ path, headers: new Headers(init.headers), body: '' })
      if (key === 'dead') return new Response('{}', { status: 401, headers: { 'X-Join-Again': '1', 'Content-Type': 'application/json' } })
      const household = key === 'old' ? { id: 'h1', name: 'Home' } : { id: 'h2', name: 'Cabin' }
      return new Response(JSON.stringify({ profiles: [], household }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    await api.identifyAll()
    expect(api.myHouseholds().map(h => [h.id, h.key]).sort()).toEqual([['h1', 'old'], ['h2', 'k2']])
  })

  it('a join that made room says whose browser went, once the app has opened again', async () => {
    const { api, session } = await rig({ '/join': { body: { household: { id: 'h1', name: 'Home' }, key: 'k1', madeRoom: 'Chrome on Windows' } } })
    const joined = await api.join({ code: 'ABC' })
    expect(joined.madeRoom).toBe('Chrome on Windows')
    expect(session.getItem('nightcap.notice.next')).toBe('Made room by removing Chrome on Windows, unused for a while')
  })
})

describe('the owner key on household calls', () => {
  const owner = { '/server/households.json': { body: { server: 'N', mode: 'home', households: [] } }, '/server/version.json': { body: { version: '1' } } }
  const sentKey = (sent: Sent[], path: string) => sent.filter(s => s.path === path).at(-1)!.headers.get('X-Owner-Key')

  it('only with admin actions and page loads, once the owner\'s pages took it; never a poll or a viewer\'s call', async () => {
    const { api, sent } = await rig({ ...owner, '/household/admin.json': { body: { pinSet: false, unlocked: true, owner: true } } })
    await api.join({ household: 'h1' })
    api.ownerKey.set('secret')
    await api.adminStatus().catch(() => {})
    expect(sentKey(sent, '/household/admin.json')).toBeNull()
    await api.ownerHouseholds()
    await api.adminStatus()
    expect(sentKey(sent, '/household/admin.json')).toBe('secret')
    await api.removeUnusedDevices(30)
    expect(sentKey(sent, '/household/devices/remove-unused')).toBe('secret')
    await api.devicesActivity()
    expect(sentKey(sent, '/household/devices.json')).toBe('secret')
    await api.devicesActivity(true)
    expect(sentKey(sent, '/household/devices.json')).toBeNull()
    await api.profiles().catch(() => {})
    expect(sentKey(sent, '/launcher/profiles.json')).toBeNull()
    await api.homeFeed().catch(() => {})
    expect(sentKey(sent, '/launcher/home.json')).toBeNull()
  })

  it('checked with the owner\'s pages again after a minute: refused there, not sent', async () => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const { api, sent } = await rig({ '/server/households.json': { body: { households: [] } },
      '/household/admin.json': { body: { pinSet: false, unlocked: true, owner: true } },
      '/server/version.json': n => (n === 0 ? { body: { version: '1' } } : { status: 403, body: { error: 'nope' } }) })
    await api.join({ household: 'h1' })
    api.ownerKey.set('secret')
    await api.ownerHouseholds()
    now += 61_000
    await api.adminStatus().catch(() => {})
    expect(sent.filter(s => s.path === '/server/version.json')).toHaveLength(1)
    expect(sentKey(sent, '/household/admin.json')).toBe('secret')
    now += 61_000
    await api.adminStatus().catch(() => {})
    expect(sent.filter(s => s.path === '/server/version.json')).toHaveLength(2)
    expect(sentKey(sent, '/household/admin.json')).toBeNull()
    expect(api.ownerKey.get()).toBeNull()
    vi.restoreAllMocks()
  })

  it('a household\'s admin status saying it isn\'t the owner\'s: dropped, in every tab', async () => {
    const posted: unknown[] = []
    vi.stubGlobal('BroadcastChannel', class { onmessage = null; postMessage(m: unknown) { posted.push(m) } })
    const { api, sent } = await rig({ ...owner, '/household/admin.json': { body: { pinSet: true, unlocked: false } } })
    await api.join({ household: 'h1' })
    api.ownerKey.set('secret')
    await api.ownerHouseholds()
    await api.adminStatus()
    expect(sentKey(sent, '/household/admin.json')).toBe('secret')
    expect(api.ownerKey.get()).toBeNull()
    expect(posted).toEqual(['drop'])
    await api.adminStatus()
    expect(sentKey(sent, '/household/admin.json')).toBeNull()
  })

  it('a household route saying X-Owner-Key: refused: dropped, in every tab', async () => {
    const posted: unknown[] = []
    vi.stubGlobal('BroadcastChannel', class { onmessage = null; postMessage(m: unknown) { posted.push(m) } })
    const { api, sent } = await rig({ ...owner, '/household/sources.json': { body: { streamAddons: [] }, headers: { 'X-Owner-Key': 'refused' } } })
    await api.join({ household: 'h1' })
    api.ownerKey.set('secret')
    await api.ownerHouseholds()
    await api.sources()
    expect(sentKey(sent, '/household/sources.json')).toBe('secret')
    expect(api.ownerKey.get()).toBeNull()
    expect(posted).toEqual(['drop'])
    await api.sources()
    expect(sentKey(sent, '/household/sources.json')).toBeNull()
  })

  it('refused by the owner\'s pages: not sent any more; a key given anew waits until it\'s taken', async () => {
    const { api, sent, session } = await rig({ '/server/households.json': { status: 403, body: { error: 'nope' } },
      '/household/admin.json': { body: { pinSet: false, unlocked: true, owner: true } } })
    await api.join({ household: 'h1' })
    session.setItem('nightcap.owner', 'old')
    session.setItem('nightcap.owner.ok', String(Date.now()))
    await api.adminStatus().catch(() => {})
    expect(sentKey(sent, '/household/admin.json')).toBe('old')
    const e = await api.ownerHouseholds().catch(x => x)
    expect(e).toBeInstanceOf(api.WrongOwnerKey)
    expect(e.hadKey).toBe(true)
    await api.adminStatus().catch(() => {})
    expect(sentKey(sent, '/household/admin.json')).toBeNull()
    api.ownerKey.set('new')
    await api.adminStatus().catch(() => {})
    expect(sentKey(sent, '/household/admin.json')).toBeNull()
  })

  it('Open: joins as "Server owner" the first time (an old unused owner invite cancelled), then just switches', async () => {
    const { api, sent } = await rig({
      ...owner,
      '/server/households/h1/invites.json': { body: { invites: [{ id: 'old', label: 'Server owner', state: 'open' }, { id: 'tv', label: 'Den TV', state: 'open' }] } },
      '/server/households/h1/invite': { body: { id: 'i', code: 'OWNERCODE', path: '/join', label: 'Server owner', expiresAt: '' } },
    })
    api.ownerKey.set('secret')
    await api.openAsOwner('h1')
    expect(sent.filter(s => /\/cancel$/.test(s.path)).map(s => s.path)).toEqual(['/server/households/h1/invites/old/cancel'])
    const join = sent.find(s => s.path === '/join')!
    expect(JSON.parse(join.body)).toMatchObject({ code: 'OWNERCODE', device: 'Server owner', kind: 'browser' })
    expect(JSON.parse(sent.find(s => s.path === '/server/households/h1/invite')!.body)).toEqual({ label: 'Server owner' })
    expect(api.device.get()).toBe('k1')
    await api.join({ code: 'ABC' })
    const n = sent.length
    await api.openAsOwner('h1')
    expect(sent.slice(n).some(s => s.path === '/join' || s.path.endsWith('/invite'))).toBe(false)
    expect(api.device.get()).toBe('k1')
  })

  it('Open that couldn\'t join: its invite is cancelled', async () => {
    const { api, sent } = await rig({
      ...owner,
      '/server/households/h1/invites.json': { body: { invites: [] } },
      '/server/households/h1/invite': { body: { id: 'i9', code: 'OWNERCODE', path: '/join', label: 'Server owner', expiresAt: '' } },
      '/join': { status: 403, body: { error: 'full' } },
    })
    api.ownerKey.set('secret')
    await expect(api.openAsOwner('h1')).rejects.toBeTruthy()
    expect(sent.some(s => s.path === '/server/households/h1/invites/i9/cancel')).toBe(true)
  })

  it('Open finds the sign-in kept from before is that household (as the server says it): switched, not joined', async () => {
    const { api, sent } = await rig({
      ...owner,
      '/launcher/profiles.json': { body: { profiles: [], household: { id: 'h1', name: 'Home' } } },
    }, l => { l.setItem('nightcap.device', 'old'); l.setItem('nightcap.profile', 'p9') })
    api.ownerKey.set('secret')
    await api.openAsOwner('h1')
    expect(sent.some(s => s.path === '/join')).toBe(false)
    expect(api.myHouseholds().map(h => [h.id, h.name])).toEqual([['h1', 'Home']])
  })
})
