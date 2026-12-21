import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { CORE_CORPUS } from '../../data/tacticsCorpus';
import { buildStoplightGauntlet, scoreStoplightSession } from '../stoplightBuilder';

describe('stoplightBuilder', () => {
  it('builds a valid shuffled 8-board gauntlet (3 GREEN / 2 YELLOW / 3 RED)', () => {
    const boards = buildStoplightGauntlet({
      moments: [],
      userPool: [],
      libraryPool: CORE_CORPUS,
      targetRating: 1400,
    });

    expect(boards).toHaveLength(8);
    expect(boards.filter((b) => b.zone === 'GREEN')).toHaveLength(3);
    expect(boards.filter((b) => b.zone === 'YELLOW')).toHaveLength(2);
    expect(boards.filter((b) => b.zone === 'RED')).toHaveLength(3);

    for (const b of boards) {
      const c = new Chess(b.fen);
      expect(c.turn()).toBe(b.orientation);
      expect(c.isGameOver()).toBe(false);
      expect(b.pvUci.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('scores disciplined Clock IQ strictly higher than overthinking greens and blitzing reds', () => {
    const smart = scoreStoplightSession([
      { zone: 'GREEN', solved: true, thinkSec: 3 },
      { zone: 'GREEN', solved: true, thinkSec: 4 },
      { zone: 'GREEN', solved: true, thinkSec: 2 },
      { zone: 'YELLOW', solved: true, thinkSec: 10 },
      { zone: 'YELLOW', solved: true, thinkSec: 12 },
      { zone: 'RED', solved: true, thinkSec: 18 },
      { zone: 'RED', solved: true, thinkSec: 22 },
      { zone: 'RED', solved: true, thinkSec: 15 },
    ]);

    const sloppy = scoreStoplightSession([
      { zone: 'GREEN', solved: true, thinkSec: 20 },
      { zone: 'GREEN', solved: true, thinkSec: 18 },
      { zone: 'GREEN', solved: false, thinkSec: 1 },
      { zone: 'YELLOW', solved: false, thinkSec: 30 },
      { zone: 'YELLOW', solved: true, thinkSec: 28 },
      { zone: 'RED', solved: false, thinkSec: 2 },
      { zone: 'RED', solved: false, thinkSec: 3 },
      { zone: 'RED', solved: false, thinkSec: 2 },
    ]);

    expect(smart.accuracyPct).toBe(100);
    expect(smart.clockIq).toBeGreaterThan(85);
    expect(sloppy.clockIq).toBeLessThan(smart.clockIq - 40);
  });
});
