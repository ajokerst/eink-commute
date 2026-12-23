# Changelog

## 1.0.0 - 2026-12-23 - First public version

### Fixed

- The web page and API now answer only to localhost, IP addresses and names in `ALLOWED_HOSTS`. Before, another website could reach them through DNS rebinding.
- A QR sign-in can only be completed for a code this app created. Before, another website could make the app sign in to a different SwitchBot account.
- Running without Docker now listens on this computer only, not the whole network.
- Error logs no longer contain sign-in tokens or searched addresses.
- Address search runs when you press Enter or Search. Searching while you type is not allowed by the OpenStreetMap Nominatim usage policy.
- The OHGO region can be set with `OHGO_REGION`. It was fixed to Columbus.
- The OHGO key is no longer sent to a "next page" link that points to another host.
- Changing `TZ_NAME` now takes effect after settings have been saved.
- A damaged `secrets.json` is left in place instead of being overwritten, and settings files with a byte order mark load correctly.
- Malformed requests return an error message with a 4xx status instead of a server error or a lookup of position 0,0.
- `deploy.ps1` no longer stops with a PowerShell error when Docker prints a warning.

### Changed

- No page or device name is preset. Nothing is sent to the display until a page is chosen.
- The interface uses neutral greys. Green, amber and red still show status and traffic.
