'use strict';

/**
 * Kickのライブチャット取得（非公式の方式）。
 *
 * Kickは配信の仕組み（接続先・認証）を予告なく切り替えるため、アプリから直接は接続せず、
 * Kick公式のチャット画面（popout）を非表示ウィンドウで開き、そのページがWebSocketで受け取った
 * 内容をそのまま読み取る。画面のDOMは読まないので、非表示でも取りこぼさない。
 */

const CHECK_INTERVAL_MS = 15000;
const SILENCE_LIMIT_MS = 150000; // 接続中ならこの間に必ず何か（ping等）が届く
const FIRST_FRAME_LIMIT_MS = 40000;
const SEEN_LIMIT = 500;

/** WebSocketの受信1フレーム分からチャット発言を取り出す（electron非依存） */
function parseKickFrame(payload) {
  const messages = [];
  for (const line of String(payload).split('\n')) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch (_) {
      continue;
    }
    // 現行(Centrifugo)は push.pub.data の中、旧方式(Pusher)はフレーム直下にイベントが入る
    const event = (frame && frame.push && frame.push.pub && frame.push.pub.data) || frame;
    if (!event || event.event !== 'App\\Events\\ChatMessageEvent') continue;
    let data;
    try {
      data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
    } catch (_) {
      continue;
    }
    if (!data || !data.content) continue;
    const sender = data.sender || {};
    messages.push({
      id: data.id || '',
      username: sender.username || sender.slug || '?',
      color: (sender.identity && sender.identity.color) || '',
      message: String(data.content),
    });
  }
  return messages;
}

/** @returns {{ stop: () => void }} */
function watchKickChat(channelName, partition, { onMessage, onError }) {
  const { BrowserWindow } = require('electron');
  const url = `https://kick.com/popout/${encodeURIComponent(channelName)}/chat`;
  const seen = new Set();
  let win = null;
  let stopped = false;
  let openedAt = 0;
  let lastFrameAt = 0;
  let reported = false;

  function close() {
    const old = win;
    win = null;
    if (old && !old.isDestroyed()) old.destroy();
  }

  function handleFrame(payload) {
    lastFrameAt = Date.now();
    parseKickFrame(payload).forEach(({ id, ...message }) => {
      if (id) {
        if (seen.has(id)) return;
        seen.add(id);
        if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value);
      }
      onMessage(message);
    });
  }

  async function open() {
    close();
    openedAt = Date.now();
    lastFrameAt = 0;
    const current = new BrowserWindow({
      show: false,
      skipTaskbar: true,
      width: 420,
      height: 700,
      webPreferences: { contextIsolation: true, sandbox: true, partition, backgroundThrottling: false },
    });
    win = current;
    try {
      const wc = current.webContents;
      wc.setAudioMuted(true);
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      // 通信の読み取りは、ページを1枚読み込んだ後でないと有効にできない
      await wc.loadURL('about:blank');
      wc.debugger.attach('1.3');
      wc.debugger.on('message', (_event, method, params) => {
        if (method === 'Network.webSocketFrameReceived' && win === current) handleFrame(params.response.payloadData);
      });
      await wc.debugger.sendCommand('Network.enable');
      await wc.loadURL(url);
    } catch (err) {
      // 読み込みの失敗は下の定期確認で開き直す（停止・開き直しで破棄した場合は何もしない）
      if (!stopped && win === current) console.error('[kick-chat]', channelName, err.message || err);
    }
  }

  const timer = setInterval(() => {
    if (stopped) return;
    const now = Date.now();
    const silent = lastFrameAt ? now - lastFrameAt > SILENCE_LIMIT_MS : now - openedAt > FIRST_FRAME_LIMIT_MS;
    if (!silent) return;
    if (!lastFrameAt && !reported) {
      reported = true;
      onError(new Error('チャットに接続できませんでした'));
    }
    open();
  }, CHECK_INTERVAL_MS);

  open();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      close();
    },
  };
}

module.exports = { watchKickChat, parseKickFrame };
