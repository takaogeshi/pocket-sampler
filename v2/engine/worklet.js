/* ============================================================
   sampler v2 — 卓（desk）
   「世界を録って、卓で演奏する」
     録る（マイク/ファイル/内蔵） → ループ → フェーダーとミュートで演奏
       → キャラのあるFX → 録り出す

   全部を1つのプロセッサに入れてある。性能ではなく計測のため：
   AudioContext を分けると互いのCPU競合で実時間計測が汚染され、
   負荷が本数に関わらず同じ値に張り付く（Phase 0 で実測した罠）。

   オーディオスレッドでは一切確保しない。録音バッファは起動時に
   8トラック分すべて確保しておく（8秒×8本で約12MB）。
   375回/秒の確保はGC要因で、「なぜか時々プツッと鳴る」という
   最も原因究明しにくい形で出る。
   ============================================================ */

/* AudioWorkletGlobalScope に performance は無い（Chrome 158 実測）。
   renderCapacity も無い。使えるのは Date だけ。1ms 分解能は1ブロック
   (2.7ms) には粗すぎるので、300ブロック(約0.8秒)積算してから率を出す。 */
const NOW = () => Date.now();
const REPORT_BLOCKS = 300;

const MAXTRK   = 8;
const MAXGRAIN = 256;
const MAXECHO  = 16;
const RECSEC   = 8;        // 1トラックの最大長

const HEADS = [1.0, 0.6666667, 0.3333333];   // RE-201 の3ヘッド位置 T, 2T/3, T/3
const GAIN  = [1.0, 0.72, 0.5];
/* 3ヘッドの合計ゲイン(2.22)をそのまま帰還させると FEEDBK が2.2倍ホットになり
   0.45 で既にユニティ利得＝勝手に育つ。帰還経路だけ正規化して
   ツマミ0.9付近で自己発振させる（インパルス応答で検証済み）。 */
const FBNORM = 1 / (GAIN[0] + GAIN[1] + GAIN[2]) * 1.08;

class Desk extends AudioWorkletProcessor {
  constructor () {
    super();
    const sr = sampleRate;
    this.sr = sr;
    this.RECLEN = Math.ceil(sr * RECSEC);

    /* ---------- 卓 ----------
       トラックごとに自前のバッファを持つ。1本のバッファを8トラックで
       共有していたのが前版で、それでは卓にならない。 */
    this.trk = [];
    for (let i = 0; i < MAXTRK; i++) {
      this.trk.push({
        buf: new Float32Array(this.RECLEN),   // 起動時に確保。以後触らない
        has: false,                            // 録音済みか
        gain: 0.8, mute: false, send: 0.25,
        norm: 1          // 録音素材の音量を揃える係数（再生時に掛ける）
      });
    }

    /* ---------- ループ時計 ----------
       最初の録音がループ長を決める。以後の録音はループ頭に吸着して
       ちょうど1周分だけ録る（これが揃わないと卓は成立しない）。 */
    this.loopLen = 0;
    this.clock = 0;

    /* ---------- 録音 ---------- */
    this.rec = { state: 'idle', trk: -1 };   // idle | armed | rec
    this.recSum = 0; this.recPeak = 0; this.recN = 0;
    this.inPeak = 0;                          // 入力メーター

    /* ---------- グラニュラー（キャラの1つに降格。目玉ではない） ---------- */
    this.grains = [];
    for (let i = 0; i < MAXGRAIN; i++) this.grains.push({ on:false, pos:0, rate:1, len:1, age:0, amp:0 });
    this.gOn = false; this.gSrc = 0;
    this.gSize = 0.14; this.gDens = 60; this.gPitch = 1.0; this.gSpread = 0.08;
    this.gPos = 0.25; this.gGain = 1.0; this.gSend = 0.45;
    this.gClock = 0; this.gLive = 0;

    /* ---------- 予算アロケータ ----------
       グラニュラーとFXは同じCPUを食い合う。削るのは常にグレイン：
       トラック再生とFXを削ると曲が壊れるが、グレインは減っても音楽は続く。 */
    this.budgetPct = 65; this.grainCapAsk = 64; this.grainCap = 64; this.throttle = 0;

    /* ---------- テープエコー（センド1系統・N本多重） ---------- */
    this.ecLines = 2;
    this.N = Math.ceil(sr * 1.0);
    this.d = []; this.w = new Int32Array(MAXECHO);
    this.lpS = new Float32Array(MAXECHO); this.hpS = new Float32Array(MAXECHO);
    this.off = new Float32Array(MAXECHO);
    for (let i = 0; i < MAXECHO; i++) { this.d.push(new Float32Array(this.N)); this.off[i] = 1 + i * 0.017 }
    this.ecTime = 0.28; this.ecFb = 0.55; this.ecWow = 0.35; this.ecTone = 0.45; this.ecMix = 0.6;
    this.ph1 = 0; this.ph2 = 0;

    this.master = 0.9;
    this.dry = new Float32Array(128); this.snd = new Float32Array(128);

    /* ---------- 計測 ---------- */
    this.blocks = 0; this.maxMs = 0;
    this.tAll = 0; this.tTrk = 0; this.tGran = 0; this.tEcho = 0;
    this.peak = 0; this.clip = 0; this.nSamp = 0;

    this.port.onmessage = e => this.msg(e.data);
  }

  msg (m) {
    /* --- ファイル/内蔵音をトラックに流し込む --- */
    if (m.load !== undefined) {
      const t = this.trk[m.load & 7], src = m.buf;
      const n = Math.min(src.length, this.RECLEN);
      /* ループ長が未定なら この素材が決める。決まっていればその長さに合わせる
         （短ければ繰り返し、長ければ切る）。揃っていないと卓にならない。 */
      const L = this.loopLen || n;
      for (let i = 0; i < L; i++) t.buf[i] = src[i % n];
      for (let i = L; i < this.RECLEN; i++) t.buf[i] = 0;
      t.has = true; t.norm = 1;
      if (!this.loopLen) { this.loopLen = L; this.clock = 0 }
      this.say();
      return;
    }
    if (m.cmd === 'rec') {
      const i = m.trk & 7;
      if (this.rec.state !== 'idle') { this.rec.state = 'idle'; this.rec.trk = -1; this.say(); return }
      if (!this.loopLen) {
        /* 1本目：押した瞬間から録る。止めた長さがループ長になる。 */
        this.rec.state = 'rec'; this.rec.trk = i; this.clock = 0;
        this.trk[i].buf.fill(0);
      } else {
        /* 2本目以降：ループ頭に吸着して、ちょうど1周分だけ録る。 */
        this.rec.state = 'armed'; this.rec.trk = i;
      }
      this.say(); return;
    }
    if (m.cmd === 'recstop') {
      if (this.rec.state === 'rec') {
        if (!this.loopLen) { this.loopLen = Math.max(this.sr * 0.25, this.clock) | 0; this.clock = 0 }
        this.finishRec();
      } else { this.rec.state = 'idle'; this.rec.trk = -1 }
      this.say(); return;
    }
    if (m.cmd === 'clear') {
      const i = m.trk & 7;
      this.trk[i].has = false; this.trk[i].norm = 1; this.trk[i].buf.fill(0);
      if (!this.trk.some(t => t.has)) { this.loopLen = 0; this.clock = 0 }   // 全部空ならループ長も解除
      this.say(); return;
    }
    if (m.cmd === 'clearAll') {
      for (const t of this.trk) { t.has = false; t.norm = 1; t.buf.fill(0) }
      this.loopLen = 0; this.clock = 0; this.rec.state = 'idle'; this.rec.trk = -1;
      this.say(); return;
    }
    if (m.trk !== undefined && m.cmd === undefined) {
      const t = this.trk[m.trk & 7];
      if (m.gain !== undefined) t.gain = m.gain;
      if (m.mute !== undefined) t.mute = !!m.mute;
      if (m.send !== undefined) t.send = m.send;
      return;
    }
    if (m.p) {
      const v = m.v;
      switch (m.p) {
        case 'gOn':     this.gOn = !!v; break;
        case 'gSrc':    this.gSrc = v & 7; break;
        case 'gSize':   this.gSize = v; break;
        case 'gDens':   this.gDens = v; break;
        case 'gPitch':  this.gPitch = v; break;
        case 'gSpread': this.gSpread = v; break;
        case 'gPos':    this.gPos = v; break;
        case 'gGain':   this.gGain = v; break;
        case 'gSend':   this.gSend = v; break;
        case 'ecTime':  this.ecTime = v; break;
        case 'ecFb':    this.ecFb = v; break;
        case 'ecWow':   this.ecWow = v; break;
        case 'ecTone':  this.ecTone = v; break;
        case 'ecMix':   this.ecMix = v; break;
        case 'master':  this.master = v; break;
        case 'budget':  this.budgetPct = v; break;
        case 'grainCap':this.grainCapAsk = v | 0; this.grainCap = v | 0; this.throttle = 0; break;
        case 'ecLines': {
          const want = Math.max(1, Math.min(MAXECHO, v | 0));
          for (let i = this.ecLines; i < want; i++) { this.d[i].fill(0); this.lpS[i] = 0; this.hpS[i] = 0 }
          this.ecLines = want;
          this.blocks = 0; this.tAll = this.tTrk = this.tGran = this.tEcho = 0; this.maxMs = 0;
          break;
        }
      }
      return;
    }
  }

  /* 録音を確定して音量係数を決める。
     ファイルは読み込み時に正規化しているのに録音は生のまま入れていたため、
     大きく録ると潰れ、小さく録ると聞こえなかった。
     バッファを走査し直すとCPUを食うので、録音中に積算しておき、
     再生時に掛ける係数として持つ（追加コストは掛け算1個）。 */
  finishRec () {
    const r = this.rec;
    if (r.trk < 0) return;
    const t = this.trk[r.trk];
    const rms = this.recN ? Math.sqrt(this.recSum / this.recN) : 0;
    t.norm = (rms > 1e-7 && this.recPeak > 1e-7)
      ? Math.min(0.12 / rms, 0.7 / this.recPeak) : 1;
    t.has = true;
    this.recSum = 0; this.recPeak = 0; this.recN = 0;
    r.state = 'idle'; r.trk = -1;
  }

  /* 卓の状態を画面へ。録音の状態が見えないと演奏できない。 */
  say () {
    this.port.postMessage({ state: {
      loopSec: this.loopLen / this.sr,
      rec: this.rec.state, recTrk: this.rec.trk,
      has: this.trk.map(t => t.has)
    }});
  }

  rd (buf, pos, len) {
    if (len < 2) return 0;
    let i0 = pos | 0; if (i0 < 0) i0 = 0;
    if (i0 >= len - 1) return buf[len - 1] || 0;
    const f = pos - i0;
    return buf[i0] * (1 - f) + buf[i0 + 1] * f;
  }

  process (ins, outs) {
    const t0 = NOW();
    const out = outs[0][0];
    const L = out.length, sr = this.sr;
    const mic = (ins[0] && ins[0][0]) || null;
    const dry = this.dry, snd = this.snd;
    dry.fill(0); snd.fill(0);

    /* ---------- 入力メーター（録れているか見えないと話にならない） ---------- */
    if (mic) { for (let i = 0; i < L; i++) { const a = mic[i] < 0 ? -mic[i] : mic[i]; if (a > this.inPeak) this.inPeak = a } }

    const LP = this.loopLen;

    /* ---------- 1. 録音 ＋ トラック再生 ---------- */
    const tA = NOW();
    if (LP > 0) {
      const rec = this.rec;
      for (let i = 0; i < L; i++) {
        const c = this.clock;

        /* ループ頭：吸着録音の開始と終了をここで切り替える */
        if (c === 0) {
          if (rec.state === 'armed') { rec.state = 'rec'; this.trk[rec.trk].buf.fill(0) }
          else if (rec.state === 'rec') { this.finishRec(); this.needSay = 1 }
        }
        if (rec.state === 'rec' && mic) {
          const m = mic[i];
          this.trk[rec.trk].buf[c] = m;
          this.recSum += m * m; this.recN++;
          const am = m < 0 ? -m : m; if (am > this.recPeak) this.recPeak = am;
        }

        for (let k = 0; k < MAXTRK; k++) {
          const t = this.trk[k];
          if (!t.has || t.mute) continue;
          const v = t.buf[c] * t.gain * t.norm;
          dry[i] += v; snd[i] += v * t.send;
        }
        this.clock = c + 1 >= LP ? 0 : c + 1;
      }
    } else if (this.rec.state === 'rec' && mic) {
      /* 1本目：ループ長が決まる前。押した瞬間から素直に録る。 */
      const t = this.trk[this.rec.trk];
      for (let i = 0; i < L && this.clock < this.RECLEN; i++) {
        const m = mic[i];
        t.buf[this.clock++] = m;
        this.recSum += m * m; this.recN++;
        const am = m < 0 ? -m : m; if (am > this.recPeak) this.recPeak = am;
      }
      if (this.clock >= this.RECLEN) {                 // 8秒で打ち切り
        this.loopLen = this.RECLEN; this.clock = 0;
        this.finishRec(); this.needSay = 1;
      }
    }
    this.tTrk += NOW() - tA;

    /* ---------- 2. グラニュラー ---------- */
    const tB = NOW();
    const gsrc = this.trk[this.gSrc];
    if (this.gOn && gsrc.has && LP > 1) {
      const gs = this.grains;
      const lenS = Math.max(64, (this.gSize * sr) | 0);
      this.gClock += this.gDens * L / sr;
      let live = 0;
      for (let k = 0; k < MAXGRAIN; k++) if (gs[k].on) live++;

      /* 重なり数 = 密度 × 粒長。位相はばらばらなので電力が足し算になり、
         振幅は √重なり で増える。正規化しないと62粒で RMS 1.9 になり潰れる。
         1.633 = 1/ハン窓RMS(0.612)。実際の重なりは上限で制限されるので
         そちらで割る → アロケータが絞っても音量が変わらない。 */
      const overlap = Math.max(1, Math.min(this.gDens * this.gSize, this.grainCap));
      const gNorm = 1.633 / Math.sqrt(overlap);

      while (this.gClock >= 1) {
        this.gClock -= 1;
        if (live >= this.grainCap) break;
        let slot = -1;
        for (let k = 0; k < MAXGRAIN; k++) if (!gs[k].on) { slot = k; break }
        if (slot < 0) break;
        /* 有効範囲に折り返す。clamp にすると gPos=0 でジッタの負側が全部 0 に
           張り付き、半分のグレインが同一位置＝周期的な定常音になる。 */
        const span = Math.max(1, LP - lenS - 2);
        let p = this.gPos * span + (Math.random() * 2 - 1) * this.gSpread * LP;
        if (p < 0) p = -p;
        if (p > span) p = span - (p - span) % span;
        if (p < 0 || p > span) p = Math.random() * span;
        const g = gs[slot];
        g.on = true; g.pos = p; g.len = lenS; g.age = 0; g.rate = this.gPitch; g.amp = this.gGain * gNorm;
        live++;
      }

      const sendG = this.gSend, gb = gsrc.buf;
      for (let k = 0; k < MAXGRAIN; k++) {
        const g = gs[k];
        if (!g.on) continue;
        for (let i = 0; i < L; i++) {
          const x = g.age / g.len;
          if (x >= 1) { g.on = false; break }
          const win = 0.5 - 0.5 * Math.cos(6.283185307 * x);    // ハン窓。クリック回避の最低条件
          const v = this.rd(gb, g.pos, LP) * win * g.amp;
          dry[i] += v; snd[i] += v * sendG;
          g.pos += g.rate; g.age++;
        }
      }
      let l2 = 0; for (let k = 0; k < MAXGRAIN; k++) if (gs[k].on) l2++;
      this.gLive = l2;
    } else this.gLive = 0;
    this.tGran += NOW() - tB;

    /* ---------- 3. テープエコー（RE-201） ---------- */
    const tC = NOW();
    {
      const LN = this.ecLines, N = this.N;
      const base = this.ecTime * sr, depth = this.ecWow * 0.004 * sr;
      const lpC = 0.10 + this.ecTone * 0.55;
      const w1 = 0.87 / sr, w2 = 6.1 / sr;         // ワウ 0.87Hz / フラッター 6.1Hz
      const fb = this.ecFb, mix = this.ecMix;
      for (let ln = 0; ln < LN; ln++) {
        const d = this.d[ln];
        let w = this.w[ln], lp = this.lpS[ln], hp = this.hpS[ln];
        let p1 = this.ph1, p2 = this.ph2;
        const isMain = (ln === 0), dl = base * this.off[ln];
        for (let i = 0; i < L; i++) {
          p1 += w1; if (p1 > 1) p1 -= 1;
          p2 += w2; if (p2 > 1) p2 -= 1;
          const mod = depth * (Math.sin(6.283185307 * p1) + 0.35 * Math.sin(6.283185307 * p2));
          let echo = 0;
          for (let h = 0; h < 3; h++) {
            let rp = w - (dl * HEADS[h] + mod);
            while (rp < 0) rp += N; while (rp >= N) rp -= N;
            const i0 = rp | 0, f = rp - i0, i1 = (i0 + 1) % N;
            echo += (d[i0] * (1 - f) + d[i1] * f) * GAIN[h];
          }
          lp += lpC * (echo - lp);          // テープの帯域：一次LP → 一次HP
          hp += 0.0035 * (lp - hp);
          const e = lp - hp;
          let sfb = e * fb * FBNORM;
          sfb = sfb / (1 + Math.abs(sfb) * 0.6);     // 発振しても破綻させない
          d[w] = snd[i] + sfb;
          w++; if (w >= N) w = 0;
          if (isMain) dry[i] += e * mix;
        }
        this.w[ln] = w; this.lpS[ln] = lp; this.hpS[ln] = hp;
        if (isMain) { this.ph1 = p1; this.ph2 = p2 }
      }
    }
    this.tEcho += NOW() - tC;

    /* ---------- 出力 ----------
       ハードクリップは「ノイズにまみれる」の正体だった。0.8までは素通しで、
       そこから上だけ tanh で滑らかに潰す。潰れた数は数えて表に出す。 */
    const mg = this.master, T = 0.8, R = 1 - T;
    for (let i = 0; i < L; i++) {
      let v = dry[i] * mg;
      const a = v < 0 ? -v : v;
      if (a > this.peak) this.peak = a;
      if (a > T) { this.clip++; v = (v < 0 ? -1 : 1) * (T + R * Math.tanh((a - T) / R)) }
      out[i] = v;
    }
    this.nSamp += L;

    if (this.needSay) { this.needSay = 0; this.say() }

    /* ---------- 計測と予算アロケータ ---------- */
    const dt = NOW() - t0;
    this.tAll += dt; this.blocks++;
    if (dt > this.maxMs) this.maxMs = dt;

    if (this.blocks >= REPORT_BLOCKS) {
      const budgetMs = L / sr * 1000;
      const pct = this.tAll / (this.blocks * budgetMs) * 100;
      if (pct > this.budgetPct && this.grainCap > 4) {
        this.grainCap = Math.max(4, (this.grainCap * 0.75) | 0); this.throttle = 1;
      } else if (pct < this.budgetPct - 15 && this.grainCap < this.grainCapAsk) {
        this.grainCap = Math.min(this.grainCapAsk, this.grainCap + Math.max(4, (this.grainCap * 0.12) | 0));
        if (this.grainCap >= this.grainCapAsk) this.throttle = 0;
      }
      this.port.postMessage({
        pct: pct,
        trkPct: this.tTrk / (this.blocks * budgetMs) * 100,
        granPct: this.tGran / (this.blocks * budgetMs) * 100,
        echoPct: this.tEcho / (this.blocks * budgetMs) * 100,
        maxBlockMs: this.maxMs, budgetMs: budgetMs,
        grainCap: this.grainCap, grainAsk: this.grainCapAsk, grainLive: this.gLive,
        ecLines: this.ecLines, throttle: this.throttle,
        loopSec: LP / sr, clockPos: LP ? this.clock / LP : 0,
        rec: this.rec.state, recTrk: this.rec.trk,
        has: this.trk.map(t => t.has),
        inPeak: this.inPeak, peak: this.peak,
        clipPct: this.nSamp ? this.clip / this.nSamp * 100 : 0,
        blocks: this.blocks, sumMs: this.tAll
      });
      this.blocks = 0; this.maxMs = 0;
      this.tAll = this.tTrk = this.tGran = this.tEcho = 0;
      this.peak = 0; this.clip = 0; this.nSamp = 0; this.inPeak = 0;
    }
    return true;
  }
}
registerProcessor('desk', Desk);
