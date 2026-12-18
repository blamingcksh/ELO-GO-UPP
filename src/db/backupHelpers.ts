import {
  exportDatabaseBackup,
  importDatabaseBackup,
  type RestoreSummary,
} from './database';

export async function exportBackupToFile(): Promise<{ games: number; fsrsCards: number }> {
  const payload = await exportDatabaseBackup();
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const stamp = new Date().toISOString().slice(0, 10);
  const a = document.createElement('a');
  a.href = url;
  a.download = `elo-go-upp-backup-${stamp}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return {
    games: payload.data.games.length,
    fsrsCards: payload.data.fsrsCards.length,
  };
}

export async function restoreBackupFromFile(file: File): Promise<RestoreSummary> {
  const text = await file.text();
  return importDatabaseBackup(text);
}
