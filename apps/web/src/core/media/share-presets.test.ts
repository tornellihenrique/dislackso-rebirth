import { describe, expect, it } from 'vitest';

import {
  capPreset,
  captureConstraints,
  pickCodec,
  presetsUpTo,
  retunedEncodings,
  shareEncoding,
  tuningFor,
  type EncoderKind,
  type ShareCodec,
} from './share-presets';

describe('capPreset', () => {
  it('lowers a preset to the strictest cap and ignores empty or unknown ones', () => {
    expect(capPreset('1440p60', '1440p60', '1080p30')).toBe('1080p30');
    expect(capPreset('720p30', '1440p60')).toBe('720p30');
    expect(capPreset('1440p60', '', 'bogus')).toBe('1440p60');
    expect(capPreset('1440p30')).toBe('1440p30');
  });

  it('lists the presets a cap allows', () => {
    expect(presetsUpTo('1080p60')).toEqual(['720p30', '1080p30', '1080p60']);
    expect(presetsUpTo('')).toHaveLength(5);
  });
});

describe('pickCodec', () => {
  const browser =
    (hardware: ShareCodec[], software: ShareCodec[]) =>
    (c: ShareCodec): EncoderKind | undefined =>
      hardware.includes(c) ? 'hardware' : software.includes(c) ? 'software' : undefined;
  const cpuOnly = browser([], ['av1', 'vp9', 'vp8', 'h264']);

  it('uses the choice the browser can send, and VP8 otherwise', () => {
    expect(pickCodec('h264', 'text', cpuOnly)).toBe('h264');
    expect(pickCodec('h265', 'motion', cpuOnly)).toBe('vp8');
  });

  it('picks AV1 for text by default, stepping down to what the browser has', () => {
    expect(pickCodec('auto', 'text', cpuOnly)).toBe('av1');
    // Safari sends VP9 but not AV1; Firefox neither.
    expect(pickCodec('auto', 'text', browser([], ['vp9', 'vp8', 'h264']))).toBe('vp9');
    expect(pickCodec('auto', 'text', browser([], ['vp8', 'h264']))).toBe('vp8');
  });

  it('gives motion to the GPU encoder, and VP9 without one', () => {
    const gpu = browser(['h265', 'h264'], ['av1', 'vp9', 'vp8']);
    expect(pickCodec('auto', 'motion', gpu)).toBe('h264');
    // Software H.264 costs more CPU than VP9.
    expect(pickCodec('auto', 'motion', cpuOnly)).toBe('vp9');
    expect(pickCodec('auto', 'text', gpu)).toBe('av1');
    expect(pickCodec('h265', 'motion', gpu)).toBe('h265');
  });
});

describe('captureConstraints', () => {
  it('asks for the preset size and captures at twice its frame rate', () => {
    expect(captureConstraints('1440p60')).toEqual({
      width: { ideal: 2560 },
      height: { ideal: 1440 },
      frameRate: { ideal: 120, max: 120 },
    });
    expect(captureConstraints('1080p30').frameRate).toEqual({ ideal: 60, max: 60 });
  });
});

describe('tuningFor', () => {
  it('keeps the frame rate of 60 fps presets and the sharpness of the others', () => {
    expect(tuningFor('1080p60')).toBe('motion');
    expect(tuningFor('1440p60')).toBe('motion');
    expect(tuningFor('1080p30')).toBe('text');
  });
});

describe('shareEncoding', () => {
  it('keeps 30 fps text sharp and 60 fps motion smooth', () => {
    const text = shareEncoding('1440p30', 'av1');
    expect(text.full).toEqual({ width: 2560, height: 1440, fps: 30, bitrate: 4_000_000 });
    expect(text.degradation).toBe('maintain-resolution');
    expect(text.contentHint).toBe('detail');
    const motion = shareEncoding('1440p60', 'vp9');
    expect(motion.full.bitrate).toBe(10_000_000);
    expect(motion.degradation).toBe('maintain-framerate');
    expect(motion.contentHint).toBe('motion');
  });

  it('adds a half-size low layer at most 30 fps', () => {
    expect(shareEncoding('1080p60', 'vp8').low).toEqual({
      width: 960,
      height: 540,
      fps: 30,
      bitrate: 1_750_000,
    });
    expect(shareEncoding('720p30', 'vp8').low.bitrate).toBe(375_000);
  });

  it('publishes VP9 and AV1 as one temporal-layered stream per size, with a VP8 backup', () => {
    expect(shareEncoding('1080p30', 'av1')).toMatchObject({
      scalabilityMode: 'L1T3',
      backupCodec: 'vp8',
    });
    expect(shareEncoding('1080p30', 'h264')).toMatchObject({
      scalabilityMode: undefined,
      backupCodec: 'vp8',
    });
    expect(shareEncoding('1080p30', 'vp8').backupCodec).toBeUndefined();
  });

  it('backs H.265 up with H.264 and gives H.264 more bits', () => {
    expect(shareEncoding('1440p60', 'h265')).toMatchObject({
      backupCodec: 'h264',
      full: { bitrate: 10_000_000 },
    });
    expect(shareEncoding('1440p60', 'h264').full.bitrate).toBe(12_500_000);
  });
});

describe('retunedEncodings', () => {
  it('moves both layers to the new preset and leaves whether each is active alone', () => {
    const live: RTCRtpEncodingParameters[] = [
      {
        rid: 'q',
        active: false,
        maxBitrate: 1_750_000,
        maxFramerate: 30,
        scaleResolutionDownBy: 2,
      },
      { rid: 'h', active: true, maxBitrate: 7_000_000, maxFramerate: 60, scaleResolutionDownBy: 1 },
    ];
    const enc = shareEncoding('720p30', 'vp9');
    expect(retunedEncodings(live, enc, 720)).toEqual([
      { rid: 'q', active: false, maxBitrate: 375_000, maxFramerate: 30, scaleResolutionDownBy: 2 },
      { rid: 'h', active: true, maxBitrate: 1_500_000, maxFramerate: 30, scaleResolutionDownBy: 1 },
    ]);
  });

  it('scales the low layer from what the capture really gives', () => {
    const enc = shareEncoding('1080p60', 'vp8');
    const [low] = retunedEncodings([{ rid: 'q' }, { rid: 'h' }], enc, 1440);
    expect(low?.scaleResolutionDownBy).toBeCloseTo(1440 / 540);
    const [tiny] = retunedEncodings([{ rid: 'q' }, { rid: 'h' }], enc, 400);
    expect(tiny?.scaleResolutionDownBy).toBe(1);
  });
});
