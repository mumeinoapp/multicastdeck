'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createRaidDuck, patchSettings, parseSignal, DEFAULTS } = require('../src/raidDuck');

// 開いている配信と、そのプレイヤーの実際の音量をまねる
function setup({ settings = {}, saved = {}, players = {} } = {}) {
  const world = { settings: patchSettings({ ...DEFAULTS, ...settings }, {}), saved: { ...saved }, players: { ...players }, changes: 0, sent: [] };
  const getVolume = (c) => (c in world.saved ? world.saved[c] : 100);
  const duck = createRaidDuck({
    getSettings: () => world.settings,
    listChannels: () => Object.keys(world.players),
    getVolume,
    readVolume: async (c) => world.players[c],
    applyVolume: (c, v, options) => {
      world.sent.push([c, v, Boolean(options?.keepMuted)]);
      if (world.players[c] === null) return; // 読み込み中のプレイヤーは受け付けない
      if (!options?.keepMuted) world.players[c] = v;
    },
    onChange: () => world.changes++,
  });
  let t = 1000;
  const send = async (phase) => {
    t += 1000;
    await duck.signal(JSON.stringify({ v: 1, phase, t }), t);
    await duck.tick();
  };
  return { world, duck, send };
}
const on = { enabled: true, master: 30 };

test('レイドの間だけ下げて、終わったら元の音量に戻す。低い配信は上げない', async () => {
  const { world, send } = setup({ settings: on, saved: { a: 80, b: 5 }, players: { a: 80, b: 5, c: 100 } });
  await send('loading');
  assert.deepStrictEqual(world.players, { a: 80, b: 5, c: 100 });
  await send('raid');
  assert.deepStrictEqual(world.players, { a: 30, b: 5, c: 30 });
  await send('none');
  assert.deepStrictEqual(world.players, { a: 80, b: 5, c: 100 });
});

test('読み込み開始から下げる設定と、機能がOFFの時', async () => {
  const early = setup({ settings: { ...on, trigger: 'loading' }, players: { a: 100 } });
  await early.send('loading');
  assert.strictEqual(early.world.players.a, 30);
  const off = setup({ settings: { enabled: false }, players: { a: 100 } });
  await off.send('raid');
  assert.strictEqual(off.world.players.a, 100);
});

test('配信サイト側のつまみで下げていた音量は上げず、その値に戻す。消音の配信は触らない', async () => {
  const { world, send } = setup({ settings: on, players: { a: 20, b: 'muted' } });
  await send('raid');
  assert.deepStrictEqual(world.players, { a: 20, b: 'muted' });
  await send('none');
  assert.deepStrictEqual(world.players, { a: 20, b: 'muted' });
});

test('レイド中に手で変えた音量は、終了時に戻さない', async () => {
  const { world, duck, send } = setup({ settings: on, saved: { a: 80 }, players: { a: 80, b: 100 } });
  await send('raid');
  // 「音量」の画面で a を 60 にする
  duck.userSet('a');
  world.saved.a = 60;
  world.players.a = duck.volumeFor('a');
  assert.strictEqual(world.players.a, 60);
  await send('raid');
  // b は配信サイト側のつまみで 10 にする
  await send('raid');
  world.players.b = 10;
  await send('none');
  assert.deepStrictEqual(world.players, { a: 60, b: 10 });
});

test('「すべて」と個別の指定。レイド中の変更はすぐ反映し、元の音量は覚えたまま', async () => {
  const { world, duck, send } = setup({ settings: on, players: { a: 100, b: 100 } });
  await send('raid');
  world.settings = patchSettings(world.settings, { channel: 'b', level: 2 });
  duck.levelsChanged('b');
  assert.deepStrictEqual(world.players, { a: 30, b: 2 });
  world.settings = patchSettings(world.settings, { master: 60 });
  duck.levelsChanged(null);
  assert.deepStrictEqual(world.settings.levels, {});
  assert.deepStrictEqual(world.players, { a: 60, b: 60 });
  await send('none');
  assert.deepStrictEqual(world.players, { a: 100, b: 100 });
});

test('レイド中に開いた配信は、読み込みが終わってから下げる', async () => {
  const { world, duck, send } = setup({ settings: on, players: { a: 100 } });
  await send('raid');
  world.players.z = null; // まだプレイヤーがない
  duck.reloaded('z'); // ページが開いた時に呼ばれる
  await send('raid');
  world.players.z = 100;
  await send('raid');
  assert.strictEqual(world.players.z, 30);
  await send('none');
  assert.strictEqual(world.players.z, 100);
});

test('ExfilOverlayが止まったら元に戻す。読めない合図は前のまま', async () => {
  const { world, duck, send } = setup({ settings: on, players: { a: 100 } });
  await send('raid');
  await duck.signal('{"v":1,"pha', 2500); // 書き込み途中
  await duck.signal(undefined, 2600);
  assert.strictEqual(world.players.a, 30);
  assert.strictEqual(duck.state().connected, true);
  await duck.signal(undefined, 2000 + 20000); // 合図が古い
  assert.strictEqual(world.players.a, 100);
  assert.strictEqual(duck.state().connected, false);
  await send('raid');
  await duck.signal(null, 99999); // ファイルが消えた
  assert.strictEqual(world.players.a, 100);
});

test('下げた直後に終わっても元に戻る', async () => {
  const { world, duck } = setup({ settings: on, players: { a: 100 } });
  const up = duck.signal('{"v":1,"phase":"raid","t":5000}', 5000);
  const down = duck.signal('{"v":1,"phase":"none","t":5001}', 5001);
  await Promise.all([up, down]);
  assert.strictEqual(world.players.a, 100);
  assert.strictEqual(duck.volumeFor('a'), 100);
});

test('設定の値は 0〜100 にそろえ、知らない値は無視する', () => {
  const s = patchSettings(undefined, { master: 250, trigger: 'x', enabled: 'yes' });
  assert.deepStrictEqual(s, { enabled: false, trigger: 'raid', master: 100, levels: {} });
  assert.strictEqual(patchSettings(s, { channel: 'a', level: -3 }).levels.a, 0);
  assert.strictEqual(parseSignal('{"phase":"boss","t":1}'), null);
});

test('開始の時に読めなかった配信は、何も送らずに待ち、読めた値を元の音量にする', async () => {
  const { world, send } = setup({ settings: on, players: { a: null, m: null } });
  await send('raid');
  assert.deepStrictEqual(world.sent, []);
  world.players.a = 5; // 配信サイト側で小さくしていた
  world.players.m = 'muted';
  await send('raid');
  await send('raid');
  assert.deepStrictEqual(world.players, { a: 5, m: 'muted' });
  await send('none');
  assert.deepStrictEqual(world.players, { a: 5, m: 'muted' });
});

test('いつまでも読めない配信は、保存している音量を元にして下げる', async () => {
  const { world, send } = setup({ settings: on, saved: { a: 80 }, players: { a: null } });
  for (let i = 0; i < 12; i++) await send('raid');
  assert.deepStrictEqual(world.sent[0], ['a', 30, false]);
  await send('none');
  assert.deepStrictEqual(world.sent.at(-1), ['a', 80, false]);
});

test('下げている間に配信サイト側で消音したら、消音はそのままで音量だけ戻す', async () => {
  const { world, send } = setup({ settings: on, players: { a: 80 } });
  await send('raid');
  await send('raid');
  world.players.a = 'muted';
  await send('none');
  assert.strictEqual(world.players.a, 'muted');
  assert.deepStrictEqual(world.sent.at(-1), ['a', 80, true]);
});

test('0%で下げた配信をサイト側で変えても、終了後にアプリ側の消音が残らない', async () => {
  const { world, send } = setup({ settings: { enabled: true, master: 0 }, players: { a: 80 } });
  await send('raid');
  await send('raid');
  await send('raid');
  world.players.a = 12;
  await send('none');
  assert.deepStrictEqual(world.sent.at(-1), ['a', 12, false]); // 12を送り直すと消音が外れる
});

test('読み込み直した配信は、保存している音量を元にすぐ下げる', async () => {
  const { world, duck, send } = setup({ settings: on, saved: { a: 70 }, players: { a: 'muted' } });
  await send('raid');
  duck.reloaded('a');
  world.players.a = duck.volumeFor('a'); // 読み込み直した時の反映
  assert.strictEqual(world.players.a, 30);
  await send('none');
  assert.strictEqual(world.players.a, 70);
});

test('下げている間の実際の音量を画面に知らせる', async () => {
  const { world, duck, send } = setup({ settings: on, players: { a: 100 } });
  await send('raid');
  assert.deepStrictEqual(duck.state().current, { a: 30 });
  const before = world.changes;
  world.settings = patchSettings(world.settings, { master: 10 });
  duck.levelsChanged(null);
  await send('raid');
  assert.deepStrictEqual(duck.state().current, { a: 10 });
  assert.ok(world.changes > before);
  await send('none');
  assert.deepStrictEqual(duck.state().current, {});
});

test('戻している途中でまた始まって終わっても、下がったままにならない', async () => {
  const { world, duck, send } = setup({ settings: on, players: { a: 100 } });
  await send('raid');
  const raid = (phase, t) => duck.signal(JSON.stringify({ v: 1, phase, t }), t);
  await Promise.all([raid('none', 9000), raid('raid', 9001), raid('none', 9002)]);
  assert.strictEqual(world.players.a, 100);
});

test('レイド中に消音して解除すると、下げた音量で鳴り、終了後は元の音量', async () => {
  const { world, duck, send } = setup({ settings: on, saved: { a: 80 }, players: { a: 80 } });
  await send('raid');
  // 消音（main.js と同じ順: 知らせる → 保存 → 反映）
  duck.userSet('a');
  world.saved.a = 0;
  world.players.a = duck.volumeFor('a');
  assert.strictEqual(world.players.a, 0);
  // 解除
  duck.userUnmute('a', 80);
  world.saved.a = 80;
  world.players.a = duck.volumeFor('a');
  assert.strictEqual(world.players.a, 30);
  await send('raid');
  await send('none');
  assert.strictEqual(world.players.a, 80);
});

test('一度下がった後にプレイヤーが既定値へ戻しても、もう一度下げる', async () => {
  const { world, send } = setup({ settings: on, players: { a: 100 } });
  await send('raid');
  world.players.a = 50; // 読み込み直後のTwitch
  await send('raid');
  assert.strictEqual(world.players.a, 30);
  await send('none');
  assert.strictEqual(world.players.a, 100);
});
