# pathway · trial

A 24-hour trial copy of the pathway journal app, for reviewers. Live at **https://backwithsnacks.github.io/pathway-trial/**.

It is a separate app from the real one (https://backwithsnacks.github.io/tasks/):

- Its own storage: every saved item starts with `pathwayTrial_` (localStorage keys, the `pathwayTrial_media` IndexedDB database
  and the `pathwayTrial_v…` / `pathwayTrial_settings` caches). It never reads, changes or deletes the real app's data.
- Its own offline helper (`sw.js`), which only controls `/pathway-trial/`.
- Its own name (“pathway · trial”), purple colour and an icon with a TRIAL badge.
- No developer tools.

## How the 24-hour links work
- Each reviewer gets their own link: `…/pathway-trial/#t=<token>.<signature>`. The token holds `{ name, id, createdAt, expiresAt }`
  and is signed with an ECDSA P-256 private key that only exists on the owner's laptop (in `tools/make-link.html`,
  which is never uploaded: `tools/` is in `.gitignore`).
- The app only has the **public** key (`trial-config.js`). It checks the signature on every start, so links can't be made up or edited.
- The time comes from the website (the HTTP `Date` header of a fresh request), not from the phone's clock.
- Offline use is allowed for 1 hour after the last online check. A link that expired once is remembered on the phone.
- See `trial.js` for the details.

## Settings
`trial-config.js` holds the public key and the Google Form link. `tools/make-link.html` shows the exact text to paste there.
