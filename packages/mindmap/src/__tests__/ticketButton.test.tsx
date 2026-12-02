// @vitest-environment jsdom
/**
 * The floating "Report an issue" bubble sits bottom right — in a tour (the
 * showcase, open in the Wiki) that is where the Ask panel's input row and
 * "Ask" button are, so the bubble is not rendered there.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { TicketButton } from '../TicketButton.js';

afterEach(cleanup);

describe('TicketButton', () => {
  it('renders the floating bubble on the other views', () => {
    render(<TicketButton view="mindmap" />);
    expect(screen.getByRole('button', { name: 'Report an issue' })).toBeTruthy();
  });

  it('renders the bubble when no view is given (map list)', () => {
    render(<TicketButton />);
    expect(screen.getByRole('button', { name: 'Report an issue' })).toBeTruthy();
  });

  it('renders on the Wiki when no tour is open', () => {
    render(<TicketButton view="wiki" />);
    expect(screen.getByRole('button', { name: 'Report an issue' })).toBeTruthy();
  });

  it('is not rendered while a tour is open, where it would cover the Ask button', () => {
    const { container } = render(<TicketButton view="tour" />);
    expect(screen.queryByRole('button', { name: 'Report an issue' })).toBeNull();
    expect(container.innerHTML).toBe('');
  });
});
