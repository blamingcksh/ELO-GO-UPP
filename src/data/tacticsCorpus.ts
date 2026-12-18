import type { CorpusItem } from '../types';
import { extractFingerprint } from '../engine/isomorphism';
import { RAW_CORPUS_SEEDS, BAIT_DRILLS } from './corpusSeeds';

export const CORE_CORPUS: CorpusItem[] = RAW_CORPUS_SEEDS.map((seed) => ({
  ...seed,
  fingerprint: extractFingerprint(seed.fen, seed.pvUci, seed.motifs),
  source: 'core',
}));

export { BAIT_DRILLS };
