'use strict';

// 右から左へコメントを流す。どのコメントも同じ秒数で画面を横切る（長いコメントほど速い）。

const MAX_ON_SCREEN = 150;
const stage = document.getElementById('stage');
let config = { mode: 'tile', area: 1, duration: 6, size: 28, opacity: 100 };
let tileRegions = {};
const regions = new Map(); // key -> { el, lanes: [{ startedAt, width, speed, endsAt }] }

function regionRect(channel) {
  if (config.mode === 'all') return { key: '*', x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
  const r = tileRegions[channel];
  return r ? { key: channel, ...r } : null;
}

function placeRegion(el, rect) {
  el.style.left = `${rect.x}px`;
  el.style.top = `${rect.y}px`;
  el.style.width = `${rect.width}px`;
  el.style.height = `${rect.height}px`;
}

function regionFor(rect) {
  let region = regions.get(rect.key);
  if (!region) {
    const el = document.createElement('div');
    el.className = 'region';
    stage.appendChild(el);
    region = { el, lanes: [] };
    regions.set(rect.key, region);
  }
  placeRegion(region.el, rect);
  return region;
}

/**
 * 先行コメントに重ならないレーンを上から探す。条件は「先行の後端が右端から出きっている」かつ
 * 「自分が左端に届くまでに先行が画面から消えている」。空きが無ければ一番早く空くレーンに重ねる。
 */
function pickLane(region, laneCount, regionWidth, width, now) {
  const speed = (regionWidth + width) / (config.duration * 1000);
  let fallback = 0;
  let fallbackEnd = Infinity;
  for (let i = 0; i < laneCount; i++) {
    const prev = region.lanes[i];
    if (!prev || (now >= prev.startedAt + prev.width / prev.speed && now + regionWidth / speed >= prev.endsAt)) {
      return i;
    }
    if (prev.endsAt < fallbackEnd) {
      fallbackEnd = prev.endsAt;
      fallback = i;
    }
  }
  return fallback;
}

function addComment({ channel, iconUrl, html }) {
  const rect = regionRect(channel);
  if (!rect || rect.width < 50 || rect.height < 20) return;
  if (stage.querySelectorAll('.comment').length >= MAX_ON_SCREEN) return;
  const region = regionFor(rect);

  const item = document.createElement('div');
  item.className = 'comment';
  item.style.fontSize = `${config.size}px`;
  item.style.opacity = String(config.opacity / 100);
  const icon = document.createElement('img');
  icon.className = 'icon';
  icon.alt = '';
  icon.src = iconUrl;
  const body = document.createElement('span');
  body.innerHTML = html; // メインウィンドウ側でエスケープ済み（buildChatMessageHtml）
  item.append(icon, body);
  item.style.visibility = 'hidden';
  region.el.appendChild(item);

  const width = item.offsetWidth;
  const laneHeight = Math.ceil(config.size * 1.35);
  const laneCount = Math.max(1, Math.floor((rect.height * config.area) / laneHeight));
  const now = performance.now();
  const lane = pickLane(region, laneCount, rect.width, width, now);
  const durationMs = config.duration * 1000;
  region.lanes[lane] = { startedAt: now, width, speed: (rect.width + width) / durationMs, endsAt: now + durationMs };

  item.style.top = `${lane * laneHeight}px`;
  item.style.visibility = '';
  item.animate([{ transform: `translateX(${rect.width}px)` }, { transform: `translateX(${-width}px)` }], {
    duration: durationMs,
    easing: 'linear',
    fill: 'forwards',
  }).onfinish = () => item.remove();
}

function clearAll() {
  regions.clear();
  stage.innerHTML = '';
}

window.flowApi.onLayout((payload) => {
  if (payload.config.mode !== config.mode) clearAll();
  config = payload.config;
  tileRegions = payload.regions || {};
  regions.forEach((region, key) => {
    const rect = regionRect(key);
    if (rect) {
      placeRegion(region.el, rect);
    } else {
      region.el.remove();
      regions.delete(key);
    }
  });
});
window.flowApi.onComment(addComment);
window.flowApi.onClear(clearAll);
