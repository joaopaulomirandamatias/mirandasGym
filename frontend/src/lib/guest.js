import { BUD_BRANDING } from './brand.js'
import { BUDBOOST_SERVER } from './budboost.js'

// The official website and fixed-server app require an account before any config is available.
// Keep demo builds, standalone mobile builds and self-hosted guest policies independent.
export const accountRequired = (mobile, demo) => !!BUDBOOST_SERVER || (BUD_BRANDING && !mobile && !demo)

/**
 * Whether "Continue without account" may be offered, given the public config from /api/config.
 *
 * Guest mode is allowed unless the server has *positively* said otherwise. That asymmetry is the
 * whole point: a config we could not fetch — offline, server restarting, request failed — is not
 * the same answer as `allow_guest: false`, and treating it as one would lock people out of an
 * instance whose admin never disabled anything. An instance that really did disable guests says
 * so on the next successful boot, and the session is ended then (see useStore.boot).
 *
 * Older servers predate the flag and send no `allow_guest` at all; they mean "allowed".
 *
 * @param {{allow_guest?: boolean}|null|undefined} config Parsed /api/config body, or null.
 * @returns {boolean} true when the guest entrance may be shown and used.
 */
export const guestAllowed = config => !(config && config.allow_guest === false)
