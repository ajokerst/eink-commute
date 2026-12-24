# eink-commute

eink-commute draws the fastest route for your commute right now on a SwitchBot Weather Station e-ink display: to work in the morning, home in the afternoon. It is for people who commute in Ohio, have that display, and are comfortable running two Docker containers.

This is an unofficial project, not affiliated with or endorsed by SwitchBot, ODOT/OHGO, TomTom or OpenStreetMap. It talks to the private web API that SwitchBot's own e-ink editor uses, which SwitchBot can change at any time.

![The board: 31 minutes by the fastest route, one alternative, and a map whose line gets thicker where traffic is heavy](docs/screenshots/board.png)

*Drawn with the public places from the tests, not a real commute.*

## How it works

1. Your own OSRM routing server returns up to three routes with their normal travel time.
2. Live delays and incidents from OHGO (and optionally TomTom) are added to each route.
3. The quickest route is drawn on one page of your display. The previous choice is kept unless another is at least 2 minutes faster.
4. This repeats during the days and hours you choose. The display is updated when something changes, and at least every 30 minutes.

## Requirements

- Docker with Compose (Docker Desktop on Windows or macOS, or Docker Engine on Linux). To run without Docker: Node.js 22 or newer. There are no npm packages to install.
- A SwitchBot Weather Station with the e-ink display, on your own SwitchBot account (shared devices are not listed).
- A spare page on that display. The app replaces everything on the page and never creates pages itself.
- A commute inside Ohio for live traffic. Routing and drawing work wherever your OSRM map covers, but OHGO only reports Ohio roads.
- Address search is limited to the United States.

### What accounts and keys you need

| Item | Needed? | How to get it |
| --- | --- | --- |
| SwitchBot account | Yes | The account your Weather Station is already on. Sign in by scanning a QR code with the SwitchBot app, or with your account email and password. No SwitchBot developer token or secret is used. |
| OHGO API key | For Ohio live traffic | Free. Go to <https://publicapi.ohgo.com>, register, and copy your API key. The app sends it as `Authorization: APIKEY <key>`. |
| TomTom API key | No | Create an account at <https://developer.tomtom.com> and create a key that can use the Routing API. Check TomTom's current free limits. |

The registration screens of these sites are not described here and were not checked against them.

## Install

### 1. Start an OSRM routing server

You need a routing server with a map of your area. These commands build one for Ohio and publish it on port 5002. They follow the usual OSRM Docker steps and have not been run as part of this project; if one fails, see the [OSRM backend documentation](https://github.com/Project-OSRM/osrm-backend). Preparing a state map takes a while and several GB of memory and disk.

Run them one line at a time in PowerShell (Windows) or a terminal (macOS, Linux). On Windows type `curl.exe` instead of `curl`.

```
mkdir osrm
cd osrm
curl -L -o ohio-latest.osm.pbf https://download.geofabrik.de/north-america/us/ohio-latest.osm.pbf
docker run --rm -v "${PWD}:/data" ghcr.io/project-osrm/osrm-backend osrm-extract -p /opt/car.lua /data/ohio-latest.osm.pbf
docker run --rm -v "${PWD}:/data" ghcr.io/project-osrm/osrm-backend osrm-partition /data/ohio-latest.osrm
docker run --rm -v "${PWD}:/data" ghcr.io/project-osrm/osrm-backend osrm-customize /data/ohio-latest.osrm
docker run -d --name osrm-ohio --restart unless-stopped -p 127.0.0.1:5002:5000 -v "${PWD}:/data" ghcr.io/project-osrm/osrm-backend osrm-routed --algorithm mld /data/ohio-latest.osrm
cd ..
```

On Linux with Docker Engine, change `127.0.0.1:5002:5000` to `172.17.0.1:5002:5000` (the address of Docker's default bridge), because the app container cannot reach a port bound to `127.0.0.1`.

### 2. Make a page for the board

In the SwitchBot app or the [e-ink editor](https://e-ink-home-dashboard.switch-bot.com), add a custom page that you do not use for anything else and name it `Traffic` or `Commute`. If your firmware assigns pages to the device's buttons, assign a page with the same name there. Keep only one button page with that name.

### 3. Start the app

1. Download or clone this repository and open a terminal in its folder.
2. Copy the settings file: `Copy-Item .env.example .env` (PowerShell) or `cp .env.example .env` (macOS, Linux).
3. Open `.env` in a text editor. Set `OHGO_REGION` to the OHGO region of your commute (for example `cincinnati` or `columbus`; see OHGO's documentation for the exact names), and `TZ_NAME` to your time zone. For a first trial set `DRY_RUN=1`.
4. Linux only: `mkdir -p data && sudo chown 1000:1000 data`, so the container can write there.
5. Run `docker compose up -d --build`. On Windows you can run `.\deploy.ps1` instead, which also creates `.env` if it is missing.
6. Open <http://localhost:8095>.

## Use

A setup checklist at the top of the page lists what is left to do.

1. **SwitchBot.** Under Settings, click **SwitchBot**. Then either:
   - Click **Connect with SwitchBot app**. In the SwitchBot app tap the scan icon (top right of Home), scan the code and confirm. This login ends after 7 days.
   - Or open **Sign in with email and password (never needs a rescan)**, type your email and password, leave **Remember the password** ticked, and click **Sign in**. The app can then sign in again by itself. The password is saved in plain text; see Safety.
2. **Home and Work.** Click **Commute**. Type an address in the Home box and press Enter (or click **Search**), then click the right result. Or click **Pick on map** and click the map. Do the same for Work. Edit **Label on the board** if you like, then click **Save places**.
3. **Page.** Click **Device & page**. Choose your Weather Station, select the spare page, and click **Use this page**. A page named `Traffic` or `Commute` is picked for you after sign-in.
4. **Traffic key.** Click **Traffic data (OHGO)**, paste the key into **OHGO API key** and click **Save key**. Do the same for TomTom if you have a key.
5. **Schedule.** Click **Schedule**, choose days, start, end, the time to switch to the way home, and how often to update. Click **Save schedule**. **Update the display automatically** is on by default.
6. **Check.** In the Board card, click **To work**, then **To home**, and look at both previews. Click **Refresh** to redraw.
7. **Send.** Click **Push to display**. If you set `DRY_RUN=1`, nothing is sent; set it to `0` in `.env`, run `docker compose up -d`, and push again.

To disconnect from SwitchBot, click **SwitchBot**, then **Disconnect**.

### Windows helper scripts

| Script | What it does |
| --- | --- |
| `.\deploy.ps1` | Builds the image and starts the container |
| `.\logs.ps1` | Follows the logs |
| `.\status.ps1` | Shows container state and the last 60 log lines |
| `.\stop.ps1` | Stops and removes the container; your data folder is kept |

If Windows blocks the scripts, run `powershell -ExecutionPolicy Bypass -File .\deploy.ps1`.

## Options

Set these in `.env`, then run `docker compose up -d`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `OHGO_API_KEY` | empty | OHGO key. A key saved in the web page wins. |
| `OHGO_REGION` | `columbus` | OHGO region to request |
| `TOMTOM_API_KEY` | empty | Optional TomTom key |
| `OSRM_URL` | `http://host.docker.internal:5002` | Your OSRM server |
| `TZ_NAME` | `America/New_York` | Time zone of the schedule |
| `DRY_RUN` | `0` | `1` = never change the display |
| `SWITCHBOT_CLIENT_ID` | built in | Override if SwitchBot changes its web client id |
| `ALLOWED_HOSTS` | empty | Extra host names the page may be opened with |
| `DATA_DIR_HOST` | `./data` | Host folder for settings and secrets |

Without Docker, also set `DATA_DIR` (a writable folder), `OSRM_URL` (for example `http://127.0.0.1:5002`), and optionally `PORT` (8080) and `HOST` (`127.0.0.1`), then run `npm start`. `.env` is not read in that case.

## Permissions

The app uses your SwitchBot account with the same access as the official e-ink editor. It lists your Weather Stations and pages, replaces the components of the chosen page (and of the button page with the same name), and publishes that device's pages. It needs no administrator rights.

## Safety and privacy

- **The page has no password.** Anyone who can open it can change your settings and write to your display. Compose publishes it on `127.0.0.1:8095` only. Do not publish it to your network or the internet without putting your own authentication in front of it.
- **The chosen page is overwritten.** Never choose the page that holds your weather screen.
- **What is written locally,** in the data folder: `config.json` (home and work positions, schedule, device and page), `secrets.json` (SwitchBot tokens, your SwitchBot email and password if you chose to remember them, OHGO and TomTom keys) and `state.json` (last run).
- `secrets.json` is **not encrypted**. Treat the data folder like a password file and keep it out of backups you share. The API reports only whether a key is set, plus the SwitchBot account name.
- **What leaves your computer:** your SwitchBot sign-in and board contents go to SwitchBot; your OHGO key goes to OHGO; with TomTom, your route points go to TomTom; addresses you search or pick go to OpenStreetMap Nominatim. Your browser loads Leaflet from unpkg.com and map tiles from OpenStreetMap.
- Nominatim and the OpenStreetMap tile server are shared free services. The app sends one search per Enter press, at most one per second, and caches answers for 24 hours. Keep that behaviour if you change the code.

## Known limitations

- The SwitchBot API is unofficial and can stop working after an update to SwitchBot's service or firmware.
- Some text shows grey in the preview. Colour is not sent to the display, so the panel may draw it black.
- TomTom support has not been tested with a real key.
- Live traffic is Ohio only, and one OHGO region at a time.
- One start and end time for all chosen days; a window cannot cross midnight.
- The OHGO key can be replaced in the web page but not removed there; delete `ohgoApiKey` from `secrets.json`.
- If the saved Weather Station is renamed, the app uses the first one on the account until you choose again.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| OSRM shows unreachable | Check that `docker ps` lists your OSRM container and that `OSRM_URL` is right. On Linux see the note in step 1. |
| "No page chosen" | Click **Device & page**, select a page and click **Use this page**. |
| "SwitchBot is not connected yet" or "login expired" | Click **SwitchBot** and scan a new code, or sign in with email and password. |
| Email and password sign-in is refused | Check the password in the SwitchBot app. If the message mentions the client, set `SWITCHBOT_CLIENT_ID`. |
| No Weather Station listed | It must be on the same account and not shared with you. |
| Display does not change after a push | Check that the button page on the device has the same name as the page you chose. |
| No traffic colours | Check the OHGO key and `OHGO_REGION`, and the warnings under the preview. Colours appear only when your route is slow. |
| "Skipped (unchanged)" | The display is already current. **Push to display** always sends. |
| "Skipped (dry-run)" | Set `DRY_RUN=0` and run `docker compose up -d`. |
| "Host name not allowed" | Open the page as `http://localhost:8095`, or add the name to `ALLOWED_HOSTS`. |
| Settings are not saved on Linux | Run `sudo chown 1000:1000 data`. |

## Development

```
npm test                         # no network needed
node scripts/render-sample.js    # writes sample boards to out/
```

The test data is made up. `CONTRACT.md` describes the data shapes and the display's drawing rules.

## Credits

The SwitchBot sign-in and page format follow [ha-switchbot-eink](https://github.com/francecesco/ha-switchbot-eink) by Francesco Negretti (MIT).

## License

MIT, see `LICENSE`. Third-party code is listed in `THIRD-PARTY-NOTICES.md`.
