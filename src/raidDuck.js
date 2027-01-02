'use strict';

// レイド中の音量ダウン（ExfilOverlay連携）。
// ExfilOverlayが書く合図ファイルを読み、レイドの間だけ配信の音量を下げて、終わったら元に戻す。
// 保存している音量（channelVolumes）は書き換えないので、途中で落ちても再起動すれば元の音量になる。
//
// 方針:
//  - 下げた後の音量は「元の音量」と「設定した音量」の小さい方（上げることはしない）
//  - 元の音量は、下げる直前にプレイヤーから読んだ値（配信サイト側のつまみで変えていた分も含む）。
//    読めないうちは何も送らない。レイド中に（読み込み直して）開いた配信は保存している音量が元
//  - 下げる前から消音の配信と、レイド中にユーザーが音量を変えた配信には、そのレイドの間は触らない

const STALE_MS = 10000; // これより古い合図は「ExfilOverlayが動いていない」とみなす
const RETRIES = 30; // 反映を確かめて送り直す回数（読み込み直後のプレイヤーは命令を受け付けないことがある）
const CONFIRM_TIMES = 3; // 続けてこの回数そろったら、反映されたとみなす
const GIVE_UP_READING = 10; // これだけ読めなければ、保存している音量を元にして下げる
const PHASES = ['none', 'loading', 'raid'];
const DEFAULTS = { enabled: false, trigger: 'raid', master: 30, levels: {} };

const percent = (v) => Math.max(0, Math.min(100, Math.round(Number(v) || 0)));

/** 合図ファイルの中身を読む。書き込み途中などで読めない時は null（直前の値を使い続ける） */
function parseSignal(text) {
  try {
    const s = JSON.parse(text);
    return PHASES.includes(s.phase) && Number.isFinite(s.t) ? { phase: s.phase, t: s.t } : null;
  } catch (_) {
    return null;
  }
}

/** 設定の変更（画面からの操作）を反映した新しい設定を返す */
function patchSettings(settings, patch) {
  const next = { ...DEFAULTS, ...settings, levels: { ...settings?.levels } };
  if (typeof patch?.enabled === 'boolean') next.enabled = patch.enabled;
  if (patch?.trigger === 'raid' || patch?.trigger === 'loading') next.trigger = patch.trigger;
  if (patch?.master !== undefined) {
    // 「すべて」を動かしたら、個別の指定は全部そろえ直す
    next.master = percent(patch.master);
    next.levels = {};
  }
  if (typeof patch?.channel === 'string') next.levels[patch.channel] = percent(patch.level);
  return next;
}

/**
 * @param getSettings 今の設定
 * @param listChannels 開いている配信の名前
 * @param getVolume 保存している音量 (0-100)
 * @param readVolume プレイヤーの今の音量。Promise<number | 'muted' | null(まだ読めない)>
 * @param applyVolume 配信へ音量を送る (channel, volume, { keepMuted })
 * @param onChange 接続やレイドの状態が変わった
 */
function createRaidDuck({ getSettings, listChannels, getVolume, readVolume, applyVolume, onChange }) {
  let last = { phase: 'none', t: 0 };
  let phase = 'none';
  let connected = false;
  let wanted = false; // 下げておくべきか
  let active = false; // 実際に下げている
  let run = 0; // wanted が変わるたびに増やし、古い非同期処理を打ち切る
  let summary = '';
  const base = new Map(); // 下げる直前の音量
  const applied = new Map(); // 下げている間に送った音量
  const confirmed = new Set(); // 送った音量がプレイヤーに反映されたのを確認した配信
  const tries = new Map(); // 反映を確認できるまでの残り回数
  const matched = new Map(); // 続けてそろった回数
  const silent = new Set(); // 下げる前から消音 → 触らない
  const manual = new Set(); // レイド中にユーザーが変えた → 触らない

  const held = (c) => silent.has(c) || manual.has(c);
  const level = (c) => {
    const s = getSettings();
    return Object.hasOwn(s.levels, c) ? s.levels[c] : s.master;
  };
  const target = (c) => Math.min(base.get(c) ?? getVolume(c), level(c));
  const recheck = (c) => {
    confirmed.delete(c);
    tries.delete(c);
    matched.delete(c);
  };

  /** 配信に音量を反映する時の値（下げていない時や、元の音量がまだ分からない時は保存している音量） */
  function volumeFor(c) {
    if (!active || held(c) || !base.has(c)) return getVolume(c);
    const v = target(c);
    applied.set(c, v);
    return v;
  }

  // プレイヤーから読んだ値を「元の音量」にする。消音中なら、このレイドの間は触らない
  function remember(c, v) {
    if (v === 'muted' || v === 0) silent.add(c);
    else if (typeof v === 'number') base.set(c, v);
  }

  const send = (c) => applyVolume(c, volumeFor(c));

  /** 下げる前の状態に戻す。下げた後に配信サイト側で変えられていたら、それを尊重する */
  function restore(c, now) {
    const ours = applied.get(c);
    const volume = base.get(c) ?? getVolume(c);
    if (now === 'muted' && ours > 0) applyVolume(c, volume, { keepMuted: true }); // 消音はそのまま、音量だけ戻す
    else if (confirmed.has(c) && typeof now === 'number' && Math.abs(now - ours) > 1) {
      if (ours === 0) applyVolume(c, now); // 0%の時にアプリ側で掛けた消音を外す
    } else applyVolume(c, volume);
  }

  async function setWanted(next) {
    if (next === wanted) return;
    wanted = next;
    const mine = ++run;
    if (next) {
      await Promise.all(listChannels().filter((c) => !base.has(c) && !held(c)).map(async (c) => {
        const v = await readVolume(c);
        if (mine === run) remember(c, v);
      }));
      if (mine !== run) return;
      active = true;
      listChannels().filter((c) => !held(c) && base.has(c)).forEach((c) => {
        recheck(c);
        send(c);
      });
    } else {
      const wasActive = active;
      active = false;
      // 戻している途中で、また始まって終わった時も、残っている分は戻す
      if (wasActive || applied.size) {
        await Promise.all(listChannels().filter((c) => !held(c) && applied.has(c)).map(async (c) => {
          const now = await readVolume(c);
          if (mine !== run) return;
          restore(c, now);
          base.delete(c);
          applied.delete(c);
          recheck(c);
        }));
        if (mine !== run) return;
      }
      [base, applied, confirmed, tries, matched, silent, manual].forEach((x) => x.clear());
    }
  }

  /** 下げている配信の、今の実際の音量（「音量」の画面に出す） */
  function current() {
    if (!active) return {};
    return Object.fromEntries([...applied].filter(([c]) => !held(c)));
  }

  function report() {
    const now = `${connected}|${phase}|${active}|${JSON.stringify(current())}`;
    if (now === summary) return;
    summary = now;
    onChange?.();
  }

  /** 合図と設定から、下げるかどうかを決め直す */
  async function refresh(time = Date.now()) {
    const s = getSettings();
    connected = time - last.t < STALE_MS;
    phase = connected ? last.phase : 'none';
    await setWanted(Boolean(s.enabled) && (phase === 'raid' || (s.trigger === 'loading' && phase === 'loading')));
    report();
  }

  return {
    refresh,
    volumeFor,
    /** 合図ファイルの中身。null はファイルがない、undefined は今回は読めなかった */
    signal(text, time) {
      if (text === null) last = { phase: 'none', t: 0 };
      else if (text !== undefined) last = parseSignal(text) || last;
      return refresh(time);
    },
    /** 元の音量がまだの配信は読んで下げる。下げた音量が届いていなければ送り直す */
    async tick() {
      if (!active) return;
      const mine = run;
      await Promise.all(listChannels().map(async (c) => {
        const left = tries.get(c) ?? RETRIES;
        if (held(c) || confirmed.has(c) || left <= 0) return;
        tries.set(c, left - 1);
        const now = await readVolume(c);
        if (mine !== run || held(c)) return;
        if (!base.has(c)) {
          if (now !== null) remember(c, now);
          else if (RETRIES - left >= GIVE_UP_READING) base.set(c, getVolume(c));
          if (base.has(c)) send(c);
          return;
        }
        if (now === null) return;
        const want = target(c);
        // Twitchは読み込み直後に、受け付けた音量を自分の既定値(50%)へ戻すことがあるので、続けて確かめる
        if (now === 'muted' ? want === 0 : Math.abs(now - want) <= 1) {
          matched.set(c, (matched.get(c) || 0) + 1);
          if (matched.get(c) >= CONFIRM_TIMES) confirmed.add(c);
        } else {
          matched.delete(c);
          send(c);
        }
      }));
    },
    /** 「音量」の画面でユーザーが変えた。反映より先に呼ぶ */
    userSet(c) {
      if (!wanted) return;
      manual.add(c);
      silent.delete(c);
      base.delete(c);
    },
    /** 「音量」の画面で消音を解除した。保存する音量は volume に戻し、レイド中は下げたままにする */
    userUnmute(c, volume) {
      if (!wanted) return;
      manual.delete(c);
      silent.delete(c);
      base.set(c, volume);
      recheck(c);
    },
    /** 下げる音量の設定が変わった。c が null なら「すべて」 */
    levelsChanged(c) {
      const hit = (x) => c === null || x === c;
      [...manual].filter(hit).forEach((x) => {
        manual.delete(x);
        if (wanted) base.set(x, getVolume(x)); // 手で変えた音量が、この後の「元の音量」
      });
      if (!active) return;
      listChannels().filter((x) => hit(x) && !held(x) && base.has(x)).forEach((x) => {
        recheck(x);
        send(x);
      });
    },
    /** 配信のページが開いた・読み込み直された。アプリが保存している音量を当てるので、それが元の音量 */
    reloaded(c) {
      recheck(c);
      if (!wanted || manual.has(c)) return;
      silent.delete(c);
      base.set(c, getVolume(c));
    },
    /** 配信が閉じられた */
    forget(c) {
      recheck(c);
      [base, applied, silent, manual].forEach((x) => x.delete(c));
    },
    state: () => ({ ...getSettings(), phase, connected, active, current: current() }),
  };
}

module.exports = { createRaidDuck, parseSignal, patchSettings, DEFAULTS, STALE_MS };
