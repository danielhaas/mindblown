# Navy: a guided introduction

*Draft for a new teammate or product manager. Written from the code on `main` (app version 0.1.6), December 2026.*

## 1. What Navy is

Navy is the team app for a dragon boat club: a long canoe with ten pairs of paddlers, a drummer at the front and a steerer at the back. It replaces the mix of TeamSnap, a WhatsApp group and the treasurer's spreadsheet that a season used to run on. Paddlers use it to say whether they're coming, see their seat in the boat, look back at past sessions and pay their dues. Coaches use it to plan sessions, build balanced lineups, take attendance and see the team's form. Team managers use it for money, checklists and invitations, on the website or in the phone app, in five languages.

**Example.** The boat is a fixed shape in the code: 20 paddler seats named `p-1-L` … `p-10-R`, plus `drummer`, `steerer` and up to six subs (`sub-1` … `sub-6`). Every lineup screen, the PDF and the AI connector use these same seat names.

Where this lives: `packages/shared/src/lineups.ts`, `packages/db/src/schema/` (one file per area); docs: `README.md`, `docs/feature-tour/README.md` → "Why Navy".

## 2. A season in the app

A season is a calendar year. People come in three ways. Coaches invite by email or a join link. New people scan a recruit QR code on a poster. Members are also brought over from TeamSnap, which still runs next to Navy during testing. A recruit's sign-up is only a *join request*; a coach or admin approves it. Before a paddler can say "yes" to a session, they sign the season waiver and health form (the team decides whether that applies to all events, races only, or none).

From there the year is a calendar of practices, dryland sessions, socials and races. Every 15 minutes a timer on the server sends what's due by itself: RSVP reminders, dues reminders, the waiver nudge, challenge results, weather warnings to coaches, and the TeamSnap sync.

**Example.** A test pins down how long a recruit link works: made on 1 March 2026 it stops on 1 January 2027, but made on 19 November 2026 it runs until 1 January 2028, so a poster for next season's try-outs keeps working. The recruit sign-up form needs only a name and "can you swim?".

Where this lives: `apps/web/src/lib/recruits.ts`, `invites.ts`, `waiver.ts`, `apps/web/src/app/api/cron/reminders/route.ts`, `apps/web/src/lib/teamsnap/sync.ts`; test `apps/web/src/__tests__/recruits.test.ts`; docs: feature tour → "Team roster and invitations", "Season waiver and health form".

## 3. The coach's side

A coach (or manager, or admin) opens Home and gets a "Needs you" card listing seated paddlers who dropped out, receipts to check and sessions with unanswered invitations. The Coach page shows the next session's lineup, attendance heatmap and reports (PDF/CSV). For each session the coach can build a lineup, write a practice plan from a drill library, take attendance and keep staff notes only coaches see. Changes to a published lineup go into a draft, so paddlers see one clean update when the coach publishes.

**Example.** "Auto-fill" seats the paddlers who said yes. Tests show the rules: paddlers who only paddle left or right stay on their side; a half-full boat of 10 sits in rows 3–7 with no gaps; with three pairs, the heaviest pair sits together in the middle rows (4–6); with 12 paddlers for 10 seats, the two lowest-rated go to the subs bench, best first.

Where this lives: `packages/shared/src/lineups.ts` (`autofillLineup`), `apps/web/src/lib/needs-you.ts`, `lineup-drafts.ts`, `apps/web/src/app/(app)/events/[id]/lineup/`, `apps/mobile/app/coach/`; tests `lineup-autofill.test.ts`, `needs-you.test.ts`; docs: feature tour → "Coaching".

## 4. The paddler's side

A paddler's Home shows the next session with a Yes / Maybe / No button, the sessions still waiting for an answer (with "Yes to all"), their seat once the lineup is published, the race countdown, their 30-day score and open dues. After a session they find it under Past sessions: whether they were marked present, and a button to upload their watch file (.FIT or .GPX from Garmin, Strava, Coros, Polar), which Navy turns into distance, heart rate, stroke rate and a route map. They can also log body-composition (InBody) scans, see fitness-test results, pay dues by FPS or bank transfer and upload the receipt for the treasurer to confirm. Navy takes no card payments.

**Example.** Answering is one API call, `POST /api/events/{id}/rsvp` with `{status, note}` (e.g. a note "leaving early"). Behind it, `answerRsvp` applies the rules: the waiver comes first; answers close at the cutoff, but a "no" is still accepted as a late cancel (which can carry a fine); and the coaches are told about dropouts and new yeses.

Where this lives: `apps/web/src/lib/rsvp-answer.ts`, `home-page.ts`, `past-sessions.ts`, `activity-import.ts`, `inbody-reader.ts`, `dues-data.ts`, `apps/mobile/app/(tabs)/`; tests `late-cancel.test.ts`, `rsvp-deadline.test.ts`; docs: feature tour → "Your week", "Training", "Money".

## 5. How it is built

One Next.js application (`apps/web`) is both the website and the API. The Android/iPhone app (`apps/mobile`, Expo/React Native) calls the same API. Both log in through the team's own Keycloak server. Data is in PostgreSQL; photos, files and videos sit on the server's disk. Several teams share one installation, each with its own data, roles (paddler, coach, manager, admin, supporter, guest, recruit) and modules switched on or off. Coaches can also connect an AI assistant over MCP; it calls the API with the coach's own rights, and its lineup changes land in a draft.

```mermaid
flowchart LR
  phone["Phone app<br/>(apps/mobile)"]
  browser["Website in the browser"]
  assistant["Coach's AI assistant<br/>(MCP client)"]
  caddy["Caddy ingress<br/>navy.njoerd.com"]
  web["Navy web + API<br/>(apps/web, Next.js)"]
  timer["Timer every 15 min<br/>(navy-reminders)"]
  db[("PostgreSQL<br/>(packages/db)")]
  disk[("Uploads on disk")]
  keycloak["Keycloak login"]
  expo["Expo push service"]
  webpush["Browser push services"]
  smtp["SMTP mail"]
  claude["Claude vision<br/>(InBody photo reader)"]
  weather["Open-Meteo + HK Observatory"]
  teamsnap["TeamSnap API"]

  phone --> caddy
  browser --> caddy
  assistant -->|/mcp| caddy
  caddy --> web
  timer -->|/api/cron/reminders| web
  phone -. sign in .-> keycloak
  browser -. sign in .-> keycloak
  web --> keycloak
  web --> db
  web --> disk
  web --> expo
  web --> webpush
  web --> smtp
  web --> claude
  web --> weather
  web --> teamsnap
```

**Example.** A push goes into an outbox table first and is then sent in batches of up to 100 to Expo's service (`https://exp.host/--/api/v2/push/send`), or by Web Push to browsers. Failed sends are retried by the 15-minute timer, so a restart loses nothing.

Where this lives: `apps/web` (pages in `src/app/(app)`, API in `src/app/api`, `src/app/mcp`), `apps/mobile`, `packages/db`, `packages/shared`; `apps/web/src/lib/push-core.ts`, `push-outbox.ts`, `email.ts`, `inbody-reader.ts`, `weather.ts`, `teamsnap/`, `mcp.ts`, `keycloak-admin.ts`; `deploy/` (`navy-web.service`, `navy-reminders.timer`, `ingress.caddy`); docs: `deploy/README.md`, `docs/multi-team-isolation.md`.

## 6. How we work on it and where it stands

The code is one pnpm/Turborepo repository. Every change goes through CI: typecheck, lint, a migration check, unit tests with coverage (web and mobile), integration tests against a real Postgres, a full build, and two scripted checks on a running server, one for roles and one for keeping teams apart. `deploy/ship.sh` deploys only a commit whose CI passed. It builds a new release next to the live one, migrates the database, switches over and switches back by itself if the health check fails. The server is a small container on the team's own Proxmox host, with nightly backups.

Where it stands (version 0.1.6):
- **Live** at navy.njoerd.com, used by one team, with TeamSnap still synced alongside.
- **Android:** a test APK download plus scripts for Google Play; **iPhone:** a TestFlight script. Neither is in a public store.
- **Email notifications** are built but off by default (`NAVY_EMAIL_NOTIFICATIONS=off`; `allowlist` for testing).
- **InBody photo reading** works only when an Anthropic API key is set; otherwise the form is filled by hand.

**Example.** `deploy/rollback.sh -l` lists the last three releases with the live one starred; `rollback.sh` alone goes back one, code only, because migrations are written to work with the previous release.

Where this lives: `.github/workflows/ci.yml`, `deploy/ship.sh`, `redeploy.sh`, `rollback.sh`, `publish-dev-apk.sh`, `publish-testflight.sh`, `publish-play.sh`, `apps/web/src/lib/email.ts`; docs: `deploy/README.md`, feature tour → "Under the hood".

## Open questions

1. **Score formula.** `packages/shared/src/scoring.ts` defines a score that is 50% attendance and 50% logged training, but nothing outside its tests uses it. The real 30-day score (`apps/web/src/lib/scores.ts`) counts attendance only. Is the training half dropped or still planned?
2. **Outdated docs on sign-in and payments.** `README.md` says self-registration is off and coaches create accounts in Keycloak. `NEXT_STEPS.md` describes Clerk and Stripe. The code uses join links, recruit QR codes and a Keycloak admin client that creates accounts, and it has no card payments. Should those two files be rewritten or retired?
3. **Two TeamSnap syncs.** Teams can switch on a sync in their settings, run by the 15-minute timer (`teamsnap/connection.ts`), and there is also a separate script with its own two-hourly timer for one fixed team (`deploy/teamsnap-sync.sh`, `teamsnap-sync.timer`). Which one is meant to stay, and when does the "testing phase" sync end?
4. **Version numbers.** The app shows 0.1.6 (`shared/src/version.ts`, kept in step with `apps/mobile/app.json` by hand), while every `package.json` says 0.0.0. Which one is the release version?
5. **Supporter and guest roles.** Both exist in the roles list, but no doc says what a supporter may see or do compared with a paddler.
