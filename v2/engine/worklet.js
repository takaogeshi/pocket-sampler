/* ============================================================
   sampler v2 — engine
   すべてを1つのプロセッサに入れてある。理由は性能ではなく計測：
   AudioContext を分けると互いのCPU競合で実時間計測が汚染され、
   負荷が本数に関わらず同じ値に張り付く（Phase 0 で実測した罠）。
   全体を1つに閉じ込めれば、総負荷と内訳の両方が信用できる。
   ============================================================ */

/* AudioWorkletGlobalScope に performance は無い（Chrome 158 実測）。
   renderCapacity も無い。使えるのは Date だけ。1ms 分解能は1ブロック
   (2.7ms) には粗すぎるので、300ブロック(約0.8秒)積算してから率を出す。 */
const NOW = () => Date.now();
const REPORT_BLOCKS = 300;

const HEADS = [1.0, 0.6666667, 0.3333333];   // RE-201 の3ヘッド位置 T, 2T/3, T/3
const GAIN  = [1.0, 0.72, 0.5];
/* 3ヘッドの合計ゲイン(2.22)をそのまま帰還させると FEEDBK が2.2倍ホットになり
   0.45 で既にユニティ利得＝勝手に育つ。帰還経路だけ正規化して
   ツマミ0.9付近で自己発振させる（Phase 0 でインパルス応答により検証済み）。 */
const FBNORM = 1 / (GAIN[0] + GAIN[1] + GAIN[2]) * 1.08;

const MAXGRAIN = 256;
const MAXECHO  = 16;

class Engine extends AudioWorkletProcessor {
  constructor () {
    super();
    const sr = sampleRate;
    this.sr = sr;

    /* ---------- 予算アロケータ ----------
       グラニュラーとFXは同じCPUを食い合う。241グレインで70%使い切るので
       「使えるだけ使う」設計は必ず破綻する。だから予算を決めて配分する。
       潰すのは常にグレイン：サンプル再生とFXを削ると曲が壊れるが、
       グレインは減っても音楽が続く。グレインが緩衝材。 */
    this.budgetPct   = 65;
    this.grainCapAsk = 64;    // ユーザーの要求
    this.grainCap    = 64;    // 実際の上限（アロケータが絞る）
    this.throttle    = 0;     // 0=素通り 1=絞り中

    /* ---------- 計測 ---------- */
    this.blocks = 0; this.maxMs = 0;
    this.tAll = 0; this.tTrk = 0; this.tGran = 0; this.tEcho = 0;
    this.peak = 0; this.clip = 0; this.nSamp = 0;

    /* ---------- サンプル ---------- */
    this.buf = null; this.bufLen = 0;
    this.tracks = [];
    for (let i = 0; i < 8; i++) {
      this.tracks.push({ on:false, pos:0, rate:1, gain:0.8, send:0.3, loop:false });
    }

    /* ---------- グラニュラー ---------- */
    this.grains = [];
    for (let i = 0; i < MAXGRAIN; i++) {
      this.grains.push({ on:false, pos:0, rate:1, len:1, age:0, amp:0 });
    }
    this.gOn = false;
    this.gSize = 0.10;    // 秒
    this.gDens = 24;      // grains/sec
    this.gPitch = 1.0;
    this.gSpread = 0.20;  // 位置のばらつき（バッファ長に対する比）
    this.gPos = 0.0;      // 読み出し中心（0..1）
    this.gGain = 0.8;
    this.gSend = 0.45;
    this.gClock = 0;
    this.gLive = 0;       // 実際に鳴っているグレイン数

    /* ---------- テープエコー（センド1系統・N本多重） ---------- */
    this.ecLines = 2;
    this.N = Math.ceil(sr * 1.0);
    this.d = []; this.w = new Int32Array(MAXECHO);
    this.lp = new Float32Array(MAXECHO);
    this.hp = new Float32Array(MAXECHO);
    this.off = new Float32Array(MAXECHO);
    for (let i = 0; i < MAXECHO; i++) {
      this.d.push(new Float32Array(this.N));   // process() 内では絶対に確保しない
      this.off[i] = 1 + i * 0.017;             // 本ごとに僅かにずらす
    }
    this.ecTime = 0.28; this.ecFb = 0.55; this.ecWow = 0.35;
    this.ecTone = 0.45; this.ecMix = 0.6;
    this.ph1 = 0; this.ph2 = 0;

    this.master = 0.9;

    this.port.onmessage = (e) => this.msg(e.data);
  }

  msg (m) {
    if (m.buf) {                      // Float32Array が transfer されてくる
      this.buf = m.buf; this.bufLen = m.buf.length;
      for (const t of this.tracks) t.pos = 0;
      return;
    }
    if (m.note !== undefined) {       // パッド発音
      const t = this.tracks[m.note & 7];
      if (m.on) { t.on = true; t.pos = 0; t.rate = m.rate || 1 }
      else t.on = false;
      return;
    }
    if (m.p) {                        // パラメータ1本
      const v = m.v;
      switch (m.p) {
        case 'gOn':     this.gOn = !!v; break;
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
        /* 要求されたら即その値にする。重すぎればアロケータが下から絞る。
           要求を無視して +4 ずつ這い上がる実装だと、128要求しても76で止まった。 */
        case 'grainCap':this.grainCapAsk = v | 0; this.grainCap = v | 0; this.throttle = 0; break;
        case 'budget':  this.budgetPct = v; break;
        case 'ecLines': {
          const want = Math.max(1, Math.min(MAXECHO, v | 0));
          for (let i = this.ecLines; i < want; i++) { this.d[i].fill(0); this.lp[i] = 0; this.hp[i] = 0 }
          this.ecLines = want;
          this.blocks = 0; this.tAll = this.tTrk = this.tGran = this.tEcho = 0; this.maxMs = 0;
          break;
        }
      }
      return;
    }
    if (m.trk !== undefined) {
      const t = this.tracks[m.trk & 7];
      if (m.gain !== undefined) t.gain = m.gain;
      if (m.send !== undefined) t.send = m.send;
      if (m.loop !== undefined) t.loop = !!m.loop;
      return;
    }
  }

  /* バッファから補間読み出し */
  rd (pos) {
    const b = this.buf, L = this.bufLen;
    if (!b || L < 2) return 0;
    let i0 = pos | 0;
    if (i0 < 0 || i0 >= L - 1) return 0;
    const f = pos - i0;
    return b[i0] * (1 - f) + b[i0 + 1] * f;
  }

  process (_in, outs) {
    const t0 = NOW();
    const out = outs[0][0];
    const L = out.length;
    const sr = this.sr;

    /* オーディオスレッドでは確保しない。375回/秒の確保はGC要因になり、
       取りこぼしは「なぜか時々プツッと鳴る」という形で出て原因究明が難しい。 */
    if (this.dry === undefined || this.dry.length !== L) {
      this.dry = new Float32Array(L); this.snd = new Float32Array(L);
    }
    const dry = this.dry, snd = this.snd;
    dry.fill(0); snd.fill(0);

    /* ---------- 1. サンプル再生トラック ---------- */
    const tA = NOW();
    if (this.buf) {
      for (const t of this.tracks) {
        if (!t.on) continue;
        const g = t.gain, s = t.send, step = t.rate;
        for (let i = 0; i < L; i++) {
          const v = this.rd(t.pos);
          dry[i] += v * g; snd[i] += v * g * s;
          t.pos += step;
          if (t.pos >= this.bufLen - 1) { if (t.loop) t.pos = 0; else { t.on = false; break } }
        }
      }
    }
    this.tTrk += NOW() - tA;

    /* ---------- 2. グラニュラー ---------- */
    const tB = NOW();
    if (this.gOn && this.buf) {
      const gs = this.grains;
      const lenS = Math.max(64, (this.gSize * sr) | 0);
      const perBlock = this.gDens * L / sr;
      /* 重なり数 = 密度 × 粒長。位相はばらばらなので電力が足し算になり、
         振幅は √重なり で増える。正規化しないと62粒で RMS 1.9 になり
         出力段で全部潰れる＝ノイズ。これがグラニュラーの必須条件。
         実際の重なりは上限で制限されるので、そちらで割る。こうすると
         アロケータが絞っても音量が変わらない（絞りが音量差として聞こえない）。 */
      const overlap = Math.max(1, Math.min(this.gDens * this.gSize, this.grainCap));
      /* ハン窓のRMSは √(3/8)=0.612 なので、1/√重なり だけでは 0.6倍 暗くなる。
         その分を戻す（1/0.612=1.63）。素材の音量には依存しない式にしてあるので、
         音の大きいファイルを読んでも破綻しない。はみ出す分は出力段が滑らかに潰し、
         潰れた量はメーターに出る。 */
      const gNorm = 1.633 / Math.sqrt(overlap);
      this.gClock += perBlock;
      let live = 0;
      for (let k = 0; k < MAXGRAIN; k++) if (gs[k].on) live++;

      /* 新規グレインの発火。grainCap はアロケータが動かす */
      while (this.gClock >= 1) {
        this.gClock -= 1;
        if (live >= this.grainCap) break;
        let slot = -1;
        for (let k = 0; k < MAXGRAIN; k++) if (!gs[k].on) { slot = k; break }
        if (slot < 0) break;
        /* 有効範囲に折り返す。clamp にすると gPos=0 でジッタの負側が全部 0 に
           張り付き、半分のグレインが同一位置＝周期的な定常音（サイン波）になる。 */
        const span = Math.max(1, this.bufLen - lenS - 2);
        const centre = this.gPos * span;
        const jit = (Math.random() * 2 - 1) * this.gSpread * this.bufLen;
        let p = centre + jit;
        if (p < 0) p = -p;                       // 折り返す
        if (p > span) p = span - (p - span) % span;
        if (p < 0 || p > span) p = Math.random() * span;   // それでも外れたら範囲内に散らす
        const g = gs[slot];
        g.on = true; g.pos = p; g.len = lenS; g.age = 0;
        g.rate = this.gPitch; g.amp = this.gGain * gNorm;
        live++;
      }

      const sendG = this.gSend;
      for (let k = 0; k < MAXGRAIN; k++) {
        const g = gs[k];
        if (!g.on) continue;
        for (let i = 0; i < L; i++) {
          /* ハン窓。クリックを出さないための最低条件 */
          const x = g.age / g.len;
          if (x >= 1) { g.on = false; break }
          const win = 0.5 - 0.5 * Math.cos(6.283185307 * x);
          const v = this.rd(g.pos) * win * g.amp;
          dry[i] += v; snd[i] += v * sendG;
          g.pos += g.rate; g.age++;
        }
      }
      let live2 = 0;
      for (let k = 0; k < MAXGRAIN; k++) if (gs[k].on) live2++;
      this.gLive = live2;
    } else {
      this.gLive = 0;
    }
    this.tGran += NOW() - tB;

    /* ---------- 3. テープエコー（センド） ---------- */
    const tC = NOW();
    {
      const LN = this.ecLines, N = this.N;
      const base = this.ecTime * sr;
      const depth = this.ecWow * 0.004 * sr;
      const lpC = 0.10 + this.ecTone * 0.55;
      const w1 = 0.87 / sr, w2 = 6.1 / sr;         // ワウ 0.87Hz / フラッター 6.1Hz
      const fb = this.ecFb, mix = this.ecMix;

      for (let ln = 0; ln < LN; ln++) {
        const d = this.d[ln];
        let w = this.w[ln], lp = this.lp[ln], hp = this.hp[ln];
        let p1 = this.ph1, p2 = this.ph2;
        const isMain = (ln === 0);
        const dl = base * this.off[ln];
        for (let i = 0; i < L; i++) {
          p1 += w1; if (p1 > 1) p1 -= 1;
          p2 += w2; if (p2 > 1) p2 -= 1;
          const mod = depth * (Math.sin(6.283185307 * p1) + 0.35 * Math.sin(6.283185307 * p2));
          let echo = 0;
          for (let h = 0; h < 3; h++) {
            let rp = w - (dl * HEADS[h] + mod);
            while (rp < 0) rp += N;
            while (rp >= N) rp -= N;
            const i0 = rp | 0, f = rp - i0, i1 = (i0 + 1) % N;
            echo += (d[i0] * (1 - f) + d[i1] * f) * GAIN[h];
          }
          /* テープの帯域：一次LP → 一次HP */
          lp += lpC * (echo - lp);
          hp += 0.0035 * (lp - hp);
          const e = lp - hp;
          let sfb = e * fb * FBNORM;
          sfb = sfb / (1 + Math.abs(sfb) * 0.6);     // 発振しても破綻させない
          d[w] = snd[i] + sfb;
          w++; if (w >= N) w = 0;
          if (isMain) dry[i] += e * mix;
        }
        this.w[ln] = w; this.lp[ln] = lp; this.hp[ln] = hp;
        if (isMain) { this.ph1 = p1; this.ph2 = p2 }
      }
    }
    this.tEcho += NOW() - tC;

    /* ---------- 出力 ---------- */
    /* ハードクリップは「ノイズにまみれる」の正体だった。0.8 までは素通しで、
       そこから上だけ滑らかに潰す。潰れた数は数えて表に出す（原因が見えないと直せない）。 */
    const mg = this.master, T = 0.8, R = 1 - T;
    for (let i = 0; i < L; i++) {
      let v = dry[i] * mg;
      const a = v < 0 ? -v : v;
      if (a > this.peak) this.peak = a;
      if (a > T) {
        this.clip++;
        v = (v < 0 ? -1 : 1) * (T + R * Math.tanh((a - T) / R));
      }
      out[i] = v;
    }
    this.nSamp += L;

    /* ---------- 計測とアロケータ ---------- */
    const dt = NOW() - t0;
    this.tAll += dt; this.blocks++;
    if (dt > this.maxMs) this.maxMs = dt;

    if (this.blocks >= REPORT_BLOCKS) {
      const budgetMs = L / sr * 1000;
      const pct = this.tAll / (this.blocks * budgetMs) * 100;

      /* 予算アロケータ：超えたらグレインを削る、余ったら戻す。
         FXとサンプル再生は削らない（曲が壊れる）。グレインが緩衝材。 */
      let acted = 0;
      if (pct > this.budgetPct && this.grainCap > 4) {
        this.grainCap = Math.max(4, (this.grainCap * 0.75) | 0);
        this.throttle = 1; acted = -1;
      } else if (pct < this.budgetPct - 15 && this.grainCap < this.grainCapAsk) {
        this.grainCap = Math.min(this.grainCapAsk, this.grainCap + Math.max(4, (this.grainCap * 0.12) | 0));
        if (this.grainCap >= this.grainCapAsk) this.throttle = 0;
        acted = 1;
      }

      this.port.postMessage({
        pct: pct,
        trkPct:  this.tTrk  / (this.blocks * budgetMs) * 100,
        granPct: this.tGran / (this.blocks * budgetMs) * 100,
        echoPct: this.tEcho / (this.blocks * budgetMs) * 100,
        maxBlockMs: this.maxMs, budgetMs: budgetMs,
        grainCap: this.grainCap, grainAsk: this.grainCapAsk, grainLive: this.gLive,
        ecLines: this.ecLines, throttle: this.throttle, acted: acted,
        blocks: this.blocks, sumMs: this.tAll, bufSec: this.bufLen / sr,
        peak: this.peak, clipPct: this.nSamp ? this.clip / this.nSamp * 100 : 0
      });
      this.blocks = 0; this.maxMs = 0;
      this.tAll = this.tTrk = this.tGran = this.tEcho = 0;
      this.peak = 0; this.clip = 0; this.nSamp = 0;
    }
    return true;
  }
}
registerProcessor('engine', Engine);
