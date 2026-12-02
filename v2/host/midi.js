import { SPEC, NK2, FX_KNOBS } from './params.js?v2.1.1';

/* MIDI層。接続した瞬間から既定マッピングで効く。
   学習は「変えたい人のため」の機能で、動かすための前提ではない
   （前版で「MIDIは繋がるのに音が変わらない」をやって確定した）。 */
export function createMidi ({ onTrack, onParam, onCmd, onStatus, onLog }) {
  let access = null, layer = 'send';     // send | fx
  const seen = {};
  const idx = (arr, cc) => arr.indexOf(cc);

  function cc (ch, n, v) {
    const f = v / 127;
    let i;
    if ((i = idx(NK2.gain, n)) >= 0) { onTrack(i, { gain: f * 1.2 }); return 'TRK' + (i+1) + ' LVL' }
    if ((i = idx(NK2.knob, n)) >= 0) {
      if (layer === 'send') { onTrack(i, { send: f }); return 'TRK' + (i+1) + ' SEND' }
      const p = FX_KNOBS[i]; if (!p) return null;
      const s = SPEC[p]; onParam(p, s.min + (s.max - s.min) * f); return p;
    }
    if ((i = idx(NK2.mute, n)) >= 0) { if (v > 0) { onTrack(i, { toggleMute: true }); return 'TRK' + (i+1) + ' MUTE' } return null }
    if ((i = idx(NK2.rec,  n)) >= 0) { if (v > 0) { onCmd('rec', i);  return 'TRK' + (i+1) + ' REC' } return null }
    if ((i = idx(NK2.solo, n)) >= 0) {
      if (v > 0) { layer = layer === 'send' ? 'fx' : 'send'; onStatus(status()); return 'ノブ層 → ' + layer.toUpperCase() }
      return null;
    }
    if (n === NK2.stop && v > 0) { onCmd('recstop'); return 'REC STOP' }
    return null;
  }

  function bind (input) {
    input.onmidimessage = m => {
      const d = m.data, st = d[0] & 0xf0, ch = (d[0] & 0x0f) + 1;
      if (st === 0xf8 || st === 0xfe) return;                 // clock / active sensing は捨てる
      if (st === 0x90 && d[2] > 0) { onCmd('pad', d[1] % 8); return }
      if (st !== 0xb0) return;
      const key = ch + ':' + d[1];
      seen[key] = (seen[key] || 0) + 1;
      const hit = cc(ch, d[1], d[2]);
      if (hit) onLog('CC' + d[1] + ' ' + d[2] + ' → ' + hit);
    };
  }

  function status () {
    const ins = access ? [...access.inputs.values()] : [];
    return { ok: ins.length > 0, names: ins.map(i => i.name), layer, seen };
  }

  return {
    async connect () {
      if (!navigator.requestMIDIAccess) throw new Error('このブラウザに Web MIDI が無い（iOS Safari は未対応）');
      access = await navigator.requestMIDIAccess({ sysex: false });
      for (const i of access.inputs.values()) bind(i);
      access.onstatechange = e => {                            // 後から挿しても拾う
        if (e.port.type === 'input' && e.port.state === 'connected') bind(e.port);
        onStatus(status());
      };
      onStatus(status());
      return status();
    },
    status
  };
}
