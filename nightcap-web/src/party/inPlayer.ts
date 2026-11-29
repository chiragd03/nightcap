// The watch party inside the web app's film player: the shared part (inPlayerCore.ts) set up with the web's
// party (store.ts) and a source's languages as this browser plays them (every track only when it can switch
// among them: the smart way, and its kind of file known to be readable here; else the first), and the party's
// view over the film (components/PartyFilm).

import { smartSupported } from '../compat'
import { provenReadable } from '../smartReadable'
import { playableLanguages } from './check'
import { setUp } from './inPlayerCore'
import { loadParty } from './lite'
import * as store from './store'

setUp({ store, load: loadParty, languagesOf: (s, smart) => playableLanguages(s, smart ?? (smartSupported() && provenReadable(s))) })

export * from './inPlayerCore'
export { default as PartyFilm, clock } from '../components/PartyFilm'
export { leave, end, ELSEWHERE } from './store'
