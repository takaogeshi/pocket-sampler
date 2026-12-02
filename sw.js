/* Pocket Sampler — Service Worker
   方針: アプリ本体はキャッシュ優先で即出す（オフラインでも起動する）。
   裏で取り直して次回起動時に新版へ入れ替わる (stale-while-revalidate)。
   録音したサンプルは IndexedDB 側の管轄なのでここでは一切触らない。 */

var VERSION   = 'v5';
var SHELL     = 'ps-shell-' + VERSION;   // アプリ本体
var RUNTIME   = 'ps-run-'   + VERSION;   // フォント等の外部リソース
var FALLBACK  = './index.html';

var PRECACHE = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png'
];

var FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', function(e){
  e.waitUntil(
    caches.open(SHELL).then(function(c){
      // 1件でも失敗したらインストール自体が落ちるので個別に入れる
      return Promise.all(PRECACHE.map(function(u){
        return c.add(new Request(u, {cache: 'reload'})).catch(function(){});
      }));
    }).then(function(){ return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function(e){
  e.waitUntil(
    caches.keys().then(function(keys){
      return Promise.all(keys.map(function(k){
        if(k !== SHELL && k !== RUNTIME && k.indexOf('ps-') === 0) return caches.delete(k);
      }));
    }).then(function(){ return self.clients.claim(); })
  );
});

/* キャッシュを即返しつつ裏で取り直す */
function swr(req, cacheName){
  return caches.open(cacheName).then(function(c){
    return c.match(req).then(function(hit){
      var net = fetch(req).then(function(res){
        // opaque (CORS無し) でも入れておく。オフライン時に役立つ
        if(res && (res.ok || res.type === 'opaque')) c.put(req, res.clone()).catch(function(){});
        return res;
      }).catch(function(){ return null; });
      if(hit) return hit;
      return net.then(function(res){ return res || Response.error(); });
    });
  });
}

self.addEventListener('fetch', function(e){
  var req = e.request;
  if(req.method !== 'GET') return;

  var url;
  try{ url = new URL(req.url) }catch(err){ return }

  // ページ遷移・起動
  // 実在するページ(index.html / check.html 等)はそのURLで解決し、
  // 見つからない時だけ index.html にフォールバックする。
  // ここで常に FALLBACK を返すと、同じスコープの別ページが開けなくなる。
  if(req.mode === 'navigate'){
    e.respondWith(
      swr(req, SHELL).then(function(res){
        if(res && (res.ok || res.type === 'opaque')) return res;
        return caches.match(FALLBACK).then(function(r){ return r || res || Response.error() });
      }).catch(function(){
        return caches.match(FALLBACK).then(function(r){ return r || Response.error() });
      })
    );
    return;
  }

  // 同一オリジンのアプリ資産
  if(url.origin === self.location.origin){
    e.respondWith(swr(req, SHELL));
    return;
  }

  // Google Fonts（オフラインでも表示を崩さないため）
  if(FONT_HOSTS.indexOf(url.hostname) >= 0){
    e.respondWith(swr(req, RUNTIME));
    return;
  }

  // それ以外は素通し
});
