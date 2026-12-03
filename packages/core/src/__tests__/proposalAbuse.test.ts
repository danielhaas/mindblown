import { describe, it, expect } from 'vitest';
import {
  isJunkRequest,
  isProposer,
  nearIdenticalTitles,
  proposalRateRefusal,
  proposalTakesComments,
  proposalTakesSupport,
  validateDecideBatchInput,
  validateDecideInput,
} from '../proposals.js';
import { parseProposalIntakeReply } from '../proposalIntake.js';

describe('proposal abuse controls (core)', () => {
  it('rate refusal: the hour limit, then the day limit, else null', () => {
    expect(proposalRateRefusal('proposal', { hour: 9, day: 9 })).toBeNull();
    expect(proposalRateRefusal('proposal', { hour: 10, day: 10 })).toMatch(/limit is 10 proposals an hour and 30 a day.*in an hour/);
    expect(proposalRateRefusal('proposal', { hour: 2, day: 30 })).toMatch(/tomorrow/);
    expect(proposalRateRefusal('support', { hour: 30, day: 30 })).toMatch(/\+1s/);
  });

  it('near-identical titles: numbers, case and punctuation do not count', () => {
    expect(nearIdenticalTitles('Dark mode v1', 'Dark mode v15')).toBe(true);
    expect(nearIdenticalTitles('Add CSV export!', 'add csv export')).toBe(true);
    expect(nearIdenticalTitles('Export the map as a PDF file', 'Export the map as PDF file')).toBe(true);
    expect(nearIdenticalTitles('Feature alpha', 'Feature bravo')).toBe(false);
    expect(nearIdenticalTitles('Dark mode', 'Calendar export')).toBe(false);
  });

  it('junk: mashing and "test" ask for nothing; a real request in any script does', () => {
    expect(isJunkRequest('asdf asdf test test 123')).toBe(true);
    expect(isJunkRequest('sdfg hjkl')).toBe(true);
    expect(isJunkRequest('aaaa!!!')).toBe(true);
    expect(isJunkRequest('Dark mode please')).toBe(false);
    expect(isJunkRequest('Add CSV export')).toBe(false);
    expect(isJunkRequest('暗いモードを追加')).toBe(false);
  });

  it('spam takes no reason; a batch never accepts', () => {
    expect(validateDecideInput({ decision: 'spam' })).toBeNull();
    expect(validateDecideInput({ decision: 'spam', reason: 'x' })).toMatch(/no reason/);
    expect(validateDecideBatchInput({ nodeIds: ['a'], decision: 'accept' })).toMatch(/one by one/);
    expect(validateDecideBatchInput({ nodeIds: [], decision: 'spam' })).toMatch(/nodeIds/);
    expect(validateDecideBatchInput({ nodeIds: ['a', 'b'], decision: 'decline', reason: 'dup' })).toBeNull();
  });

  it('who may +1 and comment', () => {
    expect(proposalTakesSupport({ stage: 'proposed' })).toBe(true);
    expect(proposalTakesSupport({ stage: 'accepted' })).toBe(false);
    expect(proposalTakesComments({ approval: { state: 'approved', merge: 'pr-only', by: null, at: '' } })).toBe(true);
    expect(proposalTakesComments({ approval: { state: 'rejected', merge: 'pr-only', by: null, at: '' } })).toBe(false);
    expect(isProposer({ proposer: { kind: 'user', userId: 'u1' } }, 'u1')).toBe(true);
    expect(isProposer({ proposer: { kind: 'user', userId: 'u1' } }, 'u2')).toBe(false);
  });

  it('the model may say it cannot tell what the reader wants', () => {
    expect(parseProposalIntakeReply('{"unclear": true}', 0, 0)).toMatchObject({ unclear: true, title: '' });
  });
});
