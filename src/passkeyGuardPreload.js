'use strict';

/**
 * 配信サイトのページが、開いただけでパスキー（Windowsの認証ダイアログ）を要求しないようにする。
 *
 * Twitch等のログイン画面は「入力欄の自動入力候補」としてパスキーを要求する(mediation: 'conditional')が、
 * Electronは候補表示に対応していないため、認証ダイアログが突然表示される。非表示で開くページ
 * （Drops確認・チャット送信用など）からも出るため、この自動入力候補の要求だけを止める。
 * ボタンを押して行う通常のパスキーログインはそのまま通る。
 * main.js が配信サイト用の各セッションに setPreloads で適用する。
 */
const { webFrame } = require('electron');

webFrame
  .executeJavaScript(
    `(() => {
      const credentials = navigator.credentials;
      if (credentials) {
        ['get', 'create'].forEach((method) => {
          const original = credentials[method].bind(credentials);
          credentials[method] = (options) => {
            const conditional = !!options && !!options.publicKey && options.mediation === 'conditional';
            return conditional
              ? Promise.reject(new DOMException('パスキーの自動入力候補には対応していません', 'NotAllowedError'))
              : original(options);
          };
        });
      }
      if (window.PublicKeyCredential) {
        window.PublicKeyCredential.isConditionalMediationAvailable = () => Promise.resolve(false);
      }
    })()`
  )
  .catch(() => {});
