'use strict';

// 汎用フローティングドロップダウン基盤（MCD大規模アプデ、2026-08-07新設）のレンダラー側ロジック。
// このBrowserView自体は「見た目を描画するだけ」で、履歴データの取得・フィルタ・保存等の
// 状態管理は引き続きメインウィンドウ側（renderer.js）が持つ。メインウィンドウから
// floating-dropdown:content で描画データを受け取り、行がクリックされたら
// window.floatingApi.notify() でメインウィンドウ側へイベントを中継してもらう
// （こちら側はDBや履歴の状態を一切持たない、意図的にダムな作りにしてある）。

const params = new URLSearchParams(window.location.search);
const panelId = params.get('panel') || '';

if (panelId === 'channel-history') {
  mountChannelHistory();
} else if (panelId === 'app-menu') {
  mountAppMenu();
} else if (panelId === 'volume-mixer') {
  mountVolumeMixer();
}

function mountChannelHistory() {
  const root = document.getElementById('channel-history-root');
  root.classList.remove('hidden');

  window.floatingApi.onContent((payload) => {
    if (!payload || payload.id !== 'channel-history') return;
    renderRows(root, payload.rows || []);
  });
}

function renderRows(root, rows) {
  root.innerHTML = '';
  rows.forEach((value) => {
    const row = document.createElement('div');
    row.className = 'input-history-row';

    const label = document.createElement('span');
    label.className = 'input-history-row-label';
    label.textContent = value;
    label.addEventListener('mousedown', (e) => {
      e.preventDefault();
      window.floatingApi.notify('channel-history', 'select', value);
    });

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'input-history-row-remove';
    removeBtn.textContent = '×';
    removeBtn.title = '履歴から削除';
    removeBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      window.floatingApi.notify('channel-history', 'remove', value);
    });

    row.appendChild(label);
    row.appendChild(removeBtn);
    root.appendChild(row);
  });
}

// 自作メニューバー（ファイル/表示/ヘルプ/バージョン/通知）の小ドロップダウン向け（2026-08-07追加）。
// 実機確認で、これらがposition:absoluteのDOMのままだと配信タイル(BrowserView)の裏に
// 隠れてしまう問題が発覚したため、こちらもfloating-dropdown基盤へ移植した。
// メインウィンドウ側（renderer.js）は「今どのメニューが開いているか」の状態と、対応する
// 既存DOM（#app-menu-bar内の.menu-bar-dropdown、見た目上は配信タイルの裏に隠れたままだが
// レイアウト計算・データソースとしては生きている）から行データを都度読み取ってpushする。
// app-menu余白バグ修正（2026-08-10）: メインウィンドウ側の隠れたDOM(.menu-bar-dropdown、
// style.css基準)から算出したBrowserView矩形は、実際にここで描画する中身(floating-dropdown.css
// 基準、フォントサイズや要素構成が異なる箇所がある)と高さがずれ、ファイル/表示/ヘルプ/
// バージョン/通知の各ドロップダウン下部に余分な空白が生じていた。描画後にroot.scrollHeight
// （実際に必要な高さ）を都度メインプロセスへ報告し、BrowserViewの高さを実寸へ補正してもらう。
// 通知ドロップダウンのみ、意図的に「5件表示してスクロール」の上限(style.cssの
// #notifications-menu-dropdown { max-height: 270px }と対応)を持つため、その場合は報告値を
// 同じ上限でクランプし、既存のスクロールUXを崩さないようにする。
const NOTIFICATIONS_DROPDOWN_MAX_HEIGHT = 270;

function mountAppMenu() {
  const root = document.getElementById('app-menu-root');
  root.classList.remove('hidden');

  window.floatingApi.onContent((payload) => {
    if (!payload || payload.id !== 'app-menu') return;
    root.classList.toggle('wrap-rows', !!payload.wrap);
    renderAppMenuRows(root, payload.rows || []);
    // root.scrollHeightの読み取り自体がレイアウトの再計算を強制するため、renderAppMenuRowsで
    // 組み立てた直後でもタイミングのずれなく正確な高さが取れる（ResizeObserver等は不要）。
    const measuredHeight = payload.wrap
      ? Math.min(root.scrollHeight, NOTIFICATIONS_DROPDOWN_MAX_HEIGHT)
      : root.scrollHeight;
    window.floatingApi.reportContentHeight('app-menu', measuredHeight);
  });
}

function renderAppMenuRows(root, rows) {
  // 通知タブ刷新（2026-08-09）: YouTube通知対象の追加入力欄は、通知の新着受信のたびに
  // notifications:state-changed経由で本関数が再実行されrootが作り直されるため、何も対策しないと
  // 入力途中のテキストが消えてしまう。再構築前に既存入力欄の値・フォーカス有無を退避し、
  // 再構築後に復元する。
  const existingInput = root.querySelector('.youtube-target-add-input');
  const preservedInputValue = existingInput ? existingInput.value : '';
  const preservedInputFocused = existingInput === document.activeElement;

  root.innerHTML = '';
  rows.forEach((row) => {
    if (row.type === 'separator') {
      const sep = document.createElement('div');
      sep.className = 'menu-bar-dropdown-separator';
      root.appendChild(sep);
      return;
    }
    // 通知タブ刷新（2026-08-09）: 通知行はアイコンバッジ+テキストの2要素構成で、クリックすると
    // その配信をメイン画面へ追加する専用の行タイプ。実際にユーザーがクリックするのはこちら側
    // （BrowserViewのコピー）のため、mousedownで'app-menu'パネルへaction通知を送る。
    if (row.type === 'notification') {
      const el = document.createElement('div');
      el.className = 'menu-bar-dropdown-item notification-item';
      if (row.alreadyAdded) el.classList.add('already-added');

      // renderer.js側のnotificationPlatformBadge()と同じ分岐（通知タブ刷新2026-08-09でYouTube追加）。
      const badgeCls = row.platform === 'kick' ? 'kick' : row.platform === 'youtube' ? 'youtube' : 'twitch';
      const glyph = row.platform === 'kick' ? 'K' : row.platform === 'youtube' ? '▶' : '●';
      const badge = document.createElement('span');
      badge.className = `notif-platform-badge ${badgeCls}`;
      badge.textContent = glyph;
      el.appendChild(badge);

      const text = document.createElement('span');
      text.className = 'notif-item-text';
      text.textContent = row.text || row.channel || '';
      el.appendChild(text);

      if (!row.alreadyAdded) {
        el.addEventListener('mousedown', (e) => {
          e.preventDefault();
          window.floatingApi.notify('app-menu', 'action', {
            action: 'add-channel-from-notification',
            channel: row.channel,
            platform: row.platform,
          });
        });
      }
      root.appendChild(el);
      return;
    }
    // 通知タブ刷新（2026-08-09）: YouTube通知対象リストの1件（チャンネル名＋×削除ボタン）。
    if (row.type === 'youtube-target-item') {
      const el = document.createElement('div');
      el.className = 'menu-bar-dropdown-item youtube-target-item';

      const text = document.createElement('span');
      text.className = 'youtube-target-item-text';
      text.textContent = row.label || row.channel || '';
      el.appendChild(text);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'youtube-target-remove-btn';
      removeBtn.textContent = '×';
      removeBtn.title = '通知対象から削除';
      removeBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        window.floatingApi.notify('app-menu', 'youtube-target-remove', { channel: row.channel });
      });
      el.appendChild(removeBtn);

      root.appendChild(el);
      return;
    }
    // 通知タブ刷新（2026-08-09）: YouTube通知対象を追加するための入力欄＋追加ボタン。
    if (row.type === 'youtube-target-add') {
      const el = document.createElement('div');
      el.className = 'menu-bar-dropdown-item youtube-target-add';

      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'youtube-target-add-input';
      input.placeholder = '@ハンドル / チャンネル名';
      // メニュー全体のドラッグ・閉じる判定に巻き込まれないよう伝播を止める。
      input.addEventListener('mousedown', (e) => e.stopPropagation());

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'youtube-target-add-btn';
      addBtn.textContent = '追加';

      const submit = () => {
        const value = input.value.trim();
        if (!value) return;
        window.floatingApi.notify('app-menu', 'youtube-target-add', { channel: value });
        input.value = '';
      };
      addBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        submit();
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') submit();
      });

      el.appendChild(input);
      el.appendChild(addBtn);
      root.appendChild(el);
      return;
    }
    const el = document.createElement('div');
    el.className = 'menu-bar-dropdown-item';
    el.textContent = row.label;
    if (row.type === 'disabled') {
      el.classList.add('disabled');
    } else {
      el.addEventListener('mousedown', (e) => {
        e.preventDefault();
        window.floatingApi.notify('app-menu', 'action', { action: row.action, url: row.url });
      });
    }
    root.appendChild(el);
  });

  // 退避しておいた入力欄の値・フォーカスを復元する（通知タブ刷新2026-08-09）。
  if (preservedInputValue) {
    const newInput = root.querySelector('.youtube-target-add-input');
    if (newInput) {
      newInput.value = preservedInputValue;
      if (preservedInputFocused) newInput.focus();
    }
  }
}

// 音量ミキサー（旧rectOverlayHiding方式から移植、2026-08-07セッション内追加）。
// メインウィンドウ側（renderer.js）がチャンネル一覧・音量値の取得と永続化(setChannelVolume)を
// 担い、こちら側は描画とスライダー/ミュートアイコンのユーザー操作の中継のみを行う。
//
// 注意: スライダードラッグ中は`input`イベントが高頻度で発火する。行データ(rows)のチャンネン
// 集合が前回と変わっていない場合はDOM(input要素含む)を作り直さず値だけ更新することで、
// メインウィンドウ→（notify）→main→（setContent再送）→こちら、という一往復の間に
// ドラッグ中のつまみがカクつく／戻る現象を避ける。ミュートアイコンの見た目切り替えは
// 応答性を優先し、mainへの往復を待たずこちら側でローカルに即時反映する。
let volumeMixerKey = '';

function mountVolumeMixer() {
  const root = document.getElementById('volume-mixer-root');
  root.classList.remove('hidden');

  window.floatingApi.onContent((payload) => {
    if (!payload || payload.id !== 'volume-mixer') return;
    renderVolumeMixer(root, payload);
  });
}

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const tellMixer = (type, value) => window.floatingApi.notify('volume-mixer', type, value);

// タブ「音量」「レイド中」と中身。集合が変わらない間はDOMを作り直さず値だけ更新する
function renderVolumeMixer(root, payload) {
  const tab = payload.tab === 'raid' ? 'raid' : 'volume';
  const rows = payload.rows || [];
  const raid = payload.raid || {};
  const key = JSON.stringify([tab, rows.map((r) => r.name), tab === 'raid' && raid.enabled]);

  if (key !== volumeMixerKey) {
    volumeMixerKey = key;
    root.innerHTML = '';
    const body = make('div', 'mixer-body');
    const tabs = make('div', 'mixer-tabs');
    [['volume', '音量'], ['raid', 'レイド中']].forEach(([id, label]) => {
      const button = make('button', id === tab ? 'on' : '', label);
      button.addEventListener('mousedown', (e) => {
        e.preventDefault();
        tellMixer('tab', id);
      });
      tabs.appendChild(button);
    });
    body.appendChild(tabs);
    if (tab === 'raid') buildRaidPanel(body, raid);
    else {
      body.appendChild(make('div', 'raid-note mixer-ducking', 'レイド中のため下げています'));
      if (rows.length === 0) body.appendChild(make('div', 'volume-mixer-empty', '配信がありません'));
      else rows.forEach((row) => body.appendChild(buildVolumeRow(row)));
    }
    root.appendChild(body);
  }

  if (tab === 'raid') updateRaidPanel(root, raid);
  else {
    const notice = root.querySelector('.mixer-ducking');
    // レイドの開始・終了で実際の音量が変わるので、つまみのフォーカスを外して必ず表示に反映する
    if (notice.classList.contains('hidden') === raid.active) document.activeElement?.blur();
    notice.classList.toggle('hidden', !raid.active);
    const rowEls = root.querySelectorAll('.volume-row');
    rows.forEach((row, index) => {
      if (rowEls[index]) updateVolumeRow(rowEls[index], row);
    });
  }
  window.floatingApi.reportContentHeight('volume-mixer', Math.min(root.querySelector('.mixer-body').offsetHeight + 2, 480));
}

// 名前（上）＋つまみと％（下）の1組
function buildRaidSlider(name, onInput) {
  const row = make('div', 'raid-row');
  const head = make('div', 'raid-row-name', name);
  const line = make('div', 'raid-row-line');
  const slider = make('input');
  slider.type = 'range';
  slider.min = '0';
  slider.max = '100';
  const value = make('span', 'raid-row-value');
  slider.addEventListener('input', () => {
    value.textContent = `${slider.value}%`;
    onInput(Number(slider.value));
  });
  // マウス操作が終わったら、次の更新を受け取れるようにする（キーボード操作ではフォーカスを保つ）
  slider.addEventListener('pointerup', () => slider.blur());
  line.append(slider, value);
  row.append(head, line);
  return row;
}

function setRaidSlider(row, level) {
  const slider = row.querySelector('input');
  if (document.activeElement === slider) return;
  slider.value = String(level);
  row.querySelector('.raid-row-value').textContent = `${level}%`;
}

function buildRaidPanel(body, raid) {
  const toggle = make('label', 'raid-toggle');
  const box = make('input');
  box.type = 'checkbox';
  box.checked = !!raid.enabled;
  box.addEventListener('change', () => tellMixer('raid-enabled', box.checked));
  toggle.append(box, make('span', '', 'レイド中は音量を下げる'));
  body.appendChild(toggle);

  if (!raid.enabled) {
    body.appendChild(make('div', 'raid-note', 'ExfilOverlay（非公式のタルコフPvE支援アプリ）を起動していると、レイドの間だけ配信の音量を下げ、終わったら戻します。'));
    const help = make('button', 'raid-link', 'ExfilOverlayを入手');
    help.addEventListener('click', () => tellMixer('raid-help'));
    body.appendChild(help);
    return;
  }

  body.appendChild(make('div', 'raid-status'));

  const trigger = make('div', 'raid-trigger');
  trigger.appendChild(make('span', '', '下げる時:'));
  [['raid', 'レイド開始'], ['loading', '読み込み開始']].forEach(([id, label]) => {
    const option = make('label');
    const radio = make('input');
    radio.type = 'radio';
    radio.name = 'raid-trigger';
    radio.value = id;
    radio.addEventListener('change', () => tellMixer('raid-trigger', id));
    option.append(radio, make('span', '', label));
    trigger.appendChild(option);
  });
  body.appendChild(trigger);

  const master = buildRaidSlider('すべて', (value) => {
    body.querySelectorAll('.raid-row.channel').forEach((row) => {
      row.querySelector('input').value = String(value);
      row.querySelector('.raid-row-value').textContent = `${value}%`;
    });
    tellMixer('raid-master', value);
  });
  master.classList.add('master');
  body.appendChild(master);

  if ((raid.rows || []).length === 0) body.appendChild(make('div', 'volume-mixer-empty', '配信がありません'));
  (raid.rows || []).forEach((item) => {
    const row = buildRaidSlider(item.name, (value) => tellMixer('raid-level', { name: item.name, value }));
    row.classList.add('channel');
    body.appendChild(row);
  });

  body.appendChild(make('div', 'raid-note', '下げた後の音量です。今の音量の方が小さい配信は上げません。レイド中に「音量」で変えた配信は、この画面のつまみを動かすまで下げ直しません（「音量」で消音を解除した時は、下げた音量に戻ります）。'));
}

function updateRaidPanel(root, raid) {
  if (!raid.enabled) return;
  const status = !raid.connected ? 'ExfilOverlayが見つかりません（起動してください）'
    : raid.active ? '下げています'
    : raid.phase === 'loading' ? 'マップ読み込み中' : '接続中（レイド外）';
  const line = root.querySelector('.raid-status');
  line.textContent = status;
  line.classList.toggle('active', !!raid.active);
  root.querySelectorAll('input[name="raid-trigger"]').forEach((radio) => {
    radio.checked = radio.value === raid.trigger;
  });
  setRaidSlider(root.querySelector('.raid-row.master'), raid.master);
  root.querySelectorAll('.raid-row.channel').forEach((row, index) => {
    if (raid.rows[index]) setRaidSlider(row, raid.rows[index].level);
  });
}

function buildVolumeRow(row) {
  const rowEl = document.createElement('div');
  rowEl.className = 'volume-row';
  rowEl.dataset.name = row.name;

  const icon = document.createElement('span');
  icon.className = 'volume-icon';
  icon.addEventListener('mousedown', (e) => {
    e.preventDefault();
    window.floatingApi.notify('volume-mixer', 'toggle-mute', rowEl.dataset.name);
  });

  const name = document.createElement('span');
  name.className = 'volume-row-name';
  name.textContent = row.name;

  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = '0';
  slider.max = '100';
  slider.addEventListener('input', () => {
    icon.textContent = Number(slider.value) === 0 ? '🔇' : '🔊';
    window.floatingApi.notify('volume-mixer', 'set-volume', {
      name: rowEl.dataset.name,
      value: Number(slider.value),
    });
  });

  // 操作が終わったら、次の更新（レイドで下がった・戻った）を受け取れるようにする
  slider.addEventListener('pointerup', () => slider.blur());

  rowEl.appendChild(icon);
  rowEl.appendChild(name);
  rowEl.appendChild(slider);
  updateVolumeRow(rowEl, row);
  return rowEl;
}

function updateVolumeRow(rowEl, row) {
  const icon = rowEl.querySelector('.volume-icon');
  const slider = rowEl.querySelector('input[type="range"]');
  icon.textContent = row.muted ? '🔇' : '🔊';
  // ユーザーがドラッグ中のスライダーの値をサーバ側の値で上書きしないよう、
  // フォーカスが当たっている（＝操作中の可能性が高い）スライダーへの値の再代入はスキップする
  if (document.activeElement !== slider) {
    slider.value = String(row.volume);
  }
}
