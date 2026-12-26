import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';

/**
 * Whether the app draws, decodes and captures on the integrated graphics
 * card, where a computer has two. While a game fills the main card's memory,
 * Windows moves the data of every program behind it out to RAM, and a call
 * then draws and shares a few frames a second; the integrated card has its
 * own memory and sits idle meanwhile (docs/adr/0006-integrated-gpu.md).
 * On unless turned off in the settings.
 */
export function readIntegratedGpu(file: string): boolean {
  try {
    const saved: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return !(
      typeof saved === 'object' &&
      saved !== null &&
      'integrated' in saved &&
      saved.integrated === false
    );
  } catch {
    return true;
  }
}

export async function writeIntegratedGpu(file: string, integrated: boolean): Promise<void> {
  await writeFile(file, JSON.stringify({ integrated }));
}
