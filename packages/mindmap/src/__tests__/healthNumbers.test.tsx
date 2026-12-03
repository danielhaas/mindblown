// @vitest-environment jsdom
/**
 * Two health numbers (PM round, 03.12.2026): the header said "91% On Track",
 * the map list "86%". Both are the same metric — the map's effort-weighted
 * % done — so both say "% done" (and the list is fetched again when you go
 * back to it, App.tsx). "91% · On Track" no longer reads as "91% on track".
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { HealthChip, MapList } from '../App.js';
import type { MapSummary } from '../api.js';

afterEach(() => cleanup());

const noop = () => {};

describe('the map progress number reads the same everywhere', () => {
  it('header chip: "91% done · On Track"', () => {
    render(<HealthChip nodeCount={5} progress={91.2} effort={10} health="on_track" connected onShowHealthList={noop} />);
    const chip = screen.getByTitle(/% done/);
    expect(chip.textContent).toContain('91% done');
    expect(chip.textContent).toContain('On Track');
  });

  it('map list: "86% done"', () => {
    const map = { id: 'm1', name: 'Navy', computedProgress: 86, healthSignal: 'on_track', archivedAt: null } as unknown as MapSummary;
    render(<MapList maps={[map]} loading={false} error={null} onSelect={noop} onCreate={noop} onRetry={noop} onSettings={noop} onHelp={noop} />);
    expect(screen.getByText('86% done')).toBeTruthy();
  });
});
