<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/yard-link/README-Dark.svg">
  <img src="assets/yard-link/README-Light.svg" alt="Yard Link | Container and yard management" width="100%">
</picture>

# Yard Link

Container and yard management for drayage fleets. Drivers work their trips from an iPhone. Dispatchers run the desk from a web console. Your company hosts its own server, so your data stays with you.

| Web dispatcher console | iPhone app |
| :---: | :---: |
| ![Yard Link web console](docs/screenshots/web-console.png) | ![Yard Link iPhone app](docs/screenshots/iphone-app.png) |

## What's included

- **Trips:** pickups, drop-offs, swaps, chassis handling and change requests, all tracked on one timeline.
- **Equipment history:** every container's history is grouped by duty cycle, so a reused container number starts clean. Chassis keep their own continuous history.
- **Dispatch tasks and messages:** assign work to drivers, track steps, and keep one conversation per driver.
- **Locations and yard:** search any container or chassis, see what is on site, and keep location notes.
- **Maintenance reports:** a driver inspection (DVIR) on the phone. The driver taps parts of a 2D truck (tractor, chassis, container) and works through 148 checkpoints with nearly 800 preset defects drawn from the federal pre-trip and inspection lists, marking where each defect is (down to the tire) and how serious it is, with photos. Filing the report opens a repair ticket and tells dispatch. Dispatch marks repairs done from **Maintenance** in the web console, and the driver checks each repair or sends it back until the ticket closes. Every ticket exports as a PDF with photos, or as a text message with dates and times.
- **Time cards and documents:** driver time cards and trip documents are stored on your server.
- **Email, if you want it:** welcome and confirmation emails for new accounts, and optional copies of work assignments and messages. Each person chooses what they get.
- **Camera number reading:** the server reads container numbers from photos. No outside recognition service is used.
- **Corridor watches:** map any route and watch its live traffic on the phone, with a colored map, day and week charts, and the best hour to run it. Valhalla (included in the stack) builds truck-legal routes from your truck profile. Each corridor takes live traffic either from the included Traffic Engine (free NYC DOT speed sensors, plus 511NY incidents) or from Google Maps on a schedule set to stay inside Google's free monthly allowance.
- **The phone talks only to your server:** map tiles, address search, trip ETAs and traffic all come through your Yard Link server. The only exception is the person-run ShipCSX check, which opens ShipCSX's own site in the app.

## Deploy with Dokploy

Yard Link runs as one Docker Compose stack. You do not write a `.env` file. Setup happens in the web app, including the database and email.

**Before you start**

- A server running [Dokploy](https://dokploy.com) with Docker.
- A domain name (for example `yard.example.com`) with a DNS `A` record pointing at your Dokploy server.
- This repository connected to your Dokploy server through GitHub.
- A PostgreSQL database (version 13 or newer) for your records, and its connection string. See **Your database** below.
- Optional: SMTP settings from your email provider, if you want Yard Link to send email.

**1. Create the service**

1. In Dokploy, open or create a **Project**, then click **Create Compose Service**.
2. Under **Provider**, choose **GitHub** and select your account and the `yardlink` repository.
3. Set **Branch** to `main`.
4. Set **Compose Path** to `./web/docker-compose.yml`.
5. Save.

**2. Add your domain**

1. Open the **Domains** tab of the compose service.
2. Add your host, for example `yard.example.com`.
3. Set the **Service** to `app` and the **Port** to `3847`.
4. Turn on HTTPS and save.

**3. Deploy**

1. Click **Deploy** and wait for the build to finish. The first build takes several minutes because it installs the OCR and browser components.
2. Open `https://yard.example.com` in a browser. The setup wizard appears.
3. Follow the six steps: database, company, your account, email, phone address, finish. Email and everything after it can be changed later under **Settings**.

**Your database**

The first wizard step asks for a PostgreSQL connection string, like `postgresql://user:password@host:5432/database`. Use an empty database made for Yard Link. Yard Link checks the connection and creates its tables.

- Any PostgreSQL 13+ database the server can reach works: one you create in Dokploy, or a hosted one. If the provider requires SSL, end the string with `?sslmode=require`.
- Your records then live outside the Yard Link installation and stay when you update or redeploy. If the wizard ever appears again after a redeploy, enter the same connection string: Yard Link reconnects and sends you to sign in.
- To make the connection part of the deployment itself, set `DATABASE_URL` under the service's **Environment** tab in Dokploy instead. The wizard then skips the database step.
- You can skip the step to try Yard Link. It then uses a built-in database inside the installation, and the wizard warns that this data can be deleted when Yard Link is updated or redeployed.

**Corridor watches (optional)**

1. The compose stack includes Valhalla for truck routing. On its first start it downloads OpenStreetMap data for NY, NJ, CT and PA and builds routing tiles: allow 30–90 minutes and 6–8 GB of memory once. **Settings → System** shows when it is ready. For other states, set `VALHALLA_TILE_URLS` (space-separated Geofabrik `.osm.pbf` links) and `VALHALLA_FORCE_REBUILD=True` in Dokploy's Environment tab, redeploy, then set it back to `False`.
2. In Google Cloud, create an API key, turn on the **Routes API**, and restrict the key to it. Billing must be on, but checks stay inside the free allowance (5,000 traffic-aware requests a month) unless you choose otherwise.
3. In **Settings → Routing and traffic**, paste the key, set your truck profile, and pick checking hours. The automatic interval keeps the month free: one corridor checked around the clock is checked every 10 minutes; three corridors checked Monday–Friday 5 am–8 pm are checked every 15 minutes. You can set your own interval; the page shows the monthly request count either way.
4. Under **Settings → Tools**, turn on **Corridor watches**. It appears on the phone under Tools.
5. The stack also runs the **Traffic Engine** (`traffic-engine/`), a free source for corridors on NYC roads with NYC DOT speed sensors. When someone adds a corridor, the phone shows how much of the route the sensors cover and offers them as the traffic source. Its token is generated and shared automatically. For 511NY incident reports, get a free key from 511NY and set `YLTE_511NY_KEY` in Dokploy's Environment tab. `YLTE_SOCRATA_APP_TOKEN` (a free NYC Open Data token) is optional.

**Updating**

Push to `main`, then click **Deploy** in Dokploy again. You can also set up Dokploy's GitHub webhook for automatic deploys.

**Backups**

Back up your PostgreSQL database with your database provider, and these Docker volumes:

| Volume | Holds |
| :--- | :--- |
| `yardlink-data` | Photos, documents, and the saved database connection |
| `yardlink-secrets` | The generated session secret. Saved email passwords cannot be read without it. |
| `yardlink-db` | The built-in database. Only used if you skipped the database step. |

## Connecting phones

Settings in the web console shows a QR code with your server address and company name. There are no passwords in the code. Drivers open the Yard Link iPhone app, tap **Connect to Your Employer**, scan the code, and sign in. New drivers create an account with the join code shown beside the QR code, and a dispatcher approves them under **Drivers**.

The iPhone app reaches your server over HTTPS, which the domain above provides.

## Developing

```bash
cd web
npm install --legacy-peer-deps
```

Run a local database, then the app (from `web/`). With `DATABASE_URL` set, the wizard skips its database step:

```bash
docker compose up -d db secrets
export DATABASE_URL=postgresql://yardlink:$(docker compose exec db cat /run/yardlink/db-password)@localhost:5432/yardlink
export NUXT_SESSION_PASSWORD=$(openssl rand -hex 32)
npm run db:migrate
npm run dev
```

Checks:

```bash
npm test
npm run typecheck
npm run lint
```

The iPhone app lives in [`ios/`](ios). Open `ios/YardLink.xcodeproj` in Xcode on a Mac.

## Repository layout

| Path | Contents |
| :--- | :--- |
| [`web/`](web) | Server, web console, database migrations, Dockerfile and `docker-compose.yml` |
| [`ios/`](ios) | The native SwiftUI iPhone app. It holds no business rules and calls the server. |
| [`traffic-engine/`](traffic-engine) | Traffic Engine (Python): NYC DOT sensors and 511NY incidents for corridor watches |
| [`docs/`](docs) | Feature reference |
| [`assets/`](assets) | Logos and brand files |
