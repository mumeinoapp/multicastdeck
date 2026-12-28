'use strict';

/**
 * 配信/チャットの BrowserView に注入するプリロード。
 * BrowserViewは常にHTMLより最前面に描画されるため、タイルのドラッグ移動・
 * 端からのリサイズを実現するには、配信/チャット画面そのものの上で
 * mousedown/mouseup を検知する必要がある。ここで検知した操作はIPCで
 * メインプロセスへ送るだけで、実際の位置計算・BrowserViewのbounds更新は
 * すべてメインプロセス側（main.js の tile-interaction 系関数）で行う。
 *
 * contextIsolation:true / sandbox:true の環境でも、preloadスクリプトは
 * 実DOM（window/document）にイベントリスナーを登録できるため、
 * contextBridgeで何かを公開しなくても入力検知自体は可能。
 *
 * YouTubeは映像が別ドメインのiframeのため、YouTubeの配信ビューだけは
 * nodeIntegrationInSubFramesでiframe内にもこのプリロードを注入する（映像そのものを掴んで
 * 動かす・映像の端を掴んでリサイズするため。映像のiframeはタイル全面を覆っている）。
 */
const { ipcRenderer } = require('electron');

const IS_SUBFRAME = window.top !== window;
// YouTubeの映像iframe（タイル全面を覆うため、その端＝タイルの端）。
// さらに内側のiframeは端の位置が分からないので「移動」だけを扱う。
const IS_PLAYER_FRAME = IS_SUBFRAME && window.parent === window.top;

// タイル端から何pxまでを「リサイズ用の縁」とみなすか（既定値。YouTubeタイルはmain.jsの
// sendEdgeConfig()からedgePxで上書きされる、下記ipcRenderer.on参照）
let EDGE_PX = 10;
// これ以上動くまではドラッグとみなさない（通常のクリックを移動と取り違えないため）
const DRAG_THRESHOLD_PX = 4;

let channelName = null; // 映像より内側のiframeでは届かないことがある（その場合はメインプロセスが送信元から特定する）
let viewTarget = 'stream'; // 'stream' | 'chat'（メインプロセス側がこのBrowserViewを一時的に隠す判断に使う）
// メインプロセスから渡される、このBrowserViewで有効な辺（配信側/チャット側で異なる）
let edges = IS_SUBFRAME
  ? { top: false, bottom: false, left: false, right: false }
  : { top: true, bottom: true, left: true, right: true };
let dragging = false;
let dragMoved = false;
let dragType = 'move';
let dragStart = { x: 0, y: 0 };
let suppressClick = false;
// trueの間は移動ゾーンでも常にmousedownをpreventDefaultする（main.js側からYouTubeタイルにのみ送られる）
let alwaysPreventDefault = false;

/** 配信画面では文字選択・画像ドラッグが起きないようにする（起きるとタイルのドラッグが途切れる） */
function injectNoSelectStyle() {
  if (!document.documentElement) {
    window.addEventListener('DOMContentLoaded', injectNoSelectStyle, { once: true });
    return;
  }
  if (document.getElementById('mcd-no-select')) return;
  const style = document.createElement('style');
  style.id = 'mcd-no-select';
  style.textContent =
    '*{-webkit-user-select:none!important;user-select:none!important;-webkit-user-drag:none!important;}' +
    'input,textarea,[contenteditable="true"],[contenteditable="true"] *{-webkit-user-select:text!important;user-select:text!important;}';
  (document.head || document.documentElement).appendChild(style);
}

if (IS_SUBFRAME) injectNoSelectStyle();

ipcRenderer.on('tile-edge-config', (_event, payload) => {
  if (!payload) return;
  channelName = payload.channel;
  if (payload.target) viewTarget = payload.target;
  // 映像iframeより内側のiframeは端の位置が分からないので、辺は有効にしない
  if (payload.edges && (!IS_SUBFRAME || IS_PLAYER_FRAME)) edges = payload.edges;
  if (typeof payload.edgePx === 'number' && payload.edgePx > 0) EDGE_PX = payload.edgePx;
  alwaysPreventDefault = !!payload.alwaysPreventDefault;
  if (viewTarget === 'stream') injectNoSelectStyle();
});

if (IS_PLAYER_FRAME) ipcRenderer.send('tile-edge-config:request');

function zoneAt(x, y) {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const nearTop = edges.top && y <= EDGE_PX;
  const nearBottom = edges.bottom && y >= h - EDGE_PX;
  const nearLeft = edges.left && x <= EDGE_PX;
  const nearRight = edges.right && x >= w - EDGE_PX;
  let dir = '';
  if (nearTop) dir += 'n';
  if (nearBottom) dir += 's';
  if (nearLeft) dir += 'w';
  if (nearRight) dir += 'e';
  return dir; // 空文字なら「移動」ゾーン
}

function closest(target, selectors) {
  if (!target || typeof target.closest !== 'function') return false;
  return !!target.closest(selectors.join(', '));
}

/**
 * プレイヤーの音量スライダー・シークバー・設定メニュー等、その場所でのドラッグが本来の機能である
 * UI要素を判定する（非公式のヒューリスティック判定。配信サイト側のDOM構造変更で効かなくなる可能性がある）。
 * これらの上でmousedownした場合はタイル移動/リサイズを開始せず、本来の操作に譲る。
 * ボタンは対象外（YouTube埋め込みは映像中央が再生ボタンのため。動かさなければ普通のクリックになる）。
 */
function isNativeControl(target) {
  return closest(target, [
    'input',
    'textarea',
    'select',
    '[contenteditable="true"]',
    '[role="slider"]',
    '[role="menu"]',
    '[role="dialog"]',
    '[role="listbox"]',
    '[class*="volume-slider" i]',
    '[class*="seekbar" i]',
    '[class*="seek-bar" i]',
    '[class*="progress-bar" i]',
    '[data-a-target*="volume" i]',
    '[data-a-target*="seek" i]',
    '[data-a-target*="progress" i]',
    // YouTubeプレイヤーの操作バー・メニュー
    '.ytp-chrome-bottom',
    '.ytp-chrome-top-buttons',
    '.ytp-progress-bar-container',
    '.ytp-volume-panel',
    '.ytp-popup',
    '.ytp-settings-menu',
  ]);
}

function cursorForZone(dir) {
  const map = {
    n: 'ns-resize',
    s: 'ns-resize',
    e: 'ew-resize',
    w: 'ew-resize',
    ne: 'nesw-resize',
    sw: 'nesw-resize',
    nw: 'nwse-resize',
    se: 'nwse-resize',
  };
  return map[dir] || 'move';
}

// プレイヤー内の要素はそれぞれ自分のカーソル指定を持つため、ルート要素のstyleでは上書きできない。
// 縁にいる間だけ、全要素のカーソルを指定するスタイルを入れる。
let cursorStyle = null;
function setPlayerFrameCursor(dir) {
  if (!document.documentElement) return;
  const css = dir ? `*{cursor:${cursorForZone(dir)}!important;}` : '';
  if (!cursorStyle) {
    if (!css) return;
    cursorStyle = document.createElement('style');
    document.documentElement.appendChild(cursorStyle);
  }
  if (cursorStyle.textContent !== css) cursorStyle.textContent = css;
}

if (IS_PLAYER_FRAME) {
  // 映像のiframeは別プロセスで動くため、mousedownをpreventDefaultすると、ポインタがビューの外に
  // 出た後のmousemove/mouseupが届かなくなる（端を外へ広げる操作が効かない）。ポインタを掴んでおく。
  window.addEventListener(
    'pointerdown',
    (e) => {
      if (e.button === 0 && zoneAt(e.clientX, e.clientY)) {
        document.documentElement.setPointerCapture(e.pointerId);
      }
    },
    true
  );
  window.addEventListener(
    'mouseout',
    (e) => {
      if (!e.relatedTarget && !dragging) setPlayerFrameCursor('');
    },
    true
  );
}

// ドラッグ中はメインプロセス側でのタイマーポーリング（setInterval）を使わず、
// 実際のmousemoveイベント（＝OSのマウス移動そのもの）にそのまま同期させて座標をIPC送信する。
// 固定間隔ポーリングだとNode側のタイマー精度・処理負荷でカクつく（ガクガクする）ことがあったための変更。
// 高頻度になりすぎないよう requestAnimationFrame で1フレームに1回だけ送るよう間引く。
let rafPending = false;
let latestPoint = null;

function flushPoint() {
  rafPending = false;
  if (dragging && latestPoint) ipcRenderer.send('tile-interaction:move', latestPoint);
}

window.addEventListener(
  'mousemove',
  (e) => {
    if (dragging) {
      // ボタンを離したことに気づけなかった場合の保険
      if (e.buttons === 0) {
        endDrag();
        return;
      }
      if (!dragMoved) {
        const distance = Math.hypot(e.screenX - dragStart.x, e.screenY - dragStart.y);
        if (dragType === 'move' && distance < DRAG_THRESHOLD_PX) return;
        dragMoved = true;
      }
      latestPoint = { x: e.screenX, y: e.screenY };
      if (!rafPending) {
        rafPending = true;
        requestAnimationFrame(flushPoint);
      }
      return;
    }
    if (!document.documentElement) return;
    const dir = zoneAt(e.clientX, e.clientY);
    if (IS_SUBFRAME) {
      if (IS_PLAYER_FRAME) setPlayerFrameCursor(dir);
      return;
    }
    document.documentElement.style.cursor = dir ? cursorForZone(dir) : '';
  },
  true
);

window.addEventListener(
  'mousedown',
  (e) => {
    suppressClick = false;
    if (e.button !== 0 || (!channelName && !IS_SUBFRAME)) return;
    const dir = zoneAt(e.clientX, e.clientY);
    // 音量スライダー・シークバー等の本来の操作を優先する。ただしYouTubeの映像の端は
    // 縁の代わりなので、操作バーが重なっていてもリサイズを優先する。
    if (!(IS_PLAYER_FRAME && dir) && isNativeControl(e.target)) return;
    // チャット欄は「端（リサイズ用の縁）」以外では移動ドラッグを開始しない。
    // チャット欄はスクロール・クリック操作（メッセージリンク等）が多く、
    // 内部クリックでタイル移動が始まってしまうと通常のチャット操作を阻害するため。
    if (viewTarget === 'chat' && !dir) return;
    dragging = true;
    dragMoved = false;
    dragType = dir ? 'resize' : 'move';
    dragStart = { x: e.screenX, y: e.screenY };
    // ページ内にiframe（別ドキュメント）がある場合、ポインタがiframe上に入った瞬間に
    // このwindowへmousemove/mouseupが届かなくなるため、ドラッグ中だけクリック透過にする。
    document.querySelectorAll('iframe').forEach((f) => {
      f.style.pointerEvents = 'none';
    });
    // 配信画面ではmousedownの既定動作（文字の範囲選択・画像のドラッグ）を止める。
    // クリック自体はpreventDefaultの影響を受けないので、再生/一時停止などの操作は変わらない。
    if (viewTarget === 'stream' || dir || alwaysPreventDefault) e.preventDefault();
    ipcRenderer.send('tile-interaction:start', {
      channel: channelName,
      origin: viewTarget,
      type: dragType,
      dir,
      screenX: e.screenX,
      screenY: e.screenY,
    });
  },
  true
);

function endDrag() {
  if (!dragging) return;
  // 間引き待ちの最後の座標を送ってから終了する
  if (dragMoved && rafPending && latestPoint) ipcRenderer.send('tile-interaction:move', latestPoint);
  dragging = false;
  latestPoint = null;
  if (document.documentElement) document.documentElement.style.cursor = '';
  if (IS_PLAYER_FRAME) setPlayerFrameCursor('');
  document.querySelectorAll('iframe').forEach((f) => {
    f.style.pointerEvents = '';
  });
  ipcRenderer.send('tile-interaction:end');
}

window.addEventListener(
  'mouseup',
  () => {
    // 掴んで動かした直後のclickは、再生/一時停止などに伝えない。
    // YouTubeの映像の端はリサイズ用なので、動かさずに離した場合も伝えない。
    if (dragging && (dragMoved || (IS_PLAYER_FRAME && dragType === 'resize'))) {
      suppressClick = true;
      setTimeout(() => {
        suppressClick = false;
      }, 0);
    }
    endDrag();
  },
  true
);

window.addEventListener(
  'click',
  (e) => {
    if (!suppressClick) return;
    suppressClick = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  },
  true
);

window.addEventListener(
  'selectstart',
  (e) => {
    if (viewTarget !== 'stream' || closest(e.target, ['input', 'textarea', '[contenteditable="true"]'])) return;
    e.preventDefault();
  },
  true
);

window.addEventListener(
  'dragstart',
  (e) => {
    // 配信画面ではネイティブドラッグそのものを止める。チャット側は従来通りドラッグを打ち切る。
    if (viewTarget === 'stream') e.preventDefault();
    else endDrag();
  },
  true
);
