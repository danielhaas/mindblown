/**
 * slack_dm — the caller's Slack DMs (#690): a DM per question filed under
 * their answerer name and per ticket they may approve, on every map they
 * can view; edited once it no longer waits. Linking proves the Slack
 * account is theirs with a code DM'd to it.
 */
import { z } from 'zod';
import type { SlackSettings } from '@mindblown/core';
import { defineTool } from '../spec.js';

export function renderSlackSettings(s: SlackSettings): string {
  if (!s.configured && !s.link) return 'Slack is not set up on this MindBlown server (no bot token), so there are no Slack DMs.';
  if (!s.link) return 'Not linked to Slack. Call slack_dm with your Slack member ID (Slack: your profile → ⋮ → Copy member ID) to get a link code.';
  if (!s.link.verifiedAt) {
    return `Link to Slack member ${s.link.slackUserId} is pending: Slack sent that account a six-digit code. Call slack_dm with \`code\` to finish.`;
  }
  const muted = s.link.mutedMapIds.length;
  return (
    `Linked to Slack member ${s.link.slackUserId}. Questions filed under your answerer name and tickets you may approve arrive as DMs` +
    (muted > 0 ? `; ${muted} muted ${muted === 1 ? 'map' : 'maps'}: ${s.link.mutedMapIds.join(', ')}.` : ', on every map you can view.') +
    (s.link.digest
      ? ' Daily digest in Slack: on (the daily mail’s content as one DM each morning).'
      : ' Daily digest in Slack: off (`digest: true` turns it on).')
  );
}

export const slackDmTool = defineTool({
  name: 'slack_dm',
  description:
    'Your Slack DMs from MindBlown: one DM per question waiting on you (filed under your answerer name) and per ticket you may approve, on every map you can view; the DM is edited once it no longer waits. Runs alongside Pushover and the daily mail. Pass at most one action: none = show the state; `slackUserId` = link that Slack account (Slack DMs it a six-digit code); `code` = finish the link; `mute` / `unmute` = a map id whose items are (not) DMd; `digest: true|false` = also get the daily digest (the daily mail’s content: open questions, approvals, stale PRs, merged-not-live, plan hygiene) as one DM each morning, independent of the mail; `unlink: true` = stop.',
  schema: {
    slackUserId: z.string().regex(/^[UW][A-Z0-9]{6,20}$/).optional().describe('Your Slack member ID, e.g. U012AB3CD (Slack: profile → ⋮ → Copy member ID)'),
    code: z.string().regex(/^\d{6}$/).optional().describe('The six-digit code Slack sent you'),
    mute: z.string().uuid().optional().describe('Map id to stop DMs for'),
    unmute: z.string().uuid().optional().describe('Map id to DM again'),
    digest: z.boolean().optional().describe('true = also get the daily digest as one Slack DM each morning; false = stop it (the daily mail is a separate setting)'),
    unlink: z.boolean().optional().describe('true = remove the Slack link'),
  },
  handler: async (backend, { slackUserId, code, mute, unmute, digest, unlink }) => {
    const actions = [slackUserId, code, mute, unmute, digest, unlink || undefined].filter((a) => a !== undefined);
    if (actions.length > 1) return 'Pass one action at a time (slackUserId, code, mute, unmute, digest or unlink).';
    if (slackUserId) return `Code sent. ${renderSlackSettings(await backend.startSlackLink(slackUserId))}`;
    if (code) return `Linked. ${renderSlackSettings(await backend.verifySlackLink(code))}`;
    if (unlink) return `Unlinked. ${renderSlackSettings(await backend.unlinkSlack())}`;
    if (digest !== undefined) return `Saved. ${renderSlackSettings(await backend.setSlackDigest(digest))}`;
    if (mute || unmute) {
      const current = (await backend.getSlackSettings()).link;
      if (!current) return renderSlackSettings({ configured: true, link: null });
      const ids = mute ? [...new Set([...current.mutedMapIds, mute])] : current.mutedMapIds.filter((m) => m !== unmute);
      return `Saved. ${renderSlackSettings(await backend.setSlackMuted(ids))}`;
    }
    return renderSlackSettings(await backend.getSlackSettings());
  },
});

export const slackTools = [slackDmTool];
