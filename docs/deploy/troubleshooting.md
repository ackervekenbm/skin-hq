# Troubleshooting

Part of the [deployment guides](README.md).

## First checks

1. Is it running? `docker compose ps` (or OMV's **Services** list, or
   `systemctl status skin-hq`).
2. `curl http://<server>:8090/api/health` → `{"ok":true,...}`.
3. The [logs](operations.md#logs): the last lines before a restart say why.

## Symptoms

| Symptom | Fix |
|---|---|
| The stack refuses to start: `set SKINHQ_SESSION_KEY in Environment` (or `in .env`) | The key is missing from the Environment box / `.env` |
| The log says `SKINHQ_SESSION_KEY is required in production` | Bare Node: the key isn't in `/etc/skin-hq.env`, or the unit lacks `EnvironmentFile=` |
| The container restarts with `SqliteError: unable to open database file` | The data folder can't be handed to uid 1000: it is on NTFS/exFAT/FAT, or on a read-only mount. The log line starting with `skin-hq: could not give` says which folder. Move it to a Linux filesystem |
| "Steam session expired — sign in again" | The session's cookies drop after about a day; the app renews them with the stored refresh token on its own. This message means Steam refused that token too (password change, signed out everywhere, months unused), or the session was saved by a version before the renewal. Sign in again. Also expected after changing `SKINHQ_SESSION_KEY` |
| Steam answers 429 / prices stop filling in | Steam is rate-limiting. The sync backs off on its own and a throttled session is *not* signed out. Wait a few minutes, then **Sync now** |
| The CSFloat column is empty | `CSFLOAT_API_KEY` isn't set (or isn't named in the compose file's `environment:`): Settings then says "CSFloat is off". If it is set, the sync's errors say why: a rejected key, rate limiting or an outage stops CSFloat for the rest of that sync, and the next sync tries again. Right after the upgrade that switched CSFloat to euros, its old dollar prices are gone until each item's next price refresh |
| CSFloat says something when you list an item | That is CSFloat's own message, shown as it came. Onboarding, identity check (KYC) or payout setup: finish it on csfloat.com, then list again. "Not tradable" or a trade lock: wait until Steam lets you trade the item. A minimum or maximum price: change the price. "Rejected the API key" with no other text: check `CSFLOAT_API_KEY` |
| "the CSFloat key belongs to another Steam account" | The CSFloat key is from a different Steam account than the one signed in to SkinHQ. SkinHQ then stops reading CSFloat listings and refuses to list. Use the key of the same account |
| A red CSFloat line: "listed on Steam and CSFloat" or "no longer in your inventory" | SkinHQ tried to take the CSFloat listing down and couldn't, or it was made on the CSFloat website. Delist it on CSFloat (or cancel the Steam listing) yourself; the line goes away with the next CSFloat read |
| A card has no "Sold ≈" line | It needs `CSFLOAT_API_KEY`, and only skins with a float get one (not cases, stickers, charms or vanilla knives). Sales are fetched for 40 skins per sync, each once a day, so a large inventory fills in over a few hours. An item nobody sold on CSFloat in 90 days has none |
| The Skinport column is empty | Skinport limits its free price list to 8 requests per 5 minutes, shared by everyone behind the same public IP address. When it refuses, the sync's errors say so and the app leaves Skinport alone for 6 minutes, then tries again at the next sync. The last good Skinport prices stay on screen meanwhile |
| A sell stays "awaiting approval" | Confirm (or decline) it in the Steam Mobile app. The app checks with Steam after 90 s and stops waiting after 30 min. While Steam does not answer, or you are signed out, it keeps waiting: the sell may have gone through |
| `Unknown host name. Add it to SKINHQ_ALLOWED_HOSTS` (HTTP 421) | You opened it through a host name that isn't listed. Add the name to `SKINHQ_ALLOWED_HOSTS` (comma-separated) and restart. IP addresses and `localhost` always work |
| The page loads but every action fails, behind a proxy | It is served under a sub-path. Give it its own host name ([https.md](https.md)) |
| The port is already in use | Change the left-hand side of `"8090:3000"` |
| **Pull** is denied | Stale GitHub credentials for the user running Docker: `docker logout ghcr.io` (and with `sudo`), then pull again |
| `no matching manifest for linux/arm/v7` | The host runs a 32-bit OS. Reinstall with a 64-bit one ([why](README.md#the-contract-every-route-shares)) |

## Next

- [operations.md](operations.md): settings, backups, logs
- Back to the overview: [README.md](README.md)
