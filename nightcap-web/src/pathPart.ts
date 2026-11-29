// One part of an address on the server, or of a route in the app, made from a title's type or id. A title can
// come from a watch party's stranger: every part is encoded ("/", "?", "#", "..") so it stays one part. A ":"
// stays as it is, so an episode's address is the same as ever ("tt0903747:5:13").

export const pathPart = (s: string) => {
  const e = encodeURIComponent(s).replace(/%3A/gi, ':')
  // (Dots alone step up a level, encoded or not ("%2E%2E" too): such a part becomes one that names nothing.
  // Party titles never have one: wire.ts safeTitle.)
  return /^\.+$/.test(e) || e === '' ? '-' : e
}
