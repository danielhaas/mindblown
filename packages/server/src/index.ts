import { db } from './db/connection.js';
import { maps } from './db/schema.js';
import { isNull } from 'drizzle-orm';
import { aiHealth, onEmbeddingsRecovered, startAiHealthProbe, type BackendHealth } from './ai/health.js';
import { backfillMapEmbeddings } from './ai/embeddings.js';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { runMigrations } from './db/migrate.js';
import { backfillApprovals } from './services/approvalBackfill.js';
import { seedIfEmpty } from './db/seed.js';
import { snapshotAllMaps } from './lib/releaseSnapshots.js';
import { runAllCatchups, getLastHealthyTickAt } from './sync/githubCatchup.js';
import { runDriftAudit } from './sync/driftAudit.js';
import { resolveDriftAuditIntervalMs } from './sync/driftAuditInterval.js';
import { parsePositiveIntMs } from './sync/parseInterval.js';
import { runCanary } from './sync/canary.js';
import { runWebhookAuthCheck } from './sync/webhookAuthCheck.js';
import { runTrashGc } from './sync/trashGc.js';
import { runSprintAutomation } from './sync/sprintAutomation.js';
import { runBriefDrafts } from './services/briefDrafts.js';
import { runScopeDrafts } from './services/scopeDrafts.js';
import { runReviewDrafts } from './services/reviewDrafts.js';
import { runStepDrafts } from './services/stepDrafts.js';
import { runDocDriftSweep } from './services/docDrift.js';
import { retryDocChangeMerges } from './services/askDocs.js';
import { settleLandedEdits } from './services/docPrInbox.js';
import { advanceOverlaps } from './services/wikiOverlaps.js';
import { runWikiTopicSort } from './services/wikiTopicSort.js';
import { runWikiQuestions } from './services/wikiQuestions.js';
import { runProposalShipping } from './services/proposalLoop.js';
import { askDocsRoutes } from './routes/askDocs.js';
import { myPageRoutes } from './routes/myPage.js';
import { myIdeasRoutes } from './routes/myIdeas.js';
import { ideaOutcomeRoutes } from './routes/ideaOutcome.js';
import { docPrRoutes } from './routes/docPrs.js';
import { docsFillRoutes } from './routes/docsFill.js';
import { wikiSetupRoutes } from './routes/wikiSetup.js';
import { wikiQuestionRoutes } from './routes/wikiQuestions.js';
import { docDriftRoutes } from './routes/docDrift.js';
import { priorArtRoutes } from './routes/priorArt.js';
import { runEstimateDrafts } from './sync/estimateDrafts.js';
import { runTriageLifecycle } from './sync/triageLifecycle.js';
import { sdNotifyReady, sdNotifyWatchdog } from './sync/sdNotify.js';
import { authRoutes } from './auth.js';
import { systemRoutes } from './routes/system.js';
import { registerAuthMiddleware } from './middleware/auth.js';
import { registerArchiveGuard } from './middleware/archiveGuard.js';
import { registerInvalidInputErrorHandler, registerUuidParamGuard } from './middleware/uuidParams.js';
import { mapRoutes } from './routes/maps.js';
import { lintRoutes } from './routes/lint.js';
import { boardRoutes } from './routes/board.js';
import { nodeRoutes } from './routes/nodes.js';
import { cycleRoutes } from './routes/cycles.js';
import { versionRoutes } from './routes/versions.js';
import { commentRoutes } from './routes/comments.js';
import { acceptanceRoutes } from './routes/acceptances.js';
import { permissionRoutes } from './routes/permissions.js';
import { integrationRoutes } from './routes/integrations.js';
import { triageRoutes } from './routes/triage.js';
import { githubAuthRoutes } from './routes/auth-github.js';
import { giteaAuthRoutes } from './routes/auth-gitea.js';
import { forgeWebhookRoutes } from './routes/forgeWebhook.js';
import { aiRoutes } from './routes/ai.js';
import { feedbackRoutes } from './routes/feedback.js';
import { apiKeyRoutes } from './routes/api-keys.js';
import { mcpRoutes } from './routes/mcp.js';
import { mediaRoutes } from './routes/media.js';
import { orchestrationRoutes } from './routes/orchestration.js';
import { fleetRoutes, fleetTelemetryRoutes } from './routes/fleet.js';
import { fleetWorkerReleaseRoutes } from './routes/fleetWorkerRelease.js';
import { fleetEntityRoutes } from './routes/fleets.js';
import { productRoutes } from './routes/products.js';
import { productWikiRoutes } from './routes/productWiki.js';
import { fleetPairingRoutes } from './routes/fleetPairings.js';
import { asksRoutes } from './routes/asks.js';
import { approvalsRoutes } from './routes/approvals.js';
import { proposalRoutes } from './routes/proposals.js';
import { decisionRoutes } from './routes/decisions.js';
import { peopleRoutes } from './routes/people.js';
import { reporterChecksRoutes } from './routes/reporterChecks.js';
import { prMergeRoutes } from './routes/prMerge.js';
import { digestMailRoutes } from './routes/digestMail.js';
import { weeklyDigestRoutes } from './routes/weeklyDigest.js';
import { leaveRoutes } from './routes/leave.js';
import { answererRoutes } from './routes/answerer.js';
import { setupCatalogueRoutes } from './routes/setupCatalogue.js';
import { setupSuggestionRoutes } from './routes/setupSuggestions.js';
import { sweepSuggestions } from './services/setupSuggestions.js';
import { slackRoutes } from './routes/slack.js';
import { slackInteractionRoutes } from './routes/slackInteractions.js';
import { slackEventRoutes } from './routes/slackEvents.js';
import { runSlackRound } from './services/slack.js';
import { sweepChannelPosts } from './services/slackChannel.js';
import { pruneThreads as pruneSlackThreads } from './db/slack.js';
import { slackConfigured, slackInteractive } from './lib/slack.js';
import { fleetJournalRoutes, fleetJournalByFleetRoutes } from './routes/fleetJournal.js';
import { repoDocsRoutes } from './routes/repoDocs.js';
import { prRoutes } from './routes/prs.js';
import { runStaleClaimSweep } from './sync/staleClaimSweeper.js';
import { runBlockerTriage } from './services/flagBlocker.js';
import { runAutoCheck } from './services/asksInbox.js';
import { runApprovalNotifications } from './services/approvalNotifications.js';
import { MERGE_APPROVAL_SWEEP_MS, runMergeApprovals } from './services/prMergeApprovals.js';
import { STUCK_NOTE_SWEEP_MS, runStuckNoteChecks } from './services/stuckNotes.js';
import { runApprovalReviews } from './services/approvalReview.js';
import { clearStaleObsoleteBadges, runAskObsoleteChecks } from './services/askObsoleteCheck.js';
import { runReporterChecks } from './services/reporterCheck.js';
import { pinnedGit, setRunningGit, signalSelfDeploy } from './services/selfDeploy.js';
import { digestConfig, runDigestMails } from './services/digestMail.js';
import { runWeeklyDigests } from './services/weeklyDigest.js';
import { runIdeaGiverMails } from './services/ideaGiverMail.js';
import { dailyLintConfig, runDailyLint } from './lint/daily.js';
import { localDay, localHour } from './lib/localDay.js';
import { pushoverConfigured } from './lib/pushover.js';
import { onBroadcast, registerWebSocket } from './ws.js';
import { webhookRoutes } from './routes/webhooks.js';
import { wikiRoutes } from './routes/wiki.js';
import { wikiBookmarkRoutes } from './routes/wikiBookmarks.js';
import { wikiTopicRoutes } from './routes/wikiTopics.js';
import { showcaseRoutes } from './routes/showcase.js';
import { deployDriftRoutes } from './routes/deployDrift.js';
import { buildInfoRoutes } from './routes/buildInfo.js';
import { buildInfo } from './services/buildInfo.js';
import { driftGit, runDeployDriftCheck, markDeployDriftFailed } from './services/deployDrift.js';
import { runProbeChecks } from './services/deployProbe.js';
import { handleBroadcast, startWebhooks } from './services/webhooks.js';
import { handleBroadcastForOutcomes } from './services/ideaOutcome.js';

const PORT = parseInt(process.env.PORT ?? '3001', 10);

async function main(): Promise<void> {
  const app = Fastify({
    logger: {
      level: 'info',
    },
  });

  // ── Plugins ────────────────────────────────────────────────────
  // CORS is locked down to the frontends that talk to this API. The MCP
  // HTTP endpoint at /mcp is exempt from credential-CORS — MCP clients
  // (Claude Code, etc.) talk to it from non-browser contexts that don't
  // honour CORS — and authenticated callers provide a Bearer header
  // rather than a cookie.
  const allowedOrigins = [
    'http://localhost:5180', // Vite dev server
    'http://localhost:3000', // Production frontend (legacy)
    'https://mind.project.li',
  ];
  if (process.env.EXTRA_CORS_ORIGINS) {
    for (const origin of process.env.EXTRA_CORS_ORIGINS.split(',')) {
      const trimmed = origin.trim();
      if (trimmed) allowedOrigins.push(trimmed);
    }
  }
  await app.register(cors, {
    origin: allowedOrigins,
    credentials: true,
  });

  await app.register(websocket);

  // ── Health check (before auth middleware) ───────────────────────
  app.get('/api/health', async () => {
    return { status: 'ok', timestamp: new Date().toISOString() };
  });

  // ── The running commit, for deploy probes (before auth) ────────
  // Read now, so builtAt is when this process started on the commit.
  void buildInfo();
  await app.register(buildInfoRoutes);

  // ── AI backend health (#429) — for the monitor, before auth ────
  // 503 once a configured local backend has been unreachable for 2 min.
  // Booleans and times only: the error texts name internal hosts.
  app.get('/api/health/ai', async (_req, reply) => {
    const h = aiHealth();
    const brief = (b: BackendHealth) => ({ configured: b.configured, reachable: b.reachable, checkedAt: b.checkedAt, downSince: b.downSince });
    const downTooLong = [h.chat, h.embeddings].some(
      (b) => b.configured && b.reachable === false && b.downSince != null && Date.now() - Date.parse(b.downSince) > 120_000,
    );
    return reply.status(downTooLong ? 503 : 200).send({ status: downTooLong ? 'down' : 'ok', chat: brief(h.chat), embeddings: brief(h.embeddings) });
  });

  // ── Ids in the URL are UUIDs: a name there is a 404, not a 500 ──
  registerInvalidInputErrorHandler(app);
  await registerUuidParamGuard(app);

  // ── Auth routes (register/login are public) ────────────────────
  await app.register(authRoutes);

  // ── Auth middleware (protects all subsequent /api/ routes) ──────
  await registerAuthMiddleware(app);
  // Archived maps are frozen: every mutating request on one is refused.
  await registerArchiveGuard(app);

  // ── Protected Routes ───────────────────────────────────────────
  await app.register(mapRoutes);
  await app.register(lintRoutes);
  await app.register(docDriftRoutes);
  await app.register(priorArtRoutes);
  await app.register(boardRoutes);
  await app.register(nodeRoutes);
  await app.register(cycleRoutes);
  await app.register(versionRoutes);
  await app.register(commentRoutes);
  await app.register(acceptanceRoutes);
  await app.register(permissionRoutes);
  await app.register(integrationRoutes);
  await app.register(triageRoutes);
  await app.register(githubAuthRoutes);
  await app.register(giteaAuthRoutes);
  await app.register(forgeWebhookRoutes);
  await app.register(aiRoutes);
  await app.register(feedbackRoutes);
  await app.register(apiKeyRoutes);
  await app.register(mcpRoutes);
  await app.register(mediaRoutes);
  await app.register(orchestrationRoutes);
  await app.register(fleetRoutes);
  await app.register(fleetTelemetryRoutes);
  await app.register(fleetWorkerReleaseRoutes);
  await app.register(fleetEntityRoutes);
  await app.register(productRoutes);
  await app.register(fleetPairingRoutes);
  await app.register(asksRoutes);
  await app.register(approvalsRoutes);
  await app.register(proposalRoutes);
  await app.register(decisionRoutes);
  await app.register(peopleRoutes);
  await app.register(reporterChecksRoutes);
  await app.register(prMergeRoutes);
  await app.register(digestMailRoutes);
  await app.register(weeklyDigestRoutes);
  await app.register(leaveRoutes);
  await app.register(answererRoutes);
  await app.register(setupCatalogueRoutes);
  await app.register(setupSuggestionRoutes);
  await app.register(slackRoutes);
  await app.register(slackInteractionRoutes);
  await app.register(slackEventRoutes);
  await app.register(fleetJournalRoutes);
  await app.register(fleetJournalByFleetRoutes);
  await app.register(repoDocsRoutes);
  await app.register(prRoutes);
  await app.register(webhookRoutes);
  await app.register(wikiRoutes);
  await app.register(wikiBookmarkRoutes);
  await app.register(wikiTopicRoutes);
  await app.register(productWikiRoutes);
  await app.register(showcaseRoutes);
  await app.register(askDocsRoutes);
  await app.register(myPageRoutes);
  await app.register(myIdeasRoutes);
  await app.register(ideaOutcomeRoutes);
  await app.register(docPrRoutes);
  await app.register(docsFillRoutes);
  await app.register(wikiSetupRoutes);
  await app.register(wikiQuestionRoutes);
  await app.register(deployDriftRoutes);
  await app.register(systemRoutes);
  await registerWebSocket(app);

  // ── Database setup ─────────────────────────────────────────────
  try {
    await runMigrations();
    // Seed first: the seed inserts raw rows, and the one-shot backfill must stamp them.
    await seedIfEmpty();
    await backfillApprovals();
  } catch (err) {
    console.error('[db] Failed to initialize database:', err);
    process.exit(1);
  }

  // ── Start ──────────────────────────────────────────────────────
  try {
    await app.listen({ port: PORT, host: '0.0.0.0' });
    console.log(`[server] MindBlown API listening on http://localhost:${PORT}`);
    console.log(`[server] WebSocket available at ws://localhost:${PORT}/ws/maps/:id`);
    // Outgoing webhooks: every broadcast is a possible event; delivery on from here.
    onBroadcast((mapId, message) => void handleBroadcast(mapId, message));
    // My page 4/7: a credited idea that just turned done gets an outcome draft.
    onBroadcast(handleBroadcastForOutcomes);
    startWebhooks();
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }

  // ── Tell systemd we're up (Type=notify) ────────────────────────
  // The mindblown-api.service unit uses `Type=notify` so dependent
  // services (Caddy reload, etc.) only fire once we've actually bound
  // a port. Without this `READY=1` ping, systemd waits forever in
  // "starting up" mode → unit appears stuck and `systemctl start`
  // never returns. Silent no-op when run outside systemd (no
  // $NOTIFY_SOCKET).
  try {
    await sdNotifyReady();
  } catch (err) {
    console.warn(
      '[sd-notify] READY ping unexpectedly threw:',
      err instanceof Error ? err.message : err,
    );
  }

  // ── Release snapshot cron (daily trend history) ──────────────
  // Catch-up on startup (cheap, idempotent), then re-snapshot every
  // hour. Each hourly call upserts today's row per (map, version),
  // so the latest numbers always reflect current state while the
  // calendar-day UNIQUE key keeps history bounded to one row/day.
  // Runs in-process — matches the single-instance deployment shape;
  // no systemd timer needed.
  const SNAPSHOT_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
  const runSnapshot = async () => {
    try {
      const { maps, rows } = await snapshotAllMaps();
      if (maps > 0) {
        console.log(`[release-snapshot] wrote ${rows} rows across ${maps} map(s)`);
      }
    } catch (err) {
      console.error('[release-snapshot] job failed:', err);
    }
  };
  // Startup run is fire-and-forget so a slow DB doesn't delay the listen.
  runSnapshot();
  setInterval(runSnapshot, SNAPSHOT_INTERVAL_MS);

  // ── GitHub catch-up reconcile (webhook backstop) ─────────────
  // Webhooks are realtime but best-effort — server downtime or signature
  // mismatches drop events. This periodic sweep asks GitHub "what's
  // changed since last sync?" and applies any drift to linked nodes,
  // so missed webhooks self-heal within one cycle. Startup pass heals
  // whatever the most recent reboot/migration dropped.
  const CATCHUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
  const runCatchup = async () => {
    try {
      const results = await runAllCatchups();
      const touched = results.reduce((n, r) => n + r.applied, 0);
      const fetched = results.reduce((n, r) => n + r.fetched, 0);
      const failed = results.filter((r) => r.error);
      // Log every tick so the cadence is visible — even quiet ticks
      // (fetched=0) confirm the schedule is alive and the since=
      // filter is doing its job.
      console.log(
        `[github-catchup] repos=${results.length} fetched=${fetched} applied=${touched} failed=${failed.length}`,
      );
      for (const r of failed) {
        console.warn(`[github-catchup] ${r.repo}: ${r.error}`);
      }
    } catch (err) {
      console.error('[github-catchup] sweep failed:', err);
    }
  };
  runCatchup();
  setInterval(runCatchup, CATCHUP_INTERVAL_MS);

  // Probe the local AI backends every minute (#429). When the embedder
  // comes back after an outage, re-embed what changed meanwhile — the
  // backfill only touches nodes whose text differs from what was embedded.
  onEmbeddingsRecovered(() => {
    void (async () => {
      const active = await db.select({ id: maps.id }).from(maps).where(isNull(maps.archivedAt));
      let embedded = 0;
      for (const m of active) embedded += (await backfillMapEmbeddings(m.id)).embedded;
      console.log(`[ai-health] embeddings back — re-embedded ${embedded} node(s) changed during the outage`);
    })().catch((err) => console.warn('[ai-health] post-outage re-embed failed:', err instanceof Error ? err.message : err));
  });
  startAiHealthProbe();

  // ── Systemd watchdog heartbeat (decoupled from catchup tick) ───
  //
  // Before this, sd_notify WATCHDOG=1 was pinged only at the END of
  // each successful catchup tick (~every 5 min). With
  // `WatchdogSec=300` in the unit file, even a 1-second scheduler
  // drift past the 5-min mark triggered SIGABRT — and that drift
  // happened often (any long LLM call from triage on a webhook event
  // could block the event loop and slip the next tick).
  //
  // The dedicated 60s heartbeat below pings WATCHDOG=1 as long as
  // `lastHealthyTickAt` is within `2 × CATCHUP_INTERVAL_MS`
  // (= 10 min). So scheduler drift up to ~10 min is tolerated; a
  // truly dead catchup loop (no healthy tick in >10 min) stops
  // pinging and systemd kills within `WatchdogSec` after that
  // (= ~15 min total deadline). The previous per-tick ping inside
  // `githubCatchup.ts` is kept as belt-and-suspenders — pinging more
  // often than WatchdogSec is harmless.
  const HEARTBEAT_INTERVAL_MS = 60_000;
  const HEARTBEAT_STALE_THRESHOLD_MS = 2 * CATCHUP_INTERVAL_MS;
  setInterval(() => {
    const stale = Date.now() - getLastHealthyTickAt();
    if (stale > HEARTBEAT_STALE_THRESHOLD_MS) {
      // Don't ping — let systemd notice. Logged at warn so the
      // failure mode is visible in journalctl before SIGABRT lands.
      console.warn(
        `[sd-notify] heartbeat NOT pinged: last healthy catchup ${Math.round(stale / 1000)}s ago > ${HEARTBEAT_STALE_THRESHOLD_MS / 1000}s threshold`,
      );
      return;
    }
    sdNotifyWatchdog().catch((err) => {
      console.warn(
        '[sd-notify] heartbeat ping unexpectedly threw:',
        err instanceof Error ? err.message : err,
      );
    });
  }, HEARTBEAT_INTERVAL_MS);

  // ── Drift audit (GitHub→MindBlown reconciliation gate) ──────────
  // The webhook + catchup pair is good at "an event happened, did we
  // apply it?", but neither alarms when the event NEVER reached us —
  // bad webhook URL on the GH side, expired install token during the
  // catchup window, an ingest exception that dropped an issue. This
  // sweep diffs open GitHub issues against linked nodes every 6 hours
  // (configurable via DRIFT_AUDIT_INTERVAL_MS), tries to auto-backfill
  // any drift under the per-day cap, and pushes the result to a Kuma
  // monitor. Drift left after auto-backfill → Kuma alarms via its
  // normal channels (Pushover, etc.).
  //
  // Cadence is 6h (down from a previous 24h hardcode, closes #72) so
  // alarm-to-detect latency shrinks from a 24h max to a 6h max. Tighter
  // intervals (sub-1h) are rejected: at 100+ opted-in maps the GitHub
  // API rate-limit pressure starts to matter, and the floor protects
  // against an env-var typo like `DRIFT_AUDIT_INTERVAL_MS=0` turning
  // setInterval into a DDoS amplifier.
  const DRIFT_AUDIT_INTERVAL_MS = resolveDriftAuditIntervalMs(
    process.env.DRIFT_AUDIT_INTERVAL_MS,
  );
  const driftAuditTick = async (): Promise<void> => {
    try {
      await runDriftAudit();
    } catch (err) {
      // runDriftAudit handles its own error paths + Kuma push; this
      // catch is defence-in-depth for an unexpected synchronous throw.
      console.error('[drift-audit] scheduler caught unexpected error:', err);
    }
  };
  // Deliberately no startup invocation. Drift audit fans out one
  // `importGitHubIssues` call per opted-in map across the entire
  // deployment, so a crashloop or rolling restart would hammer GitHub
  // on every boot. The catchup loop (above) is fine to run on startup
  // because it uses a `since=` cursor, but drift audit fetches every
  // open issue unconditionally. Wait for the first interval tick;
  // operators can hit POST /api/maps/sync/audit-drift to force a run
  // post-deploy.
  setInterval(driftAuditTick, DRIFT_AUDIT_INTERVAL_MS);

  // ── Weekly Pushover canary (alarm-chain liveness probe) ──────
  // Fires a `status=down` then `status=up` to a dedicated Kuma push
  // monitor once a week. Confirms the catchup-heartbeat → Kuma →
  // Pushover chain is alive without waiting for a real outage to
  // exercise it. No-op when `KUMA_ALARM_CANARY_PUSH_URL` is unset.
  // Allow `CANARY_INTERVAL_MS` env-var override so operators can dial
  // the cadence down for a one-off post-deploy smoke test, then put
  // it back to weekly afterwards. Deliberately no startup invocation
  // — we don't want a Pushover on every restart/upgrade.
  //
  // Parsed via `parsePositiveIntMs` so a typo like `CANARY_INTERVAL_MS=1d`
  // (which `parseInt` would NaN-coerce, turning `setInterval(NaN)` into
  // event-loop-rate firing) falls back to the weekly default instead of
  // DDOS-ing Kuma + Pushover.
  const CANARY_INTERVAL_MS = parsePositiveIntMs(
    process.env.CANARY_INTERVAL_MS,
    7 * 24 * 60 * 60 * 1000,
  );
  const canaryTick = async (): Promise<void> => {
    try {
      await runCanary();
    } catch (err) {
      // runCanary handles its own per-push error paths; this is
      // defence-in-depth for an unexpected synchronous throw.
      console.error('[canary] scheduler caught unexpected error:', err);
    }
  };
  setInterval(canaryTick, CANARY_INTERVAL_MS);

  // ── Daily webhook auth-check (silent realtime-failure probe) ─
  // The webhook handler keeps a 24h rolling counter of
  // (received, authenticated). Once a day we read the counter and push
  // to a dedicated Kuma monitor:
  //   - received >= MIN && authenticated == 0 → status=down (the
  //     bad-secret case — webhook is being hit, all pushes fail
  //     signature check, but the catchup loop is silently papering
  //     over the gap)
  //   - received >= MIN && authenticated >= 1 → status=up
  //   - received < MIN → no push (too few samples to draw a
  //     conclusion; deliberately also covers "GH webhook never
  //     configured at all", which is a distinct failure mode)
  // No-op when KUMA_WEBHOOK_AUTH_FAILURE_PUSH_URL is unset, same shape
  // as the other Kuma probes above. Allow WEBHOOK_AUTH_CHECK_INTERVAL_MS
  // env-var override so operators can dial the cadence down for a
  // one-off post-deploy smoke test, same convention the canary uses.
  // Same NaN-guard rationale as `CANARY_INTERVAL_MS` — a typo'd value
  // here would otherwise put `setInterval` into event-loop-rate firing.
  const WEBHOOK_AUTH_CHECK_INTERVAL_MS = parsePositiveIntMs(
    process.env.WEBHOOK_AUTH_CHECK_INTERVAL_MS,
    24 * 60 * 60 * 1000,
  );
  const webhookAuthCheckTick = async (): Promise<void> => {
    try {
      await runWebhookAuthCheck();
    } catch (err) {
      // runWebhookAuthCheck delegates to pushKumaHeartbeat, which
      // swallows its own fetch errors. This catch is defence-in-depth
      // for an unexpected synchronous throw.
      console.error('[webhook-auth-check] scheduler caught unexpected error:', err);
    }
  };
  // Deliberately no startup invocation — the counter is empty at
  // boot, so the first tick would always be a `received==0` no-op.
  setInterval(webhookAuthCheckTick, WEBHOOK_AUTH_CHECK_INTERVAL_MS);

  // ── Stale-claim sweeper (#111) ─────────────────────────────────
  // Clears claims on nodes where the session has gone silent (no progress
  // update since claimedAt > stale_claim_hours). Runs every 15 minutes;
  // the per-map threshold is typically 4h so sub-threshold checks are cheap
  // (zero writes) and the 15-minute cadence caps worst-case delay at 15 min
  // past the stale threshold. Configurable via STALE_CLAIM_SWEEP_MS env var.
  const STALE_CLAIM_SWEEP_MS =
    parseInt(process.env.STALE_CLAIM_SWEEP_MS ?? '0', 10) > 0
      ? parseInt(process.env.STALE_CLAIM_SWEEP_MS!, 10)
      : 15 * 60 * 1000; // 15 minutes

  const staleClaimTick = async (): Promise<void> => {
    try {
      const result = await runStaleClaimSweep();
      if (result.cleared > 0) {
        console.log(
          `[stale-claim] inspected=${result.inspected} cleared=${result.cleared} errors=${result.errors.length}`,
        );
      }
      for (const err of result.errors.slice(0, 5)) {
        console.warn(`[stale-claim] ${err}`);
      }
    } catch (err) {
      console.error('[stale-claim] sweep tick caught unexpected error:', err);
    }
  };
  // Startup run: clear any stale claims from before the last restart.
  staleClaimTick();
  setInterval(staleClaimTick, STALE_CLAIM_SWEEP_MS);

  // ── Auto-check blockers ───────────────────────────────────────
  // Fleets with autoCheckBlockers on: a blocker that has sat 30 min goes
  // to the fleet once, as if its owner pressed "Fleet can fix it"
  // (services/derivedAsks autoCheckBlockers), and orphaned in-progress
  // work goes back to todo (requeueOrphans). Ten minutes is fine-grained
  // enough against a 30-minute grace.
  const AUTO_CHECK_INTERVAL_MS = 10 * 60 * 1000;
  const autoCheckTick = async (): Promise<void> => {
    try {
      const result = await runAutoCheck();
      if (result.sent > 0 || result.requeued > 0) console.log(`[auto-check] fleets=${result.fleets} sent=${result.sent} requeued=${result.requeued} errors=${result.errors.length}`);
      for (const err of result.errors.slice(0, 5)) console.warn(`[auto-check] ${err}`);
    } catch (err) {
      console.error('[auto-check] tick caught unexpected error:', err);
    }
  };
  setInterval(autoCheckTick, AUTO_CHECK_INTERVAL_MS);

  // ── Unkinded blockers ─────────────────────────────────────────
  // Every 10 min: a blocker set without a kind (update_node blockedReason,
  // old clients) that has sat an hour becomes a dependency when it names an
  // open ticket of its map, a question to the map owner on the Questions
  // card when it reads as one, else a person-step on Your steps
  // (services/flagBlocker). Fleet workers' notes are left alone.
  const BLOCKER_TRIAGE_INTERVAL_MS = 10 * 60 * 1000;
  const blockerTriageTick = async (): Promise<void> => {
    try {
      const r = await runBlockerTriage();
      if (r.classified > 0 || r.errors.length > 0) console.log(`[blocker-triage] maps=${r.maps} classified=${r.classified} errors=${r.errors.length}`);
      for (const err of r.errors.slice(0, 5)) console.warn(`[blocker-triage] ${err}`);
    } catch (err) {
      console.error('[blocker-triage] tick caught unexpected error:', err);
    }
  };
  setInterval(blockerTriageTick, BLOCKER_TRIAGE_INTERVAL_MS);

  // ── Approval pushes (#493) ───────────────────────────────────
  // Every 5 min: a map whose proposed tickets wait gets one batched
  // Pushover push (at most hourly), plus one reminder per ticket after
  // 24 h. No-op without PUSHOVER_APP_TOKEN / PUSHOVER_USER_KEY.
  if (pushoverConfigured()) console.log('[approval-push] Pushover configured');
  const APPROVAL_PUSH_INTERVAL_MS = 5 * 60 * 1000;
  const approvalPushTick = async (): Promise<void> => {
    try {
      const r = await runApprovalNotifications();
      if (r.pushed > 0) console.log(`[approval-push] pushed=${r.pushed}`);
      for (const err of r.errors.slice(0, 5)) console.warn(`[approval-push] ${err}`);
    } catch (err) {
      console.error('[approval-push] tick caught unexpected error:', err);
    }
  };
  setInterval(approvalPushTick, APPROVAL_PUSH_INTERVAL_MS);

  // ── "Merge when CI passes" ───────────────────────────────────
  // Every 2 min: standing approvals whose CI went green merge as their
  // approver; a moved head, red CI, a conflict or 24 h drop them. The
  // check_suite webhook does the same at once — this is the fallback for a
  // missed webhook and for Gitea maps.
  const mergeApprovalTick = async (): Promise<void> => {
    try {
      const r = await runMergeApprovals();
      const done = r.filter((x) => x.outcome === 'merged' || x.outcome === 'lapsed');
      if (done.length > 0) console.log(`[merge-when-ci] merged=${done.filter((x) => x.outcome === 'merged').length} lapsed=${done.filter((x) => x.outcome === 'lapsed').length}`);
    } catch (err) {
      console.error('[merge-when-ci] tick caught unexpected error:', err);
    }
  };
  setInterval(mergeApprovalTick, MERGE_APPROVAL_SWEEP_MS);

  // A note to the agent the fleet took but answered without a push holds its
  // PR for good: after 6 h its author is asked to withdraw it or send another.
  const stuckNoteTick = async (): Promise<void> => {
    try {
      const r = await runStuckNoteChecks();
      if (r.stuck > 0) console.log(`[note-hold] stuck notes: ${r.stuck} newly asked about (${r.checked} checked)`);
    } catch (err) {
      console.error('[note-hold] stuck check caught unexpected error:', err);
    }
  };
  setInterval(stuckNoteTick, STUCK_NOTE_SWEEP_MS);

  // ── Slack DMs (#690) ─────────────────────────────────────────
  // Every minute: each person with a verified Slack link gets a DM per
  // new item waiting on them; DMs of items that stopped waiting are
  // edited. No-op without SLACK_BOT_TOKEN. Not reentrant: a slow round
  // (rate-limit pauses) skips the next tick instead of overlapping it.
  if (slackConfigured()) {
    console.log(`[slack] bot token configured — DM sweep on, buttons ${slackInteractive() ? 'on' : 'off (no SLACK_SIGNING_SECRET)'}`);
    const SLACK_ROUND_INTERVAL_MS = 60 * 1000;
    let slackBusy = false;
    const slackTick = async (): Promise<void> => {
      if (slackBusy) return;
      slackBusy = true;
      try {
        const r = await runSlackRound();
        const closed = await sweepChannelPosts();
        if (closed > 0) console.log(`[slack] closed ${closed} channel question(s) that no longer wait`);
        // A "Probably obsolete" badge whose ticket or question changed comes off the DMs and channel posts.
        const unbadged = await clearStaleObsoleteBadges().catch((e) => {
          console.warn(`[slack] stale obsolete badges: ${e instanceof Error ? e.message : e}`);
          return 0;
        });
        if (unbadged > 0) console.log(`[slack] took ${unbadged} stale "probably obsolete" badge(s) off`);
        // Conversations with the bot (#707) nobody followed up for a week.
        await pruneSlackThreads(new Date(Date.now() - 7 * 86_400_000)).catch(() => 0);
        if (r.posted > 0 || r.resolved > 0) console.log(`[slack] posted=${r.posted} resolved=${r.resolved} deferred=${r.deferred}`);
        for (const e of r.errors.slice(0, 5)) console.warn(`[slack] ${e}`);
      } catch (e) {
        console.error('[slack] tick caught unexpected error:', e);
      } finally {
        slackBusy = false;
      }
    };
    setInterval(slackTick, SLACK_ROUND_INTERVAL_MS);
  }

  // ── AI read of proposed tickets ──────────────────────────────
  // Every 2 min: up to 3 proposed tickets without a current verdict get
  // one (ready / needs-info / doubtful + questions for the reporter), shown
  // on the approval card. Advice only. No-op without an LLM; a slow model
  // never runs two ticks at once.
  const APPROVAL_REVIEW_INTERVAL_MS = 2 * 60 * 1000;
  let approvalReviewRunning = false;
  const approvalReviewTick = async (): Promise<void> => {
    if (approvalReviewRunning) return;
    approvalReviewRunning = true;
    try {
      const r = await runApprovalReviews();
      if (r.reviewed > 0) console.log(`[approval-review] reviewed=${r.reviewed}`);
      for (const err of r.errors.slice(0, 5)) console.warn(`[approval-review] ${err}`);
    } catch (err) {
      console.error('[approval-review] tick caught unexpected error:', err);
    } finally {
      approvalReviewRunning = false;
    }
  };
  setInterval(approvalReviewTick, APPROVAL_REVIEW_INTERVAL_MS);

  // ── AI brief drafts ──────────────────────────────────────────
  // Every 5 min: ready tickets the pull refuses for want of a brief get one
  // drafted by the map's AI (services/briefDrafts), or the AI's question on
  // the Questions card when it cannot write one. Per-map switch
  // aiBriefDrafts; aiPolicy none = never. A slow model never stacks runs.
  const BRIEF_DRAFTS_INTERVAL_MS = 5 * 60 * 1000;
  let briefDraftsRunning = false;
  const briefDraftsTick = async (): Promise<void> => {
    if (briefDraftsRunning) return;
    briefDraftsRunning = true;
    try {
      const r = await runBriefDrafts();
      if (r.drafted > 0 || r.asked > 0 || r.errors.length > 0) console.log(`[brief-drafts] drafted=${r.drafted} asked=${r.asked} errors=${r.errors.length}`);
      for (const err of r.errors.slice(0, 5)) console.warn(`[brief-drafts] ${err}`);
      // The same job drafts scopes for the same-files hold (services/scopeDrafts).
      const sc = await runScopeDrafts();
      if (sc.scoped > 0 || sc.errors.length > 0) console.log(`[brief-drafts] scoped=${sc.scoped} errors=${sc.errors.length}`);
      for (const err of sc.errors.slice(0, 5)) console.warn(`[brief-drafts] ${err}`);
      // And the three sections of a review step that has none (services/reviewDrafts).
      const rv = await runReviewDrafts();
      if (rv.drafted > 0 || rv.errors.length > 0) console.log(`[brief-drafts] reviews=${rv.drafted} errors=${rv.errors.length}`);
      for (const err of rv.errors.slice(0, 5)) console.warn(`[brief-drafts] ${err}`);
      // And the "Your step" / "Done means" lines a person's to-do misses (services/stepDrafts).
      const st = await runStepDrafts();
      if (st.drafted > 0 || st.unclear > 0 || st.errors.length > 0) console.log(`[brief-drafts] steps=${st.drafted} unclear=${st.unclear} errors=${st.errors.length}`);
      for (const err of st.errors.slice(0, 5)) console.warn(`[brief-drafts] ${err}`);
    } catch (err) {
      console.error('[brief-drafts] tick caught unexpected error:', err);
    } finally {
      briefDraftsRunning = false;
    }
  };
  setTimeout(briefDraftsTick, 90_000); // after the AI health probe has answered once
  setInterval(briefDraftsTick, BRIEF_DRAFTS_INTERVAL_MS);

  // ── Doc-drift sweep (services/docDrift.ts) ───────────────────
  // Hourly: one map that opted in (docDriftSweep) and was last swept a week
  // ago (or never) gets its repo docs checked against the code; a stale doc
  // becomes a "Docs: …" ticket. DOC_DRIFT_SWEEP=off switches the schedule
  // off (manual runs still work). One map per tick: the model is shared.
  if ((process.env.DOC_DRIFT_SWEEP ?? '').trim().toLowerCase() !== 'off') {
    const DOC_DRIFT_INTERVAL_MS = 60 * 60 * 1000;
    let docDriftRunning = false;
    const docDriftTick = async (): Promise<void> => {
      if (docDriftRunning) return;
      docDriftRunning = true;
      try {
        const r = await runDocDriftSweep();
        for (const run of r.runs) {
          const stale = run.docs.filter((d) => d.outcome === 'stale').length;
          const clean = run.docs.filter((d) => d.outcome === 'clean').length;
          console.log(`[doc-drift] ${run.mapName ?? run.mapId}: clean=${clean} stale=${stale} tokens≈${run.tokensUsed}${run.error ? ` error=${run.error}` : ''}`);
        }
      } catch (err) {
        console.error('[doc-drift] tick caught unexpected error:', err);
      } finally {
        docDriftRunning = false;
      }
    };
    setTimeout(docDriftTick, 5 * 60_000);
    setInterval(docDriftTick, DOC_DRIFT_INTERVAL_MS);
  }

  // ── New wiki pages sort themselves (services/wikiTopicSort.ts) ──
  // Once a day, and a few minutes after a start: the backstop for repos
  // that send no webhook. A map without new pages costs no AI call. Then
  // the open questions on the pages of the maps that ask them
  // (services/wikiQuestions.ts).
  const WIKI_SORT_INTERVAL_MS = 24 * 60 * 60 * 1000;
  let wikiSortRunning = false;
  const wikiSortTick = async (): Promise<void> => {
    if (wikiSortRunning) return;
    wikiSortRunning = true;
    try {
      const r = await runWikiTopicSort();
      if (r.sorted > 0 || r.errors.length > 0) console.log(`[wiki-sort] sorted=${r.sorted} errors=${r.errors.length}`);
      for (const err of r.errors.slice(0, 5)) console.warn(`[wiki-sort] ${err}`);
    } catch (err) {
      console.error('[wiki-sort] tick caught unexpected error:', err);
    }
    try {
      const { errors } = await runWikiQuestions();
      for (const err of errors.slice(0, 5)) console.warn(`[wiki-questions] ${err}`);
    } catch (err) {
      console.error('[wiki-questions] tick caught unexpected error:', err);
    } finally {
      wikiSortRunning = false;
    }
  };
  setTimeout(wikiSortTick, 4 * 60_000);
  setInterval(wikiSortTick, WIKI_SORT_INTERVAL_MS);

  // ── Docs written from questions (services/askDocs.ts) ────────
  // Every 2 min: a doc change every guard cleared, whose merge the forge
  // refused only because required checks were still running, is tried
  // again; after an hour it waits for a person. Then the wiki edits whose
  // PR landed in the meantime stop waiting, and pages that wait for their
  // main page are shortened once it is live (services/wikiOverlaps.ts).
  const DOC_CHANGE_MERGE_INTERVAL_MS = 2 * 60 * 1000;
  let docChangeMergeRunning = false;
  setInterval(async () => {
    if (docChangeMergeRunning) return;
    docChangeMergeRunning = true;
    try {
      const r = await retryDocChangeMerges();
      if (r.merged || r.waiting) console.log(`[ask-docs] retried merges: merged=${r.merged} waiting=${r.waiting}`);
      const settled = await settleLandedEdits();
      if (settled) console.log(`[wiki] edits settled on the forge already: ${settled}`);
      await advanceOverlaps();
    } catch (err) {
      console.error('[ask-docs] merge retry caught unexpected error:', err);
    } finally {
      docChangeMergeRunning = false;
    }
  }, DOC_CHANGE_MERGE_INTERVAL_MS);

  // ── Proposals shipped (Contributions 5/5, services/proposalLoop.ts) ──
  // Every 5 min: a decided proposal whose node (or merge target) is done
  // gets its wiki update with the credit line, and its proposer and
  // supporters one message each — claimed once, so never twice.
  const PROPOSAL_SHIP_INTERVAL_MS = 5 * 60 * 1000;
  let proposalShipRunning = false;
  setInterval(async () => {
    if (proposalShipRunning) return;
    proposalShipRunning = true;
    try {
      const r = await runProposalShipping();
      if (r.shipped) console.log(`[proposals] shipped=${r.shipped} messages=${r.messages} docChanges=${r.docChanges}`);
    } catch (err) {
      console.error('[proposals] ship sweep caught unexpected error:', err);
    } finally {
      proposalShipRunning = false;
    }
  }, PROPOSAL_SHIP_INTERVAL_MS);

  // ── The reporter's check ─────────────────────────────────────
  // Every 10 min: start checks for finished outside tickets, and read the
  // asked issues — closed by the reporter, a reply, a reminder due, the
  // timeout. Asking itself waits for a deploy signal (POST /deployed).
  const REPORTER_CHECK_INTERVAL_MS = 10 * 60 * 1000;

  // Our own deploy is a deploy signal: a start on a new commit asks the
  // reporters on the maps bound to this checkout's own repo. HEAD is read
  // now, so a later git pull isn't taken for the code that runs. The first
  // try is a minute in (forge contexts warm); one with a failed ask is
  // retried every tick, at most 6 times (~1 h). Prod only: a dev server in a worktree must never
  // ask real reporters.
  const selfGit = process.env.NODE_ENV === 'production' ? pinnedGit() : null;
  // Every Mark deployed on this repo's maps asks only about merges inside the running commit (#731).
  setRunningGit(selfGit);
  let selfDeploySettled = selfGit === null;
  let selfDeployTries = 0;
  const selfDeployTick = async (): Promise<void> => {
    if (selfDeploySettled || !selfGit) return;
    if (++selfDeployTries >= 6) selfDeploySettled = true; // the last try
    try {
      const r = await signalSelfDeploy(selfGit);
      if (!r) {
        selfDeploySettled = true;
        return;
      }
      const asked = r.maps.reduce((n, m) => n + m.result.asked.length, 0);
      const notLanded = r.maps.reduce((n, m) => n + m.result.notLanded.length, 0);
      console.log(`[self-deploy] ${r.repo} @ ${r.sha.slice(0, 8)}: maps=${r.maps.length} asked=${asked} notLanded=${notLanded}`);
      const failed = r.maps.flatMap((m) => m.result.failed);
      for (const f of failed.slice(0, 5)) console.warn(`[self-deploy] ${f.issue}: ${f.error}`);
      if (failed.length === 0) selfDeploySettled = true;
    } catch (err) {
      console.error('[self-deploy] signal failed:', err);
    }
  };

  let reporterCheckRunning = false;
  const reporterCheckTick = async (): Promise<void> => {
    if (reporterCheckRunning) return;
    reporterCheckRunning = true;
    try {
      await selfDeployTick();
      const r = await runReporterChecks();
      const moved = r.started + r.confirmed + r.closed + r.replied + r.reminded + r.timedOut + r.expired;
      if (moved > 0) {
        console.log(`[reporter-check] started=${r.started} confirmed=${r.confirmed} closed=${r.closed} replied=${r.replied} reminded=${r.reminded} timedOut=${r.timedOut} expired=${r.expired}`);
      }
      for (const err of r.errors.slice(0, 5)) console.warn(`[reporter-check] ${err}`);
    } catch (err) {
      console.error('[reporter-check] tick caught unexpected error:', err);
    } finally {
      reporterCheckRunning = false;
    }
  };
  setTimeout(reporterCheckTick, 60 * 1000);
  setInterval(reporterCheckTick, REPORTER_CHECK_INTERVAL_MS);

  // ── Merged, not deployed ──────────────────────────────────────
  // Every 15 min (prod only — selfGit is null elsewhere): fetch the
  // checkout's upstream, count the commits the running process doesn't
  // have, and push once the oldest has waited DEPLOY_DRIFT_ALERT_HOURS
  // (default 2), again daily while it still waits. Feeds /api/health and
  // the Fleet tab of the maps bound to this repo (signed in, view access —
  // not /api/health: the repo is public, and an unauthenticated "prod is N
  // merges behind since X" says whether a published fix is live yet).
  const DEPLOY_DRIFT_INTERVAL_MS = 15 * 60 * 1000;
  const selfDriftGit = selfGit ? driftGit(selfGit) : null;
  let deployDriftRunning = false;
  const deployDriftTick = async (): Promise<void> => {
    if (!selfDriftGit || deployDriftRunning) return;
    deployDriftRunning = true;
    try {
      const { drift, pushed } = await runDeployDriftCheck(selfDriftGit);
      if (drift.undeployed.length > 0) {
        console.log(`[deploy-drift] ${drift.undeployed.length} undeployed since ${drift.undeployed[0].at}${pushed ? ' (pushed)' : ''}`);
      }
    } catch (err) {
      // No stale numbers on the Fleet tab: a failed check shows nothing (and counts as unknown).
      markDeployDriftFailed();
      console.warn('[deploy-drift] check failed:', err instanceof Error ? err.message : err);
    } finally {
      deployDriftRunning = false;
    }
  };
  setTimeout(deployDriftTick, 2 * 60 * 1000);
  setInterval(deployDriftTick, DEPLOY_DRIFT_INTERVAL_MS);

  // Every other project: each map's deploy probe (services/deployProbe.ts)
  // against its repo's default branch, same interval, threshold and push.
  // Prod only, like the own-checkout check: a dev server would push too.
  let probeRunning = false;
  const probeTick = async (): Promise<void> => {
    if (process.env.NODE_ENV !== 'production' || probeRunning) return;
    probeRunning = true;
    try {
      const r = await runProbeChecks();
      if (r.failed.length > 0 || r.pushed > 0) console.log(`[deploy-probe] ${r.checked} checked, ${r.pushed} pushed${r.failed.length ? `; failed: ${r.failed.join('; ')}` : ''}`);
    } catch (err) {
      console.warn('[deploy-probe] tick failed:', err instanceof Error ? err.message : err);
    } finally {
      probeRunning = false;
    }
  };
  setTimeout(probeTick, 3 * 60 * 1000);
  setInterval(probeTick, DEPLOY_DRIFT_INTERVAL_MS);

  // ── Daily mail with open questions (#597) ─────────────────────
  // Every 10 min: from DIGEST_MAIL_HOUR (default 08:00 in DIGEST_MAIL_TZ,
  // default Europe/Zurich) each person gets the day's mail once
  // (digest_mails), and — opted in — as one Slack DM (#712, slack_links).
  // No-op without SMTP_HOST and SLACK_BOT_TOKEN.
  const DIGEST_MAIL_INTERVAL_MS = 10 * 60 * 1000;
  const digestCfg = digestConfig();
  // Setup suggestions (#723) ride the same tick, at most every half hour and
  // before the digest, so the mail lists what holds now.
  const SUGGESTION_SWEEP_EVERY_MS = 30 * 60 * 1000;
  let suggestionsSweptAt = 0;
  const digestMailTick = async (): Promise<void> => {
    if (Date.now() - suggestionsSweptAt >= SUGGESTION_SWEEP_EVERY_MS) {
      suggestionsSweptAt = Date.now();
      try {
        const r = await sweepSuggestions();
        if (r.found > 0 || r.gone > 0 || r.errors.length > 0) console.log(`[suggestions] found=${r.found} gone=${r.gone} errors=${r.errors.length}`);
        for (const err of r.errors.slice(0, 5)) console.warn(`[suggestions] ${err}`);
      } catch (err) {
        console.error('[suggestions] sweep caught unexpected error:', err);
      }
    }
    try {
      const r = await runDigestMails(new Date(), digestCfg);
      if (r.checked > 0) console.log(`[digest-mail] checked=${r.checked} sent=${r.sent} slack=${r.slackSent} errors=${r.errors.length}`);
      for (const err of r.errors.slice(0, 5)) console.warn(`[digest-mail] ${err}`);
    } catch (err) {
      console.error('[digest-mail] tick caught unexpected error:', err);
    }
    // The weekly "what changed" message (Onboarding 5/6): same hour, on each map's weekday.
    try {
      const r = await runWeeklyDigests(new Date(), digestCfg);
      if (r.checked > 0) console.log(`[weekly-digest] checked=${r.checked} sent=${r.sent} slack=${r.slackSent} empty=${r.empty} errors=${r.errors.length}`);
      for (const err of r.errors.slice(0, 5)) console.warn(`[weekly-digest] ${err}`);
    } catch (err) {
      console.error('[weekly-digest] tick caught unexpected error:', err);
    }
    // The idea-giver's short mail (My page 7/7): same hour, at most once a day per map, only with news.
    try {
      const r = await runIdeaGiverMails(new Date(), digestCfg);
      if (r.checked > 0) console.log(`[idea-giver-mail] checked=${r.checked} sent=${r.sent} empty=${r.empty} errors=${r.errors.length}`);
      for (const err of r.errors.slice(0, 5)) console.warn(`[idea-giver-mail] ${err}`);
    } catch (err) {
      console.error('[idea-giver-mail] tick caught unexpected error:', err);
    }
  };
  setInterval(digestMailTick, DIGEST_MAIL_INTERVAL_MS);

  // ── Daily self-check (lint/daily.ts) ──────────────────────────
  // Every 10 min: from LINT_DAILY_HOUR (default 06:00 in DIGEST_MAIL_TZ; "off" = never)
  // plan_lint runs once a day on every active map that opted in (lintAutoFix) not yet checked that day
  // — safe fixes applied, person-needed findings onto the Questions card,
  // hygiene counts for the 08:00 mail. On demand: POST /api/maps/:id/lint/runs.
  const lintCfg = dailyLintConfig();
  let dailyLintRunning = false;
  const dailyLintTick = async (): Promise<void> => {
    const now = new Date();
    if (lintCfg.hour === null || dailyLintRunning || localHour(now, lintCfg.timeZone) < lintCfg.hour) return;
    dailyLintRunning = true;
    try {
      const r = await runDailyLint({ now, day: localDay(now, lintCfg.timeZone) });
      for (const run of r.runs) {
        const fixed = run.fixed.filter((f) => f.ok).length;
        console.log(`[daily-lint] ${run.mapName ?? run.mapId}: fixed=${fixed} asked=${run.asked.length} digest=${Object.values(run.digest).reduce((a, b) => a + (b ?? 0), 0)}${run.error ? ` error=${run.error}` : ''}`);
      }
    } catch (err) {
      console.error('[daily-lint] tick caught unexpected error:', err);
    } finally {
      dailyLintRunning = false;
    }
  };
  setInterval(dailyLintTick, DIGEST_MAIL_INTERVAL_MS);

  // ── Obsolete questions: the AI check (services/askObsoleteCheck.ts) ──
  // Once a day from 07:00 (DIGEST_MAIL_TZ), after the self-check: asks open
  // over a day whose ticket changed since their last check go to the map's
  // model, at most OBSOLETE_CHECKS_PER_RUN, oldest first. A
  // "probably obsolete" verdict is a badge only — it never closes an ask.
  // No-op without an LLM. A restart may run it again that day; the cache
  // keeps it from asking about an unchanged ticket twice.
  const OBSOLETE_CHECK_HOUR = 7;
  let obsoleteCheckDay: string | null = null;
  let obsoleteCheckRunning = false;
  const obsoleteCheckTick = async (): Promise<void> => {
    const now = new Date();
    const day = localDay(now, lintCfg.timeZone);
    if (obsoleteCheckRunning || obsoleteCheckDay === day || localHour(now, lintCfg.timeZone) < OBSOLETE_CHECK_HOUR) return;
    obsoleteCheckRunning = true;
    try {
      const r = await runAskObsoleteChecks(now);
      obsoleteCheckDay = day;
      if (r.asked > 0 || r.errors.length > 0) console.log(`[ask-obsolete] asked=${r.asked} flagged=${r.flagged} cached=${r.cached} backedOff=${r.backedOff} errors=${r.errors.length}`);
      for (const err of r.errors.slice(0, 5)) console.warn(`[ask-obsolete] ${err}`);
    } catch (err) {
      console.error('[ask-obsolete] tick caught unexpected error:', err);
    } finally {
      obsoleteCheckRunning = false;
    }
  };
  setInterval(obsoleteCheckTick, DIGEST_MAIL_INTERVAL_MS);

  // ── Trash garbage collection (#107) ────────────────────────────
  // Soft-deleted nodes get hard-deleted after the retention window. Also
  // closes their linked GitHub issues as not_planned (the closure was
  // deferred from the soft-delete code path so undo is side-effect-free).
  // Once a day is plenty: the retention window is measured in days, so
  // sub-daily ticks just spread work without changing the visible result.
  const TRASH_RETENTION_DAYS = Number(process.env.TRASH_RETENTION_DAYS ?? 30);
  const TRASH_GC_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24h
  const trashGcTick = async (): Promise<void> => {
    try {
      const result = await runTrashGc(TRASH_RETENTION_DAYS);
      if (result.inspected > 0) {
        console.log(
          `[trash-gc] inspected=${result.inspected} hardDeleted=${result.hardDeleted} ghClosed=${result.githubClosed} ghHeld=${result.githubHeld} ghSkipped=${result.githubSkipped} ghFailed=${result.githubFailed}`,
        );
      }
      for (const err of result.errors.slice(0, 5)) {
        console.warn(`[trash-gc] ${err}`);
      }
    } catch (err) {
      console.error('[trash-gc] tick caught unexpected error:', err);
    }
  };
  trashGcTick();
  setInterval(trashGcTick, TRASH_GC_INTERVAL_MS);

  // ── Sprint automation (#154, #192) ───────────────────────────────
  // Hourly: sprints whose window opened become active, ended sprints are
  // completed with their unfinished items rolled into the next one. Hourly
  // so a sprint starts within the hour of its start day (UTC).
  const SPRINT_AUTOMATION_INTERVAL_MS = 60 * 60 * 1000;
  const sprintAutomationTick = async (): Promise<void> => {
    try {
      const r = await runSprintAutomation();
      if (r.activated.length + r.completed.length > 0 || r.errors.length > 0) {
        console.log(`[sprint-automation] activated=${r.activated.length} completed=${r.completed.length} rolledOver=${r.rolledOver}`);
      }
      if (r.stranded.length > 0) console.warn(`[sprint-automation] ${r.stranded.length} completed sprint(s) kept unfinished items — no later sprint in the version: ${r.stranded.join(', ')}`);
      for (const err of r.errors.slice(0, 5)) console.warn(`[sprint-automation] ${err}`);
    } catch (err) {
      console.error('[sprint-automation] tick caught unexpected error:', err);
    }
  };
  sprintAutomationTick();
  setInterval(sprintAutomationTick, SPRINT_AUTOMATION_INTERVAL_MS);

  // ── AI estimate drafts (#318) ────────────────────────────────────
  // Every 10 min: committed leaves without an estimate get a draft from the
  // local model (never Claude), a few per map per run. Skipped silently
  // while no local model answers.
  const ESTIMATE_DRAFTS_INTERVAL_MS = 10 * 60 * 1000;
  let estimateDraftsRunning = false;
  const estimateDraftsTick = async (): Promise<void> => {
    if (estimateDraftsRunning) return; // a slow model must not stack runs
    estimateDraftsRunning = true;
    try {
      const r = await runEstimateDrafts();
      if (r.drafted > 0 || r.errors.length > 0) {
        console.log(`[estimate-drafts] drafted=${r.drafted} maps=${r.maps} errors=${r.errors.length}`);
      }
      for (const err of r.errors.slice(0, 5)) console.warn(`[estimate-drafts] ${err}`);
    } catch (err) {
      console.error('[estimate-drafts] tick caught unexpected error:', err);
    } finally {
      estimateDraftsRunning = false;
    }
  };
  setTimeout(estimateDraftsTick, 60_000); // after the AI health probe has answered once
  setInterval(estimateDraftsTick, ESTIMATE_DRAFTS_INTERVAL_MS);

  // ── Triage decision lifecycle (#313) ─────────────────────────────
  // Daily, like the trash GC: rows that need no human decision (foreign
  // repo, settled skips, uncertain on closed issues) are confirmed so the
  // review queue holds only real questions. Archived maps are skipped.
  const triageLifecycleTick = async (): Promise<void> => {
    try {
      const r = await runTriageLifecycle();
      if (r.foreign + r.skipsSettled + r.uncertainClosed + r.placedSettled > 0) {
        console.log(`[triage-lifecycle] confirmed foreign=${r.foreign} skipsSettled=${r.skipsSettled} uncertainClosed=${r.uncertainClosed} placedSettled=${r.placedSettled}`);
      }
    } catch (err) {
      console.error('[triage-lifecycle] tick caught unexpected error:', err);
    }
  };
  triageLifecycleTick();
  setInterval(triageLifecycleTick, TRASH_GC_INTERVAL_MS);
}

main();
