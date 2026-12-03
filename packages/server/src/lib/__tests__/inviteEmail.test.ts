/**
 * Onboarding 1/6: the invite mail says who invited them, to what, as
 * what, carries the inviter's own line, and has ONE button — "Start the
 * tour" — into the map's wiki with its tour open (or the wiki home when
 * the map has no published tour).
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../../db/connection.js', () => ({ db: {} }));

import { buildMapInvitationEmail, invitationUrl } from '../email.js';

const BASE = 'https://mb.example';
const MAP = '11111111-2222-3333-4444-555555555555';

describe('invitationUrl', () => {
  it('a map with a published tour: the wiki with the tour open', () => {
    expect(invitationUrl(BASE, { mapId: MAP, hasTour: true, isNewUser: false, recipientEmail: 'a@x.io' })).toBe(
      `${BASE}/?map=${MAP}&view=wiki&tour=showcase`,
    );
  });

  it('no published tour: the wiki home', () => {
    expect(invitationUrl(BASE, { mapId: MAP, hasTour: false, isNewUser: false, recipientEmail: 'a@x.io' })).toBe(
      `${BASE}/?map=${MAP}&view=wiki`,
    );
  });

  it('a new user signs up first, then lands on the same place', () => {
    const url = new URL(invitationUrl(BASE, { mapId: MAP, hasTour: true, isNewUser: true, recipientEmail: 'neo+1@x.io' }));
    expect(Object.fromEntries(url.searchParams)).toEqual({ map: MAP, view: 'wiki', tour: 'showcase', email: 'neo+1@x.io', mode: 'register' });
  });
});

describe('buildMapInvitationEmail', () => {
  const url = `${BASE}/?map=${MAP}&view=wiki&tour=showcase`;
  const mail = buildMapInvitationEmail({ inviterName: 'Dan', mapName: 'Navy', roleLabel: 'Contributor', note: 'Glad you are in — start with the API chapter.', url, isNewUser: false });

  it('says who, to what, as what', () => {
    expect(mail.subject).toBe('Dan invited you to "Navy" as Contributor');
    expect(mail.html).toContain('Dan invited you to <strong>Navy</strong> as <strong>Contributor</strong>');
    expect(mail.text).toContain('Dan invited you to "Navy" as Contributor');
  });

  it('carries the personal line', () => {
    expect(mail.html).toContain('Glad you are in — start with the API chapter.');
    expect(mail.text).toContain('"Glad you are in — start with the API chapter." — Dan');
  });

  it('has exactly one button, "Start the tour", to the tour', () => {
    expect(mail.html.match(/<a /g)).toHaveLength(1);
    expect(mail.html).toContain(`href="${url.replace(/&/g, '&amp;')}"`);
    expect(mail.html).toContain('>Start the tour</a>');
    expect(mail.text).toContain(`Start the tour: ${url}`);
  });

  it('without a role or note: no "as", no quote block', () => {
    const plain = buildMapInvitationEmail({ inviterName: 'Dan', mapName: 'Navy', roleLabel: '  ', note: null, url, isNewUser: true });
    expect(plain.subject).toBe('Dan invited you to "Navy"');
    expect(plain.html).not.toContain(' as <strong>');
    expect(plain.html).not.toContain('border-left');
    expect(plain.text).toContain('Create your MindBlown account');
  });

  it('escapes what people typed', () => {
    const evil = buildMapInvitationEmail({ inviterName: 'Dan', mapName: 'Navy', roleLabel: '<b>Boss</b>', note: '<script>x</script>', url, isNewUser: false });
    expect(evil.html).not.toContain('<script>');
    expect(evil.html).toContain('&lt;b&gt;Boss&lt;/b&gt;');
  });
});
