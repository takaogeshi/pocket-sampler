/* パラメータ定義。エンジン・UI・MIDI の3者がこの1つを見る。
   ここが分かれると「UIは動くのに音が変わらない」が起きる。 */
export const SPEC = {
  gSize:   { label:'GRAIN SIZE', min:0.01, max:0.50, def:0.14, fmt:v => Math.round(v*1000)+'ms' },
  /* 同時グレイン数 = DENSITY × GRAIN SIZE。上限120/sでは0.5秒粒でも同時60粒で
     「粒の雲」に届かない。実測の天井は241粒だったので、そこへ手が届く範囲にする。 */
  gDens:   { label:'DENSITY',    min:1,    max:800,  def:60,   fmt:v => Math.round(v)+'/s' },
  gPitch:  { label:'PITCH',      min:0.25, max:3.0,  def:1.0,  fmt:v => v.toFixed(2)+'x' },
  gSpread: { label:'SPREAD',     min:0,    max:0.5,  def:0.08, fmt:v => v.toFixed(2) },
  gPos:    { label:'POSITION',   min:0,    max:1,    def:0.25,  fmt:v => Math.round(v*100)+'%' },
  gGain:   { label:'GRAIN LVL',  min:0,    max:2.0,  def:1.0,  fmt:v => v.toFixed(2) },
  gSend:   { label:'GRAIN→ECHO', min:0,    max:1,    def:0.45, fmt:v => v.toFixed(2) },
  ecTime:  { label:'ECHO TIME',  min:0.03, max:0.90, def:0.28, fmt:v => Math.round(v*1000)+'ms' },
  ecFb:    { label:'FEEDBACK',   min:0,    max:1.15, def:0.55, fmt:v => v.toFixed(2) },
  ecWow:   { label:'WOW/FLUT',   min:0,    max:1,    def:0.35, fmt:v => v.toFixed(2) },
  ecTone:  { label:'TONE',       min:0,    max:1,    def:0.45, fmt:v => v.toFixed(2) },
  ecMix:   { label:'ECHO MIX',   min:0,    max:1,    def:0.60, fmt:v => v.toFixed(2) },
  master:  { label:'MASTER',     min:0,    max:1.2,  def:0.90, fmt:v => v.toFixed(2) }
};

/* 既定マッピング。nanoKONTROL2 のノブ(CC16-23)とスライダー(CC0-7)に
   最初から当たっている。接続した瞬間に鳴るのが要件：
   「まず画面のボタンを押す」を前提にすると、MIDI機器を顔にした意味が無い。 */
export const DEFAULT_MAP = {
  '1:16':'gSize',  '1:17':'gDens',  '1:18':'gPitch', '1:19':'gSpread',
  '1:20':'gPos',   '1:21':'ecTime', '1:22':'ecFb',   '1:23':'ecMix',
  '1:0':'gGain',   '1:1':'gSend',   '1:2':'ecTone',  '1:3':'ecWow',
  '1:7':'master',
  /* 他機種のよくある割り当ても拾っておく */
  '1:74':'gSize',  '1:71':'ecFb'
};
