'use strict';

// コメント流しと自動整列のサイドパネル（renderer.js の後に読み込む）。

// ---- コメント流し ----
// チャットの受信は renderer.js（Twitch/Kick）とメインプロセス（YouTube）が行い、流す表示は
// メインプロセスが出す透明ウィンドウ（commentFlowWindow.js）が行う。ここは設定と受け渡しだけ。

const commentFlowBtn = document.getElementById('comment-flow-btn');
const commentFlowPanel = document.getElementById('comment-flow-panel');
const commentFlowCloseBtn = document.getElementById('comment-flow-close-btn');
const commentFlowEnabledInput = document.getElementById('comment-flow-enabled');
const commentFlowChannels = document.getElementById('comment-flow-channels');
const commentFlowModeSelect = document.getElementById('comment-flow-mode');
const commentFlowAreaSelect = document.getElementById('comment-flow-area');
const commentFlowDurationInput = document.getElementById('comment-flow-duration');
const commentFlowSizeInput = document.getElementById('comment-flow-size');
const commentFlowOpacityInput = document.getElementById('comment-flow-opacity');

let commentFlowConfig = null;

function isCommentFlowEnabled() {
  return !!(commentFlowConfig && commentFlowConfig.enabled);
}

function isCommentFlowChannel(channel) {
  const lower = String(channel || '').toLowerCase();
  return !Object.keys(commentFlowConfig.hidden || {}).some((name) => name.toLowerCase() === lower);
}

/** 受信したコメントを、流す対象ならメインプロセスへ渡す（renderer.js の dispatchChatMessage から呼ばれる） */
function pushCommentFlow(payload) {
  if (!isCommentFlowEnabled() || !isCommentFlowChannel(payload.channel)) return;
  // IRC等の発言元は小文字のことがあるため、タイル側の登録名にそろえる
  const lower = String(payload.channel).toLowerCase();
  const channel = currentChannels.find((c) => c.toLowerCase() === lower) || payload.channel;
  window.api.pushComment({
    channel,
    iconUrl: getChannelAvatarUrl(channel) || buildChannelFallbackIconDataUri(channel),
    html: buildChatMessageHtml(payload),
  });
}

function updateCommentFlowValueLabels() {
  document.getElementById('comment-flow-duration-value').textContent = `${commentFlowDurationInput.value}秒`;
  document.getElementById('comment-flow-size-value').textContent = `${commentFlowSizeInput.value}px`;
  document.getElementById('comment-flow-opacity-value').textContent = `${commentFlowOpacityInput.value}%`;
}

async function saveCommentFlowConfig(partial) {
  commentFlowConfig = await window.api.setCommentFlowConfig(partial);
  syncChatSources();
}

async function renderCommentFlowChannels() {
  const channels = await window.api.listChannels();
  commentFlowChannels.innerHTML = '';
  if (!channels.length) {
    commentFlowChannels.innerHTML = '<div class="note">配信を追加するとここで選べます。</div>';
    return;
  }
  channels.forEach((name) => {
    const row = document.createElement('label');
    row.className = 'side-tool-row';
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = isCommentFlowChannel(name);
    check.addEventListener('change', () => {
      const hidden = { ...(commentFlowConfig.hidden || {}) };
      if (check.checked) delete hidden[name];
      else hidden[name] = true;
      saveCommentFlowConfig({ hidden });
    });
    const label = document.createElement('span');
    label.className = 'side-tool-row-name';
    label.textContent = name;
    row.append(check, label);
    commentFlowChannels.appendChild(row);
  });
}

commentFlowBtn.addEventListener('click', async () => {
  if (!commentFlowPanel.classList.contains('hidden')) {
    commentFlowCloseBtn.click();
    return;
  }
  await window.api.openSidePanel('comment-flow', 340);
  commentFlowPanel.classList.remove('hidden');
  commentFlowConfig = await window.api.getCommentFlowConfig();
  commentFlowEnabledInput.checked = commentFlowConfig.enabled;
  commentFlowModeSelect.value = commentFlowConfig.mode;
  commentFlowAreaSelect.value = String(commentFlowConfig.area);
  commentFlowDurationInput.value = commentFlowConfig.duration;
  commentFlowSizeInput.value = commentFlowConfig.size;
  commentFlowOpacityInput.value = commentFlowConfig.opacity;
  updateCommentFlowValueLabels();
  renderCommentFlowChannels();
});

commentFlowCloseBtn.addEventListener('click', async () => {
  commentFlowPanel.classList.add('hidden');
  await window.api.closeSidePanel('comment-flow');
});

commentFlowEnabledInput.addEventListener('change', () => saveCommentFlowConfig({ enabled: commentFlowEnabledInput.checked }));
commentFlowModeSelect.addEventListener('change', () => saveCommentFlowConfig({ mode: commentFlowModeSelect.value }));
commentFlowAreaSelect.addEventListener('change', () => saveCommentFlowConfig({ area: Number(commentFlowAreaSelect.value) }));
[
  [commentFlowDurationInput, 'duration'],
  [commentFlowSizeInput, 'size'],
  [commentFlowOpacityInput, 'opacity'],
].forEach(([input, key]) => {
  input.addEventListener('input', updateCommentFlowValueLabels);
  input.addEventListener('change', () => saveCommentFlowConfig({ [key]: Number(input.value) }));
});

document.getElementById('comment-flow-test-btn').addEventListener('click', () => {
  const channel = currentChannels.find((c) => isCommentFlowChannel(c)) || currentChannels[0] || 'test';
  window.api.pushComment({
    channel,
    iconUrl: getChannelAvatarUrl(channel) || buildChannelFallbackIconDataUri(channel),
    html: escapeHtml('テストコメント：こんにちは！'),
  });
});

window.api.getCommentFlowConfig().then((config) => {
  commentFlowConfig = config;
  syncChatSources();
});

// ---- 自動整列 ----

const arrangePanel = document.getElementById('arrange-panel');
const arrangeCloseBtn = document.getElementById('arrange-close-btn');
const arrangePresetList = document.getElementById('arrange-preset-list');
const arrangePresetName = document.getElementById('arrange-preset-name');
const arrangeStatus = document.getElementById('arrange-status');

function renderArrangePresets(presets) {
  arrangePresetList.innerHTML = '';
  if (!presets.length) {
    arrangePresetList.innerHTML = '<div class="note">まだ保存されていません。</div>';
    return;
  }
  presets.forEach((preset) => {
    const row = document.createElement('div');
    row.className = 'side-tool-row';
    const name = document.createElement('span');
    name.className = 'side-tool-row-name';
    name.textContent = `${preset.name}（${preset.count}枚）`;
    name.title = preset.name;
    const apply = document.createElement('button');
    apply.textContent = '適用';
    apply.addEventListener('click', () => runArrange('preset', preset.name));
    const remove = document.createElement('button');
    remove.textContent = '削除';
    remove.addEventListener('click', async () => renderArrangePresets(await window.api.deleteLayoutPreset(preset.name)));
    row.append(name, apply, remove);
    arrangePresetList.appendChild(row);
  });
}

async function runArrange(kind, name) {
  // パネルを閉じてから並べる（パネル分だけ狭い状態を基準にしないため）
  arrangeCloseBtn.click();
  const result = await window.api.arrangeTiles(kind, name);
  if (result && !result.ok) setStatusBanner(result.error);
  refreshChips();
}

layoutAutoArrangeBtn.addEventListener('click', async () => {
  if (!arrangePanel.classList.contains('hidden')) {
    arrangeCloseBtn.click();
    return;
  }
  await window.api.openSidePanel('arrange', 340);
  arrangePanel.classList.remove('hidden');
  arrangeStatus.textContent = '';
  renderArrangePresets(await window.api.getLayoutPresets());
});

arrangeCloseBtn.addEventListener('click', async () => {
  arrangePanel.classList.add('hidden');
  await window.api.closeSidePanel('arrange');
});

document.getElementById('arrange-fit-btn').addEventListener('click', () => runArrange('fit'));
document.getElementById('arrange-last-btn').addEventListener('click', () => runArrange('last'));
document.getElementById('arrange-grid-btn').addEventListener('click', () => runArrange('grid'));

document.getElementById('arrange-preset-save-btn').addEventListener('click', async () => {
  const result = await window.api.saveLayoutPreset(arrangePresetName.value);
  if (!result.ok) {
    arrangeStatus.textContent = result.error;
    return;
  }
  arrangePresetName.value = '';
  arrangeStatus.textContent = '保存しました';
  renderArrangePresets(result.presets);
});
