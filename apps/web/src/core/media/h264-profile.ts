/**
 * Puts H.264 High before the other H.264 profiles in every video section of
 * an offer, keeping each one's place among the other codecs: in the payload
 * list, which the media server picks from, and in the attribute lines, where
 * LiveKit's client looks for the payload to give the start bitrate (without
 * it, the bandwidth estimate climbs from 300 kbps). Only the order changes; a
 * browser that offers no High profile gets the offer back as is.
 */
export function preferH264High(sdp: string): string {
  const sections = sdp.split(/\r\n(?=m=)/);
  return sections
    .map((section) => (section.startsWith('m=video ') ? reorder(section) : section))
    .join('\r\n');
}

function reorder(section: string): string {
  const lines = section.split('\r\n');
  const h264 = new Set<string>();
  const high = new Set<string>();
  for (const line of lines) {
    const rtpmap = /^a=rtpmap:(\d+) H264\//i.exec(line);
    if (rtpmap?.[1]) h264.add(rtpmap[1]);
    // profile_idc 0x64 is High.
    const fmtp = /^a=fmtp:(\d+) .*profile-level-id=64/i.exec(line);
    if (fmtp?.[1]) high.add(fmtp[1]);
  }
  const first = lines[0] ?? '';
  const [m = '', port = '', proto = '', ...payloads] = first.split(' ');
  const firstH264 = payloads.findIndex((p) => h264.has(p));
  if (high.size === 0 || firstH264 < 0) return section;
  // Everything before the first H.264 payload stays where it was.
  const rest = payloads.filter((p) => !high.has(p));
  rest.splice(firstH264, 0, ...payloads.filter((p) => high.has(p)));
  lines[0] = [m, port, proto, ...rest].join(' ');

  const payloadOf = (line: string) => /^a=(?:rtpmap|fmtp|rtcp-fb):(\d+) /.exec(line)?.[1];
  const highLines = lines.filter((l) => high.has(payloadOf(l) ?? ''));
  const others = lines.filter((l) => !high.has(payloadOf(l) ?? ''));
  const at = others.findIndex((l) => h264.has(payloadOf(l) ?? ''));
  others.splice(at < 0 ? others.length : at, 0, ...highLines);
  return others.join('\r\n');
}

let installed = false;

/**
 * Makes this page's offers prefer H.264 High. LiveKit leaves the profile to
 * the media server, which takes the first one offered: Constrained Baseline,
 * which Chromium only encodes in software (OpenH264). Its hardware encoders
 * (NVENC, AMF, Quick Sync) take High, and Chromium offers High only when
 * one is there.
 */
export function preferH264HighInOffers(): void {
  if (installed || typeof RTCPeerConnection === 'undefined') return;
  const proto = RTCPeerConnection.prototype;
  // Read through Reflect: the typings also carry the deprecated callback form.
  const native: unknown = Reflect.get(proto, 'createOffer');
  if (typeof native !== 'function') return;
  installed = true;
  const createOffer = native as (
    this: RTCPeerConnection,
    options?: RTCOfferOptions,
  ) => Promise<RTCSessionDescriptionInit>;
  Object.defineProperty(proto, 'createOffer', {
    configurable: true,
    writable: true,
    value: async function (this: RTCPeerConnection, options?: RTCOfferOptions) {
      const offer = await createOffer.call(this, options);
      return offer.sdp === undefined ? offer : { type: offer.type, sdp: preferH264High(offer.sdp) };
    },
  });
}
