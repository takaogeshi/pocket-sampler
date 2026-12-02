import { SPEC, DEFAULT_MAP } from './params.js?v2.0.2';

/* MIDI層。接続した瞬間から既定マッピングで効く。
   学習は「変えたい人のため」の機能で、動かすための前提ではない。 */
export function createMidi ({ onParam, onNote, onStatus, onLog }) {
  let access = null;
  let map = Object.assign({}, DEFAULT_MAP);
  let learn = null;
  const seen = {};

  function bind (input) {
    input.onmidimessage = (m) => {
      const d = m.data, st = d[0] & 0xf0, ch = (d[0] & 0x0f) + 1;
      if (st === 0xf8 || st === 0xfe) return;            // clock / active sensing は捨てる

      if (st === 0x90 && d[2] > 0) { onNote(d[1], true,  d[2] / 127); onLog('NOTE ON  ' + d[1]); return }
      if (st === 0x80 || (st === 0x90 && d[2] === 0)) { onNote(d[1], false, 0); return }

      if (st !== 0xb0) return;
      const key = ch + ':' + d[1];
      seen[key] = (seen[key] || 0) + 1;

      if (learn) { map[key] = learn; onLog('割当 CC' + d[1] + ' → ' + learn); learn = null; onStatus(status()); }

      const p = map[key];
      if (!p) { onLog('CC' + d[1] + ' 未割当'); return }
      const s = SPEC[p];
      onParam(p, s.min + (s.max - s.min) * (d[2] / 127), key);
    };
  }

  function status () {
    const ins = access ? [...access.inputs.values()] : [];
    return { ok: ins.length > 0, names: ins.map(i => i.name), map: map, seen: seen };
  }

  return {
    async connect () {
      if (!navigator.requestMIDIAccess) throw new Error('このブラウザに Web MIDI が無い（iOS Safari は未対応）');
      access = await navigator.requestMIDIAccess({ sysex: false });
      for (const i of access.inputs.values()) bind(i);
      access.onstatechange = (e) => {                     // 後から挿しても拾う
        if (e.port.type === 'input' && e.port.state === 'connected') bind(e.port);
        onStatus(status());
      };
      onStatus(status());
      return status();
    },
    learnNext (p) { learn = p },
    status
  };
}
