import { describe, expect, it } from 'vitest';

import { preferH264High } from './h264-profile';

const sdp = (...lines: string[]) => lines.join('\r\n');

const audio = ['m=audio 9 UDP/TLS/RTP/SAVPF 111 63', 'a=rtpmap:111 opus/48000/2'];

describe('preferH264High', () => {
  it('moves High before the other H.264 profiles, leaving the other codecs in place', () => {
    const offer = sdp(
      'v=0',
      ...audio,
      'm=video 9 UDP/TLS/RTP/SAVPF 96 97 103 104 45 98 112 113',
      'a=rtpmap:96 VP8/90000',
      'a=rtpmap:97 rtx/90000',
      'a=fmtp:97 apt=96',
      'a=rtpmap:103 H264/90000',
      'a=fmtp:103 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f',
      'a=rtpmap:104 H264/90000',
      'a=fmtp:104 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
      'a=rtpmap:45 AV1/90000',
      'a=rtpmap:98 VP9/90000',
      'a=rtpmap:112 H264/90000',
      'a=fmtp:112 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640032',
      'a=rtpmap:113 rtx/90000',
      'a=fmtp:113 apt=112',
      '',
    );
    const out = preferH264High(offer).split('\r\n');
    expect(out.find((l) => l.startsWith('m=video'))).toBe(
      'm=video 9 UDP/TLS/RTP/SAVPF 96 97 112 103 104 45 98 113',
    );
    // High's attribute lines come first too: LiveKit gives the first H.264 one the start bitrate.
    const video = out.slice(out.findIndex((l) => l.startsWith('m=video')));
    expect(video.filter((l) => l.startsWith('a=rtpmap:')).map((l) => l.split(' ')[0])).toEqual([
      'a=rtpmap:96',
      'a=rtpmap:97',
      'a=rtpmap:112',
      'a=rtpmap:103',
      'a=rtpmap:104',
      'a=rtpmap:45',
      'a=rtpmap:98',
      'a=rtpmap:113',
    ]);
    expect(out.indexOf('a=rtpmap:112 H264/90000') + 1).toBe(
      out.findIndex((l) => l.startsWith('a=fmtp:112 ')),
    );
    // Only the order changes.
    expect([...out].sort()).toEqual(
      offer
        .split('\r\n')
        .map((l) =>
          l.startsWith('m=video') ? (out[out.findIndex((x) => x.startsWith('m=video'))] ?? '') : l,
        )
        .sort(),
    );
  });

  it('leaves offers without H.264 High as they are', () => {
    const offer = sdp(
      'v=0',
      ...audio,
      'm=video 9 UDP/TLS/RTP/SAVPF 96 103',
      'a=rtpmap:96 VP8/90000',
      'a=rtpmap:103 H264/90000',
      'a=fmtp:103 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
      '',
    );
    expect(preferH264High(offer)).toBe(offer);
  });
});
