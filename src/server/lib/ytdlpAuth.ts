/**
 * ytdlpAuth — soporte de cookies para yt-dlp (anti bot-check de YouTube).
 *
 * YouTube bloquea IPs de datacenter ("Sign in to confirm you're not a bot").
 * La salida estándar es pasarle a yt-dlp un `cookies.txt` exportado del
 * navegador. Config:
 *
 *   YTDLP_COOKIES_FILE=/app/data/youtube-cookies.txt   (path DENTRO del container)
 *
 * El archivo se re-valida en cada llamada (existsSync): si el operador
 * monta/swap el archivo no hace falta reiniciar. Sin env o sin archivo → []
 * y yt-dlp corre igual que antes (path público).
 */
import { existsSync } from 'node:fs';

export function ytdlpCookiesFile(): string | null {
  const p = process.env.YTDLP_COOKIES_FILE;
  if (!p) return null;
  try {
    return existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

/** Args para execFile/spawn (sin shell). */
export function ytdlpAuthArgs(): string[] {
  const p = ytdlpCookiesFile();
  return p ? ['--cookies', p] : [];
}

/** Fragmento para comandos armados como string de shell (execSync/exec). */
export function ytdlpAuthShell(): string {
  const p = ytdlpCookiesFile();
  return p ? ` --cookies "${p.replace(/"/g, '')}"` : '';
}
