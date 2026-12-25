import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CompiledRepertoire, OpeningManifest } from '../../types';
import { computeRepertoireEfd } from '../openingTrainer';

const OPENINGS_DIR = path.resolve(process.cwd(), 'public/openings');
const MANIFEST_PATH = path.join(OPENINGS_DIR, 'manifest.json');

describe('compiled openings bundle integrity', () => {
  it('validates manifest and every shipped repertoire JSON when bundle is present', () => {
    if (!fs.existsSync(MANIFEST_PATH)) {
      // Bundle is produced by Colab Pro A100 compiler and extracted into public/openings/.
      expect(true).toBe(true);
      return;
    }

    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf-8')) as OpeningManifest;
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.repertoires.length).toBeGreaterThanOrEqual(1);

    for (const entry of manifest.repertoires) {
      const repPath = path.join(OPENINGS_DIR, entry.file);
      expect(fs.existsSync(repPath)).toBe(true);
      const rep = JSON.parse(fs.readFileSync(repPath, 'utf-8')) as CompiledRepertoire;
      expect(rep.id).toBe(entry.id);
      expect(rep.root in rep.nodes).toBe(true);
      expect(rep.deltaMaxWinPct).toBeLessThanOrEqual(0.5);

      for (const [k, node] of Object.entries(rep.nodes)) {
        if (node.kind === 'player') {
          expect(node.best.uci.length, `missing best.uci at ${k}`).toBeGreaterThanOrEqual(4);
          expect(node.best.pv.length, `short pv at ${k}`).toBeGreaterThanOrEqual(2);
          expect(node.best.cp, `losing cp at ${k}`).toBeGreaterThan(-200);
          const sfDelta = (node.best as { sfDeltaWin?: number }).sfDeltaWin;
          if (typeof sfDelta === 'number') {
            expect(sfDelta, `SF-unsound best move at ${k}`).toBeLessThanOrEqual(
              rep.deltaMaxWinPct + 1e-6
            );
            expect(node.best.deltaWin, `extreme SF/Lc0 divergence at ${k}`).toBeLessThanOrEqual(
              Math.max(5.0, rep.deltaMaxWinPct) + 1e-6
            );
          } else {
            expect(node.best.deltaWin, `unsound best move at ${k}`).toBeLessThanOrEqual(
              rep.deltaMaxWinPct + 1e-6
            );
          }
        } else {
          const overlap = Object.keys(node.children).filter((u) => u in node.cards);
          expect(overlap, `overlap at ${k}`).toHaveLength(0);
        }
      }

      const efd = computeRepertoireEfd(rep, rep.primaryBand);
      expect(efd).toBeGreaterThan(0);
    }
  });
});
