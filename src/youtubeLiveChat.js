'use strict';

/**
 * YouTubeライブチャットの取り込み（全タブ統合・コメント流し用）。
 *
 * 旧方式（非表示のBrowserViewで live_chat ページを開いてDOMを監視）は、画面に出ていないページの
 * 描画をChromium/YouTube側が間引くため更新が途切れ途切れになり、さらに既定の「上位のチャット」
 * 表示ではコメント自体が間引かれていた。そこで、live_chatページが内部で使っている
 * youtubei/v1/live_chat/get_live_chat を直接ポーリングする方式に置き換えた（APIキー取得・
 * ログイン不要、非公式のためYouTube側の仕様変更で動かなくなる可能性がある）。
 * electronに依存しないので node 単体でも動作確認できる。
 */

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const PAGE_HEADERS = {
  'User-Agent': USER_AGENT,
  'Accept-Language': 'ja,en;q=0.8',
  // EU圏などで出る同意画面を避ける
  Cookie: 'SOCS=CAI',
};

// サーバー側の指示(timeoutMs)は通常10秒前後で、そのまま従うとコメントがまとまって届き
// 「途切れ途切れ」に見えるため、上限を短くする
const MAX_POLL_MS = 2000;
const MIN_POLL_MS = 800;
const RETRY_MS = 5000;
const ENDED_RETRY_MS = 30000;
const SEEN_LIMIT = 2000;

/** HTML内の `marker = {...}` のJSONを、括弧の対応を数えて取り出す */
function extractJsonAfter(html, marker) {
  const at = html.indexOf(marker);
  if (at === -1) return null;
  const start = html.indexOf('{', at + marker.length);
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < html.length; i++) {
    const c = html[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch (_) {
          return null;
        }
      }
    }
  }
  return null;
}

function continuationOf(list) {
  const first = (list && list[0]) || {};
  const data = first.invalidationContinuationData || first.timedContinuationData || first.reloadContinuationData;
  return data ? { continuation: data.continuation, timeoutMs: data.timeoutMs || null } : null;
}

/** live_chatページのHTMLから、APIキー・クライアントバージョン・最初の継続トークンを取り出す */
function parseChatPage(html) {
  const apiKey = (html.match(/"INNERTUBE_API_KEY":"([^"]+)"/) || [])[1];
  const clientVersion = (html.match(/"INNERTUBE_CONTEXT_CLIENT_VERSION":"([^"]+)"/) || [])[1];
  const data = extractJsonAfter(html, 'window["ytInitialData"]') || extractJsonAfter(html, 'var ytInitialData');
  const renderer = data && data.contents && data.contents.liveChatRenderer;
  if (!apiKey || !clientVersion || !renderer) return null;
  // 2番目の項目が「チャット」（全件）。1番目の「上位のチャット」はコメントが間引かれる
  const items =
    renderer.header &&
    renderer.header.liveChatHeaderRenderer &&
    renderer.header.liveChatHeaderRenderer.viewSelector &&
    renderer.header.liveChatHeaderRenderer.viewSelector.sortFilterSubMenuRenderer &&
    renderer.header.liveChatHeaderRenderer.viewSelector.sortFilterSubMenuRenderer.subMenuItems;
  const all = items && items[1] && items[1].continuation && items[1].continuation.reloadContinuationData;
  const fallback = continuationOf(renderer.continuations);
  const continuation = (all && all.continuation) || (fallback && fallback.continuation);
  return continuation ? { apiKey, clientVersion, continuation } : null;
}

/** message.runs（文字列と絵文字の混在）を、表示用の parts 配列と素の文字列にする */
function parseRuns(runs) {
  const parts = [];
  let text = '';
  (runs || []).forEach((run) => {
    if (typeof run.text === 'string') {
      parts.push({ text: run.text });
      text += run.text;
      return;
    }
    const emoji = run.emoji;
    if (!emoji) return;
    const shortcut = (emoji.shortcuts && emoji.shortcuts[0]) || emoji.emojiId || '';
    const thumbs = (emoji.image && emoji.image.thumbnails) || [];
    if (emoji.isCustomEmoji && thumbs.length) {
      parts.push({ img: thumbs[thumbs.length - 1].url, alt: shortcut });
      text += shortcut;
    } else {
      // 通常の絵文字は emojiId が文字そのもの
      const char = emoji.emojiId || shortcut;
      parts.push({ text: char });
      text += char;
    }
  });
  return { parts, text };
}

function parseAction(action) {
  const item = action && action.addChatItemAction && action.addChatItemAction.item;
  if (!item) return null;
  const r = item.liveChatTextMessageRenderer || item.liveChatPaidMessageRenderer;
  if (!r) return null;
  const username = (r.authorName && r.authorName.simpleText) || '';
  const { parts, text } = parseRuns(r.message && r.message.runs);
  const amount = r.purchaseAmountText && r.purchaseAmountText.simpleText;
  if (amount) parts.unshift({ text: `[${amount}] ` });
  if (!username || (!text && !amount)) return null;
  return { id: r.id, username, message: amount ? `[${amount}] ${text}` : text, parts };
}

/**
 * 1配信分の取り込みを開始する。戻り値の stop() で終了。
 * onMessage({ username, message, parts }) はコメント1件ごとに呼ぶ。
 */
function watchLiveChat(videoId, { onMessage, onError = () => {}, fetchImpl = fetch } = {}) {
  let stopped = false;
  let timer = null;
  let spreadTimers = [];
  const seen = new Set();
  let session = null;
  let firstBatch = true;
  let failures = 0;

  const schedule = (fn, ms) => {
    if (stopped) return;
    timer = setTimeout(fn, ms);
  };

  async function init() {
    try {
      const res = await fetchImpl(`https://www.youtube.com/live_chat?v=${encodeURIComponent(videoId)}&is_popout=1`, {
        headers: PAGE_HEADERS,
        signal: AbortSignal.timeout(15000),
      });
      const parsed = parseChatPage(await res.text());
      if (stopped) return;
      if (!parsed) {
        // 配信前・配信終了・チャット無効など。時間を置いて取り直す
        schedule(init, ENDED_RETRY_MS);
        return;
      }
      session = parsed;
      firstBatch = true;
      poll();
    } catch (err) {
      onError(err);
      schedule(init, RETRY_MS);
    }
  }

  async function poll() {
    if (stopped) return;
    try {
      const res = await fetchImpl(
        `https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?prettyPrint=false&key=${session.apiKey}`,
        {
          method: 'POST',
          headers: { ...PAGE_HEADERS, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            context: { client: { clientName: 'WEB', clientVersion: session.clientVersion, hl: 'ja' } },
            continuation: session.continuation,
          }),
          signal: AbortSignal.timeout(15000),
        }
      );
      if (!res.ok) throw new Error(`get_live_chat HTTP ${res.status}`);
      const body = await res.json();
      if (stopped) return;
      const chat = body.continuationContents && body.continuationContents.liveChatContinuation;
      const next = chat && continuationOf(chat.continuations);
      if (!next) {
        schedule(init, ENDED_RETRY_MS);
        return;
      }
      failures = 0;
      session.continuation = next.continuation;
      const wait = Math.max(MIN_POLL_MS, Math.min(next.timeoutMs || MAX_POLL_MS, MAX_POLL_MS));
      deliver(chat.actions || [], wait);
      schedule(poll, wait);
    } catch (err) {
      failures += 1;
      onError(err);
      // 続けて失敗する場合はトークンが古いので、ページの取得からやり直す
      schedule(failures >= 3 ? init : poll, RETRY_MS);
    }
  }

  /** 1回の取得分を次の取得までの間に均等に流す（まとめて出すと流れがガタつくため） */
  function deliver(actions, windowMs) {
    let messages = actions.map(parseAction).filter(Boolean);
    messages = messages.filter((m) => {
      if (!m.id) return true;
      if (seen.has(m.id)) return false;
      seen.add(m.id);
      if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value);
      return true;
    });
    // 接続直後は過去分がまとめて返るので、直近の分だけ出す
    if (firstBatch) {
      messages = messages.slice(-10);
      firstBatch = false;
    }
    spreadTimers = [];
    const step = messages.length ? (windowMs * 0.9) / messages.length : 0;
    messages.forEach((m, i) => {
      const send = () => {
        if (!stopped) onMessage({ username: m.username, message: m.message, parts: m.parts });
      };
      if (i === 0) send();
      else spreadTimers.push(setTimeout(send, Math.round(step * i)));
    });
  }

  init();

  return {
    videoId,
    stop() {
      stopped = true;
      clearTimeout(timer);
      spreadTimers.forEach(clearTimeout);
      spreadTimers = [];
    },
  };
}

module.exports = { watchLiveChat, parseChatPage, parseAction };
