'use strict';

// 自動整列の計算（electron非依存）。矩形はすべて表示領域に対する比率(0-1)。

const CHAT_MAX_WIDTH = 280;
const CHAT_WIDTH_RATIO = 0.28;

/** タイル幅のうちチャット欄が使う幅（main.js applyTileBoundsFromRect と同じ計算） */
function chatWidthFor(outerW) {
  return Math.min(CHAT_MAX_WIDTH, Math.floor(outerW * CHAT_WIDTH_RATIO));
}

/** 映像の幅が streamW になるタイル全体の幅（chatWidthFor の逆算） */
function outerWidthFor(streamW, hasChat) {
  if (!hasChat) return streamW;
  const byRatio = streamW / (1 - CHAT_WIDTH_RATIO);
  return byRatio * CHAT_WIDTH_RATIO <= CHAT_MAX_WIDTH ? byRatio : streamW + CHAT_MAX_WIDTH;
}

/**
 * 映像が16:9ぴったり（黒帯なし）になる大きさでタイルを敷き詰める。
 * 列数ごとに「全タイル共通の映像サイズ」の最大値を求め、一番大きくなる列数を採用する。
 * 余った余白はタイルの間ではなく外側に寄せて中央揃えにする。
 * @param {boolean[]} hasChat タイルごとのチャット表示の有無（並び順）
 * @returns {{x,y,w,h}[]}
 */
function computeFittedRects(hasChat, { width, height, infoBarHeight = 0, minTileWidth = 0, minTileHeight = 0 }) {
  // タイルには最小サイズがあるため、それを含めて計算する（後から広げられると重なるため）
  const tileWidth = (streamW, chat) => Math.max(minTileWidth, outerWidthFor(streamW, chat));
  const count = hasChat.length;
  if (!count || width <= 0 || height <= 0) return [];
  let best = null;
  for (let cols = 1; cols <= count; cols++) {
    const rows = [];
    for (let i = 0; i < count; i += cols) rows.push(hasChat.slice(i, i + cols));
    const maxByHeight = ((height / rows.length - infoBarHeight) * 16) / 9;
    if (maxByHeight <= 0 || height / rows.length < minTileHeight) continue;
    // 横幅に収まる映像幅を二分探索する
    let lo = 0;
    let hi = Math.min(maxByHeight, width);
    for (let n = 0; n < 40; n++) {
      const mid = (lo + hi) / 2;
      const fits = rows.every((row) => row.reduce((sum, chat) => sum + tileWidth(mid, chat), 0) <= width);
      if (fits) lo = mid;
      else hi = mid;
    }
    if (lo > 0 && (!best || lo > best.streamW + 0.5)) best = { streamW: lo, rows };
  }
  if (!best) return [];

  const streamW = Math.floor(best.streamW);
  const rowH = Math.max(minTileHeight, Math.round((streamW * 9) / 16) + infoBarHeight);
  const top = Math.max(0, Math.floor((height - rowH * best.rows.length) / 2));
  const rects = [];
  best.rows.forEach((row, r) => {
    const widths = row.map((chat) => Math.floor(tileWidth(streamW, chat)));
    let x = Math.max(0, Math.floor((width - widths.reduce((a, b) => a + b, 0)) / 2));
    widths.forEach((w) => {
      rects.push({ x: x / width, y: (top + r * rowH) / height, w: w / width, h: rowH / height });
      x += w;
    });
  });
  return rects;
}

function isValidRect(r) {
  return !!r && ['x', 'y', 'w', 'h'].every((k) => Number.isFinite(r[k])) && r.w > 0 && r.h > 0;
}

/**
 * 保存した配置を今開いている配信へ割り当てる。同じ配信名があればその場所、残りは空いた場所へ
 * 左上から順に割り当てる。保存数より配信が多い分は null（呼び出し側で現状維持）。
 * @param {string[]} channels 今開いている配信（並び順）
 * @param {{channel:string, rect:object}[]} items 保存した配置
 */
function assignSavedRects(channels, items) {
  const rest = (items || []).filter((item) => item && isValidRect(item.rect));
  const result = channels.map((channel) => {
    const i = rest.findIndex((item) => item.channel === channel);
    return i === -1 ? null : rest.splice(i, 1)[0];
  });
  rest.sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
  return result.map((item) => item || rest.shift() || null);
}

module.exports = { computeFittedRects, assignSavedRects, chatWidthFor, outerWidthFor };
