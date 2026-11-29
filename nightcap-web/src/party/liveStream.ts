// The web app's live party parts (liveCore.ts), set up with its own server and party.

import * as api from '../api'
import { setUp } from './liveCore'
import * as store from './store'

setUp({ linkTarget: link => api.linkTarget(link), peek: store.peek, ready: store.ready, subscribe: store.subscribe })

export * from './liveCore'
