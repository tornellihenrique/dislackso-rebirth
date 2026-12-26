import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readIntegratedGpu, writeIntegratedGpu } from './graphics';

const file = () => join(mkdtempSync(join(tmpdir(), 'dsx-graphics-')), 'graphics.json');

describe('readIntegratedGpu', () => {
  it('is on until turned off, and remembers the choice', async () => {
    const path = file();
    expect(readIntegratedGpu(path)).toBe(true);
    await writeIntegratedGpu(path, false);
    expect(readIntegratedGpu(path)).toBe(false);
    await writeIntegratedGpu(path, true);
    expect(readIntegratedGpu(path)).toBe(true);
  });

  it('falls back to on when the file is damaged', () => {
    const path = file();
    writeFileSync(path, '{"integrated": "no"');
    expect(readIntegratedGpu(path)).toBe(true);
    writeFileSync(path, 'null');
    expect(readIntegratedGpu(path)).toBe(true);
  });
});
