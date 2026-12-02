/* パラメータ定義。エンジン・UI・MIDI の3者がこの1つを見る。
   ここが分かれると「UIは動くのに音が変わらない」が起きる。 */
export const SPEC = {
  gSize:   { label:'GRAIN SIZE', min:0.01, max:0.50, def:0.14, fmt:v => Math.round(v*1000)+'ms' },
  /* 同時グレイン数 = DENSITY × GRAIN SIZE。上限120/sでは0.5秒粒でも同時60粒で
     「粒の雲」に届かない。実測の天井は241粒だったので、そこへ手が届く範囲にする。 */
  gDens:   { label:'DENSITY',    min:1,    max:800,  def:60,   fmt:v => Math.round(v)+'/s' },
  gPitch:  { label:'PITCH',      min:0.25, max:3.0,  def:1.0,  fmt:v => v.toFixed(2)+'x' },
  gSpread: { label:'SPREAD',     min:0,    max:0.5,  def:0.08, fmt:v => v.toFixed(2) },
  gPos:    { label:'POSITION',   min:0,    max:1,    def:0.25, fmt:v => Math.round(v*100)+'%' },
  gGain:   { label:'GRAIN LVL',  min:0,    max:2.0,  def:1.0,  fmt:v => v.toFixed(2) },
  gSend:   { label:'GRAIN→ECHO', min:0,    max:1,    def:0.45, fmt:v => v.toFixed(2) },
  ecTime:  { label:'ECHO TIME',  min:0.03, max:0.90, def:0.28, fmt:v => Math.round(v*1000)+'ms' },
  ecFb:    { label:'FEEDBACK',   min:0,    max:1.15, def:0.55, fmt:v => v.toFixed(2) },
  ecWow:   { label:'WOW/FLUT',   min:0,    max:1,    def:0.35, fmt:v => v.toFixed(2) },
  ecTone:  { label:'TONE',       min:0,    max:1,    def:0.45, fmt:v => v.toFixed(2) },
  ecMix:   { label:'ECHO MIX',   min:0,    max:1,    def:0.60, fmt:v => v.toFixed(2) },
  master:  { label:'MASTER',     min:0,    max:1.2,  def:0.90, fmt:v => v.toFixed(2) }
};

/* nanoKONTROL2 の工場出荷CC配列をそのまま卓として使う。
   あの機械はフェーダーとミュートが並んだ「卓」なので、鍵盤のように
   扱うのではなく、見た目のとおりに割り当てるのが正しい。
   接続した瞬間から効くこと＝画面を触らずに演奏できることが要件。 */
export const NK2 = {
  gain: [0,1,2,3,4,5,6,7],         // スライダー → トラックのレベル
  knob: [16,17,18,19,20,21,22,23], // ノブ → センド（FX層に切替可）
  solo: [32,33,34,35,36,37,38,39], // SOLO → ノブの層を切り替える
  mute: [48,49,50,51,52,53,54,55], // MUTE → ミュート
  rec:  [64,65,66,67,68,69,70,71], // REC  → 録音
  stop: 42, play: 41, recBtn: 45
};

/* FX層に切り替えたときのノブの行き先。ダブで手が伸びる順に並べる。 */
export const FX_KNOBS = ['ecTime','ecFb','ecTone','ecMix','gPos','gSpread','gSize','master'];
