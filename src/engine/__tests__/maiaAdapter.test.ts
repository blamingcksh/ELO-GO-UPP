import { describe, expect, it, vi } from 'vitest';
import {
  classifyMaiaMomentInsight,
  createSchemaAdaptiveMaiaSession,
  normalizeEloForMaia,
} from '../maiaAdapter';

describe('maiaAdapter', () => {
  it('normalizes Lichess and Chess.com ratings onto Maia-2 [1100..1900] range', () => {
    expect(normalizeEloForMaia(undefined, 'lichess')).toBe(1500);
    expect(normalizeEloForMaia(null, null)).toBe(1500);
    expect(normalizeEloForMaia(1450, 'lichess')).toBe(1450);
    expect(normalizeEloForMaia(1450, 'chesscom')).toBe(1700);
    expect(normalizeEloForMaia(800, 'chesscom')).toBe(1100);
    expect(normalizeEloForMaia(2100, 'lichess')).toBe(1900);
  });

  it('adapts feeds & outputs for CSSLab/cemoss17 schema (elos_self / logits_maia)', async () => {
    const runMock = vi.fn(async (feeds: Record<string, unknown>) => ({
      logits_maia: { data: new Float32Array([1, 2]), dims: [1, 2] },
      logits_value: { data: new Float32Array([0.5]), dims: [1] },
      _seenKeys: Object.keys(feeds),
    }));
    const adapted = createSchemaAdaptiveMaiaSession({
      inputNames: ['boards', 'elos_self', 'elos_oppo'],
      outputNames: ['logits_maia', 'logits_value'],
      run: runMock,
    });

    const out = await adapted.run({
      boards: 'BOARD',
      elo_self: 'SELF',
      elo_oppo: 'OPPO',
    });

    expect(runMock).toHaveBeenCalledWith({
      boards: 'BOARD',
      elos_self: 'SELF',
      elos_oppo: 'OPPO',
    });
    expect(out.logits_move).toBeDefined();
    expect(out.logits_value).toBeDefined();
  });

  it('passes through IndieFoundry schema (elo_self / logits_move) cleanly', async () => {
    const runMock = vi.fn(async () => ({
      logits_move: { data: new Float32Array([3, 4]), dims: [1, 2] },
      logits_value: { data: new Float32Array([0.2]), dims: [1] },
    }));
    const adapted = createSchemaAdaptiveMaiaSession({
      inputNames: ['boards', 'elo_self', 'elo_oppo'],
      outputNames: ['logits_move', 'logits_value'],
      run: runMock,
    });

    const out = await adapted.run({
      boards: 'BOARD',
      elo_self: 'SELF',
      elo_oppo: 'OPPO',
    });

    expect(runMock).toHaveBeenCalledWith({
      boards: 'BOARD',
      elo_self: 'SELF',
      elo_oppo: 'OPPO',
    });
    expect(out.logits_move).toBeDefined();
    expect(out.logits_value).toBeDefined();
  });

  it('classifies Maia-2 practical moment tags accurately', () => {
    expect(
      classifyMaiaMomentInsight({
        elo: 1500,
        bestUci: 'd2d4',
        playedUci: 'e2e4',
        activeMoves: [{ uci: 'd2d4', prob: 0.22 }],
        playedContextMoves: [{ uci: 'e2e4', prob: 0.34 }],
      }).tag
    ).toBe('COMMON_TRAP');

    expect(
      classifyMaiaMomentInsight({
        elo: 1500,
        bestUci: 'h2h4',
        playedUci: 'g1f3',
        activeMoves: [{ uci: 'g1f3', prob: 0.12 }, { uci: 'h2h4', prob: 0.01 }],
      }).tag
    ).toBe('ENGINE_ONLY');

    expect(
      classifyMaiaMomentInsight({
        elo: 1500,
        bestUci: 'e4e5',
        playedUci: 'a2a3',
        activeMoves: [{ uci: 'e4e5', prob: 0.42 }, { uci: 'a2a3', prob: 0.01 }],
      }).tag
    ).toBe('BLINDSPOT');

    expect(
      classifyMaiaMomentInsight({
        elo: 1500,
        bestUci: 'c2c4',
        activeMoves: [{ uci: 'c2c4', prob: 0.28 }],
      }).tag
    ).toBe('FINDABLE_TACTIC');
  });
});
