// The watch party inside the Samsung/LG app's film player: the shared part (inPlayerCore.ts) set up with
// this TV's party (store.ts) and a source's languages as this TV plays them (every track where its player
// can switch them, else the first), and the party's view over the film (player/PartyFilm). Loaded by the
// player only when it opens for a party.

import { playableLanguages } from '../../../src/party/check'
import { setUp } from '../../../src/party/inPlayerCore'
import { tvHost } from '../player/tvHost'
import { loadParty } from './lite'
import * as store from './store'

setUp({ store, load: loadParty, languagesOf: (s, switchable) => playableLanguages(s, switchable ?? tvHost.tracksSwitchable(s)) })

export * from '../../../src/party/inPlayerCore'
export { default as PartyFilm, PartyStrip } from '../player/PartyFilm'
