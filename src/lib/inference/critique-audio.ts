/**
 * Where critique recordings live on disk, and which files are accepted.
 * storage/critique-audio/{assignmentId}/{sessionId}{ext} — under the
 * assignment, so deleting an assignment removes them with everything else
 * (removeAssignmentStorage), and outside backup.mjs's MEDIA_DIRS on purpose,
 * so that deleting a recording really deletes it.
 */

import path from "node:path";
import { unlink } from "node:fs/promises";

export const CRITIQUE_AUDIO_DIR = "storage/critique-audio";
export const MAX_AUDIO_BYTES = 2 * 1024 * 1024 * 1024;

/** Anything ffmpeg can pull an audio track out of; phones and recorders mostly give .m4a. */
export const AUDIO_EXTENSIONS = [".m4a", ".mp3", ".wav", ".aac", ".flac", ".ogg", ".opus", ".webm", ".mp4", ".mov", ".m4v"];

export function audioExtension(fileName: string): string | null {
  const ext = path.extname(fileName).toLowerCase();
  return AUDIO_EXTENSIONS.includes(ext) ? ext : null;
}

/** Relative to the app directory, as stored in critique_sessions.audio_path. */
export function audioRelPath(assignmentId: number, sessionId: number, ext: string): string {
  return path.posix.join(CRITIQUE_AUDIO_DIR, String(assignmentId), `${sessionId}${ext}`);
}

/** Deletes a recording's file. Missing already counts as deleted. */
export async function removeAudioFile(relPath: string): Promise<void> {
  const abs = path.resolve(/*turbopackIgnore: true*/ process.cwd(), relPath);
  const root = path.resolve(/*turbopackIgnore: true*/ process.cwd(), CRITIQUE_AUDIO_DIR);
  if (!abs.startsWith(root + path.sep)) throw new Error(`Refusing to delete ${relPath}: not under ${CRITIQUE_AUDIO_DIR}.`);
  await unlink(abs).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
}
