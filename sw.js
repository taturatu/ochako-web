// おちゃこAI Web版 サービスワーカー
// 方針：
// - 殻ドキュメント（index.html / worker.js / vocab.json / モデル版数JSON / ナビゲーション）は network-first。
//   オンライン時は常に最新を取得してキャッシュを更新し、オフライン時のみキャッシュを使う。
// - CDN の ONNX Runtime 一式（バージョン固定URL）は cache-first。
// - ナビゲーション応答に COOP/COEP ヘッダを付与し、crossOriginIsolated を有効化する
//   （SharedArrayBuffer が使えるようになり、WASM の実マルチスレッドが効く。いわゆる coi-serviceworker 方式）
// - モデル本体はページ側の「ブラウザに保存」が担当（キャッシュ名 ochako-model-v1、ここでは触らない）。
//
// v6 での修正（2026-11-13、無限準備の原因切り分けを受けて）：
// - インストール時の事前キャッシュは「全URL一括（addAll）」をやめ、URLごとのベストエフォート方式に変更。
//   addAll は1件でも失敗すると全体が失敗して SW が永遠に有効化されない。実測では .wasm 応答の
//   cache.put が "Cache.put() encountered a network error" で落ちる環境があり、その場合に
//   「古いSW＋古いページ」に固定されて新しい修正が一切届かなくなるのが無限準備の温床だった。
// - 新バージョンは待機させず即時有効化（skipWaiting）する。古い版で固まった端末を次回訪問で救済するため。
//   ページ側の「更新する」ボタン方式は廃止（メッセージ自体は互換のため残す）。
// v9（2026-11-13）：v5.13（窓のブロック単位パージ＋NG巻き戻し上限2回・頭文字一括マスク）を届けるための版上げ。
// v10（2026-11-14）：v5.14（初期化ウォッチドッグのタイマー解除漏れで起動済みワーカーが75秒後に終了させられ、
//   postMessage の null エラーで使えなくなる不具合の修正）を届けるための版上げ。
// v12（2026-11-16）：設定パネルの温度ラベルを「温度（返しのばらつき）」に変更した版を届けるための版上げ。
// v13（2026-11-24）：モデルを v5（step 279,680）へ差し替え。ヘッダ表記と軽量版のサイズ定数（従来値が実ファイルと不一致で軽量版が読み込みエラーになっていた）を実ファイルに合わせて修正した版を届けるための版上げ。
// v15（2026-12-21）：画像生成（自作DDPM・imgworker.js）を追加。imgworker.js を殻リソースに加え、
// COEP ヘッダ付きで配信されるようにする（crossOriginIsolated なページではヘッダなしの Worker は起動できないため）。
// v16（2026-12-21）：画像生成のステップ数に 100／140／160／200 のプリセットと数値入力（1〜1000）を追加した版を届けるための版上げ。
// v17（2026-12-21）：「深く考える」モード追加、UI絵文字のSVGアイコン化、但し書き文言の削除、ランディング／チャットUIのデザイン刷新を届けるための版上げ。
// v18（2026-12-21）：モデル未準備でも送信ボタンを押せるようにし、押すと自動でモデル準備を開始して完了後にそのまま送信する版を届けるための版上げ。
// v19（2026-12-21）：計算と現在日時をサイト側で正確に処理する版を届けるための版上げ（計算は記号式・日本語式ともコードで計算し、日時の質問には端末の現在日時で回答。あわせて生成時の文脈へ現在日時を渡す）。
// v21（2026-12-21）：計算判定の前処理を強化し、読点・句点・桁区切りカンマ等の揺れ（例「83258たす、3121」）を取りこぼさない版を届けるための版上げ。
// v22（2026-12-21）：画像生成に「言葉で指定」を追加した版を届けるための版上げ（29クラスの言い換え辞書でもの特定、色・大きさは生成後処理で反映、拾えた条件を表示）。
// v25（2026-12-21）：言葉指定の「大きさ」が風景（家など）で効かなかった問題の修正を届けるための版上げ（被写体が全画面に広がる画像は中心ズーム／全体縮小＋縁延長に切り替え、単品は目標占有率を大きく0.97・小さく0.36へ強化）。
// v26（2026-12-21）：画像生成に解像度「きれい（128×128）」を追加した版を届けるための版上げ（従来29種類のみ対応・時間は約2倍、imgworker.js が res でモデルを切り替え）。
// v27（2026-12-21）：画像生成の種類を 29→43 へ拡張した版を届けるための版上げ（どうぶつ+6: ぞう／パンダ／とら／ペンギン／きりん／らいおん、くだもの+4: もも／さくらんぼ／パイナップル／メロン、のりもの+4: バス／トラック／ロケット／ヘリコプター。言葉指定の辞書にも追加）。
// v28（2026-12-21）：画像生成の種類を 43→52 へ拡張した版を届けるための版上げ（ふうけい+3: 雪景色／砂漠／街、たべもの・キャラ+6: ハンバーガー／すし／パン／ドーナツ／おばけ／サンタ。言葉指定の辞書にも追加）。
// v29（2026-12-21）：どうぶつを 11→26種へ全面拡張した版を届けるための版上げ（+15: くま／しか／きつね／たぬき／さる／ぶた／うし／うま／ひつじ／やぎ／にわとり／あひる／かえる／かめ／ちょう。全67種類。言葉指定の辞書にも追加）。
// v30（2026-12-24）：生成設定のデフォルトを一番堅実な値（温度0.01・top_k 5・最大80トークン・通常モード）にした版を届けるための版上げ。
// v31（2026-12-24）：堅実デフォルトを保存済み設定にも自動反映する版（設定バージョン移行）を届けるための版上げ。
// v32（2026-12-24）：設定バージョン3へ上げ、生成に効く全項目（ペナルティ含む）を堅実値へ再移行する版を届けるための版上げ。
const SHELL_CACHE = "ochako-shell-v33";
const DOC_URLS = ["./", "./index.html", "./vocab.json", "./worker.js", "./imgworker.js", "./model-version.json", "./favicon.svg",
  "./icons/lock.svg", "./icons/chip.svg", "./icons/bolt.svg", "./icons/offline.svg", "./icons/sliders.svg", "./icons/chat.svg",
  "./icons/image.svg", "./icons/search.svg", "./icons/gear.svg", "./icons/user.svg", "./icons/home.svg", "./icons/logout.svg",
  "./icons/key.svg", "./icons/target.svg", "./icons/copy.svg", "./icons/pencil.svg", "./icons/trash.svg", "./icons/menu.svg", "./icons/waypoints.svg"];
const CDN_URLS = [
  "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist/ort.min.js",
  "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist/ort-wasm-simd-threaded.wasm",
  "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist/ort-wasm-simd-threaded.mjs",
];

// cache.put は応答のストリーム読み取りで network error になることがある（.wasm で実測）。
// 失敗したら本体を読み切ってから作り直した応答で再試行し、それも失敗したら諦める（ベストエフォート）。
async function cachePutSafe(cache, key, res) {
  try {
    await cache.put(key, res.clone());
    return true;
  } catch (e) {
    try {
      const buf = await res.arrayBuffer();
      const headers = new Headers(res.headers);
      await cache.put(key, new Response(buf, { status: res.status, statusText: res.statusText, headers }));
      return true;
    } catch (e2) {
      return false;
    }
  }
}

async function precacheBestEffort() {
  const cache = await caches.open(SHELL_CACHE);
  for (const u of [...DOC_URLS, ...CDN_URLS]) {
    try {
      const res = await fetch(u);
      if (res && res.ok) await cachePutSafe(cache, u, res);
    } catch (e) {
      // 1件の失敗でインストール全体を落とさない
    }
  }
}

self.addEventListener("install", (e) => {
  e.waitUntil(precacheBestEffort().then(() => self.skipWaiting()));
});

self.addEventListener("message", (e) => {
  if (e.data === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("ochako-shell-") && k !== SHELL_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isDocRequest(request, url) {
  if (request.mode === "navigate") return true;
  const scope = self.registration.scope;
  return DOC_URLS.some((u) => url === new URL(u, scope).href);
}

// crossOriginIsolated 用ヘッダを付けた応答を作る
function withIsolationHeaders(res) {
  const headers = new Headers(res.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "credentialless");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

self.addEventListener("fetch", (e) => {
  const url = e.request.url;
  if (CDN_URLS.includes(url)) {
    e.respondWith(
      caches.match(e.request).then((hit) => {
        if (hit) return hit;
        return fetch(e.request).then((res) => {
          // 初回取得時にベストエフォートでキャッシュ（失敗しても応答は返す）
          if (res && res.ok) {
            const clone = res.clone();
            caches.open(SHELL_CACHE).then((c) => cachePutSafe(c, e.request, clone)).catch(() => {});
          }
          return res;
        });
      })
    );
    return;
  }
  if (isDocRequest(e.request, url)) {
    e.respondWith(
      fetch(e.request)
        .then((res) => {
          const clone = res.clone();
          caches.open(SHELL_CACHE).then((c) => cachePutSafe(c, e.request, clone)).catch(() => {});
          // 分離ヘッダはナビゲーションだけでなく worker.js 等の殻リソース全てに付ける。
          // crossOriginIsolated なページでは、COEP ヘッダのない Worker スクリプトは
          // 起動できず「準備しています」のまま固まる（2026-11-13 実測で原因特定）。
          // 304 応答は本体がなくヘッダ付け替えができないためそのまま返す。
          return res.status === 304 ? res : withIsolationHeaders(res);
        })
        .catch(async () => {
          const hit = await caches.match(e.request, { ignoreSearch: true });
          if (!hit) throw new Error("offline and not cached");
          return withIsolationHeaders(hit);
        })
    );
    return;
  }
  // モデルやその他は通常どおり
});
