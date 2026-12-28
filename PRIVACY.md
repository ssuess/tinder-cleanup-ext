# Privacy Policy — Tinder Cleanup

**Last updated:** April 12, 2026

## What data the extension accesses

Tinder Cleanup reads match data (names, photos, match dates, message counts, distances) from API responses that your browser already receives when you use tinder.com. It makes additional API calls to collect data only when you click "Load distances": it then requests the profiles of your matches from Tinder to read their distance.

## How data is stored

All match data is stored locally in your browser using `chrome.storage.local`. Match data is cleared automatically each time you reload tinder.com. Distances are stored separately and expire after 24 hours.

## What data is transmitted

**None.** Tinder Cleanup does not send any data to any external server, analytics service, or third party. The only network requests the extension makes go to Tinder's servers and are initiated explicitly by you: unmatch calls through the Execute button and profile lookups through the Load distances button.

## Permissions used

- **storage** — to save your filter settings and temporarily hold match data locally
- **sidePanel** — to display the extension interface as a side panel
- **tabs** — to navigate to match conversations when you click a profile photo, and to reload the Tinder tab after unmatching
- **host_permissions (api.gotinder.com)** — to send unmatch requests to Tinder's API on your behalf

## Data retention

Match data is held only for the duration of your browser session and is cleared on each page reload. Distances are ignored after 24 hours and removed the next time a distance is saved. Filter settings persist across sessions until you change them.

## Contact

If you have questions about this privacy policy, open an issue on the [GitHub repository](https://github.com/ssuess/tinder-cleanup-ext).
