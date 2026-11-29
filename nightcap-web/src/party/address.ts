// The safety check of a party relay's address, the TV's own (Party.kt PartyAddress; API.md, Watch
// parties, "What the TV checks"): the server sends each address in its one form, so only the safety
// part is checked here. A relay failing it is left out, so a page is never sent to an address the check
// wouldn't allow.

const WHOLE = /^(https|http):\/\/([A-Za-z0-9.-]+|\[[0-9A-Fa-f:]+\])(?::([1-9][0-9]{0,4}))?$/
const IPV4 = /^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$/
const LABEL = /^[A-Za-z0-9-]+$/

/** Whether [url] is a home relay (http on a home network address: true) or a public one (https with a
 * name: false); null when it fails the check. */
export function relayHome(url: string): boolean | null {
  const m = WHOLE.exec(url)
  if (!m) return null
  const [, scheme, host, port] = m
  if (port && Number(port) > 65535) return null
  if (scheme === 'http') return homeIpv4(host) || homeIpv6(host) ? true : null
  return publicName(host) ? false : null
}

/** Four plain numbers (0-255, no leading zeros) in 10/8, 172.16/12 or 192.168/16. */
function homeIpv4(host: string) {
  const m = IPV4.exec(host)
  if (!m) return false
  const n = m.slice(1).map(Number)
  if (n.some(x => x > 255)) return false
  return n[0] === 10 || (n[0] === 172 && n[1] >= 16 && n[1] <= 31) || (n[0] === 192 && n[1] === 168)
}

/** A bracketed IPv6 address in fd00::/8. */
function homeIpv6(host: string) {
  if (!host.startsWith('[') || !host.endsWith(']')) return false
  const halves = host.slice(1, -1).toLowerCase().split('::')
  if (halves.length > 2) return false
  const groups = halves.map(h => (h === '' ? [] : h.split(':')))
  const all = groups.flat()
  if (all.some(g => g === '' || g.length > 4)) return false
  if (halves.length === 2 ? all.length > 7 : all.length !== 8) return false
  // (The first group, written out, starts with fd: a "::" first is 0.)
  const first = groups[0][0]
  return first !== undefined && first.padStart(4, '0').startsWith('fd')
}

/** A name with a dot, whose last part starts with a letter, not a home-only name. */
function publicName(host: string) {
  const h = host.toLowerCase()
  const labels = h.split('.')
  if (labels.length < 2 || labels.some(l => !LABEL.test(l))) return false
  if (!/[a-z]/.test(labels[labels.length - 1][0])) return false
  return h !== 'localhost' && !h.endsWith('.localhost') && !h.endsWith('.local') && !h.endsWith('.lan')
}
