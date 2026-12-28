'use strict';

// Drops/報酬ページを非表示ウィンドウで開き、進捗を読み取って受け取りボタンを押す（非公式のDOM操作。
// 各サイトのUI変更で効かなくなる可能性がある）。

const { BrowserWindow } = require('electron');

const PAGES = {
  twitch: 'https://www.twitch.tv/drops/inventory',
  kick: 'https://kick.com/drops/inventory',
};

// ボタンの表示文字が完全一致するものだけを押す（購入など別の操作を誤って押さないため）
const CLAIM_LABELS = {
  twitch: ['今すぐ受け取る', '受け取る', 'Claim Now', 'Claim'],
  kick: ['Claim', 'Claim Reward', '受け取る', '今すぐ受け取る'],
};

function scanScript(platform, click) {
  return `(function () {
    var labels = ${JSON.stringify(CLAIM_LABELS[platform].map((l) => l.toLowerCase()))};
    var buttons = Array.from(document.querySelectorAll('button')).filter(function (b) {
      return !b.disabled && labels.indexOf((b.innerText || '').trim().toLowerCase()) !== -1;
    });
    ${click ? 'if (buttons.length) buttons[0].click();' : ''}
    var progress = Array.from(document.querySelectorAll('[role="progressbar"][aria-valuenow]')).map(function (el) {
      var box = el.parentElement;
      for (var i = 0; i < 3 && box && box.parentElement && (box.innerText || '').trim().length < 8; i++) box = box.parentElement;
      return {
        label: ((box && box.innerText) || '').split('\\n').map(function (t) { return t.trim(); }).filter(Boolean).slice(0, 2).join(' / ').slice(0, 80),
        now: Number(el.getAttribute('aria-valuenow')),
        max: Number(el.getAttribute('aria-valuemax')) || 100
      };
    });
    var loggedOut = !!document.querySelector('[data-a-target="login-button"], [data-testid="login"]');
    return { buttons: buttons.length, progress: progress, loggedOut: loggedOut };
  })()`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TOTAL_LIMIT_MS = 180000;
const openWindows = new Set();

/** アプリ終了時に呼ぶ（非表示ウィンドウが残るとアプリが終了できないため） */
function closeDropsClaimWindows() {
  openWindows.forEach((win) => {
    if (!win.isDestroyed()) win.destroy();
  });
  openWindows.clear();
}

/** @returns {Promise<{ok:boolean, claimed:number, progress:object[], loggedOut:boolean, error?:string}>} */
async function claimDrops(platform, partition) {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 900,
    webPreferences: { contextIsolation: true, sandbox: true, partition, backgroundThrottling: false },
  });
  win.webContents.setAudioMuted(true);
  openWindows.add(win);
  let limitTimer = null;
  const work = async () => {
    await Promise.race([
      win.loadURL(PAGES[platform]),
      sleep(30000).then(() => {
        throw new Error('ページの読み込みが時間内に終わりませんでした');
      }),
    ]);
    // 中身はページ読み込み後に非同期で描画されるため、現れるまで待つ
    let state = null;
    for (let i = 0; i < 20; i++) {
      await sleep(1000);
      state = await win.webContents.executeJavaScript(scanScript(platform, false));
      if (state.loggedOut || state.buttons || (state.progress.length && i >= 4)) break;
    }
    let claimed = 0;
    // 1個ずつ押して反映を待つ（押すと一覧が作り直されるため）
    while (!state.loggedOut && state.buttons > 0 && claimed < 30) {
      await win.webContents.executeJavaScript(scanScript(platform, true));
      await sleep(2500);
      const next = await win.webContents.executeJavaScript(scanScript(platform, false));
      if (next.buttons >= state.buttons) {
        state = next;
        break; // 押しても減らない場合は受け取れていない
      }
      claimed += state.buttons - next.buttons;
      state = next;
    }
    return { ok: true, claimed, progress: state.progress, loggedOut: state.loggedOut, remaining: state.buttons };
  };
  try {
    // ページが固まっても必ず終わるように、全体に時間制限を付ける
    const limit = new Promise((_resolve, reject) => {
      limitTimer = setTimeout(() => reject(new Error('確認が時間内に終わりませんでした')), TOTAL_LIMIT_MS);
    });
    return await Promise.race([work(), limit]);
  } catch (err) {
    return { ok: false, claimed: 0, progress: [], loggedOut: false, remaining: 0, error: String(err.message || err) };
  } finally {
    clearTimeout(limitTimer);
    openWindows.delete(win);
    if (!win.isDestroyed()) win.destroy();
  }
}

module.exports = { claimDrops, closeDropsClaimWindows };
