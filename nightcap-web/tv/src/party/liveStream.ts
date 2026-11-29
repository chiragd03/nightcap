// The live party's parts for the Samsung/LG app (the shared liveCore.ts: the host's links as a guest opens
// them, the live window, offline or a link that won't play), set up with this TV's server and party; and
// its view over the live player (player/PartyLive). Loaded only in a live party.

import * as live from '../livetv'
import { setUp } from '../../../src/party/liveCore'
import * as store from './store'

setUp({ linkTarget: link => live.linkTarget(link), peek: store.peek, ready: store.ready, subscribe: store.subscribe })

export * from '../../../src/party/liveCore'
export { default as PartyLive } from '../player/PartyLive'
export { LiveWiring, liveTitle, startLiveParty, streamsOf } from '../player/liveParty'
