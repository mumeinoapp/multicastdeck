'use strict';

// コメント流し用の透明ウィンドウ。配信タイル(BrowserView)は常にHTMLより前面に描画されるため、
// メインウィンドウの上に重なる「クリックを素通しする透明な子ウィンドウ」に描く。

const path = require('path');
const { BrowserWindow } = require('electron');

/**
 * @param {object} deps
 * @param {() => BrowserWindow} deps.getMainWindow
 * @param {() => ({bounds, regions}|null)} deps.getLayout 表示すべきでない時はnull。
 *   bounds=画面座標の矩形、regions={ [channel]: ウィンドウ内の矩形 }
 * @param {() => object} deps.getConfig
 */
function createCommentFlowWindow({ getMainWindow, getLayout, getConfig }) {
  let win = null;
  let ready = false;
  let syncTimer = null;

  function ensure() {
    if (win && !win.isDestroyed()) return win;
    const parent = getMainWindow();
    ready = false;
    win = new BrowserWindow({
      parent,
      show: false,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      roundedCorners: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, 'renderer', 'comment-flow', 'comment-flow-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    win.setIgnoreMouseEvents(true);
    win.loadFile(path.join(__dirname, 'renderer', 'comment-flow', 'index.html'));
    const created = win;
    created.webContents.once('did-finish-load', () => {
      if (win !== created || created.isDestroyed()) return;
      ready = true;
      sync();
    });
    created.on('closed', () => {
      if (win === created) win = null;
    });
    return win;
  }

  function destroy() {
    if (win && !win.isDestroyed()) win.destroy();
    win = null;
    ready = false;
  }

  /** 位置・大きさ・表示状態をメインウィンドウに合わせる */
  function sync() {
    const config = getConfig();
    if (!config.enabled) {
      destroy();
      return;
    }
    const main = getMainWindow();
    if (!main || main.isDestroyed()) return;
    const layout = main.isVisible() && !main.isMinimized() ? getLayout() : null;
    if (!layout) {
      if (win && !win.isDestroyed() && win.isVisible()) {
        win.hide();
        win.webContents.send('comment-flow:clear');
      }
      return;
    }
    const target = ensure();
    if (!ready) return;
    target.setBounds(layout.bounds);
    target.webContents.send('comment-flow:layout', { regions: layout.regions, config });
    if (!target.isVisible()) target.showInactive();
  }

  /** ドラッグ中などに何度も呼ばれるため、まとめて1回だけ反映する */
  function scheduleSync() {
    if (syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      sync();
    }, 30);
  }

  function push(comment) {
    if (!getConfig().enabled) return;
    if (!win || win.isDestroyed()) sync();
    if (win && !win.isDestroyed() && ready && win.isVisible()) win.webContents.send('comment-flow:comment', comment);
  }

  return { sync, scheduleSync, push, destroy };
}

module.exports = { createCommentFlowWindow };
