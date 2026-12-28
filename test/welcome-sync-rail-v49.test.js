'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { resolveWelcomeRail } = require('../welcome-rail-adapters.js');
const { syncView, ENV_NAMES } = require('../welcome-state-sync.js');

test('v49 render.yaml declares free sync env names, sync:false', () => {
  const yaml = fs.readFileSync(
    path.join(__dirname, '..', 'render.yaml'), 'utf8');
  // No static keys: sync URL + encryption key names are declared
  // sync:false; the bearer-token name is NOT declared anywhere.
  for (const name of ['GMM_STATE_SYNC_URL',
      'GMM_STATE_ENCRYPTION_KEY']) {
    const i = yaml.indexOf('- key: ' + name);
    assert.ok(i >= 0, name + ' declared');
    assert.ok(yaml.slice(i, i + 80).includes('sync: false'),
      name + ' value only in Render env');
  }
  assert.ok(!yaml.includes('- key: GMM_STATE_SYNC_TOKEN'),
    'static sync token name not declared');
  assert.ok(ENV_NAMES.includes('GMM_STATE_SYNC_TOKEN'),
    'inside-created sync token still recognized in code');
});

test('v49 partial rail config fails closed, never manual fallback', () => {
  const cases = [
    [{ GMM_WELCOME_ACH_SFTP_HOST: 'sftp.bank.example' },
      'ach_nacha_sftp'],
    [{ GMM_WELCOME_ACH_SIGNING_KEY: 'x' }, 'ach_nacha_https'],
    [{ GMM_WELCOME_RTP_BEARER_TOKEN: 'x' }, 'rtp_https'],
    [{ GMM_WELCOME_FEDNOW_SIGNING_KEY: 'x' }, 'fednow_https'],
    [{ GMM_WELCOME_WIRE_SIGNING_KEY: 'x' }, 'wire_https'],
    [{ GMM_WELCOME_BANK_API_BEARER_TOKEN: 'x' },
      'generic_bank_api'],
  ];
  for (const [env, id] of cases) {
    const r = resolveWelcomeRail(env);
    assert.equal(r.selected_adapter, id, id);
    assert.equal(r.configured, false, id + ' not configured');
    assert.ok(r.missing_env_names.length > 0,
      id + ' exact missing names');
  }
  const none = resolveWelcomeRail({});
  assert.equal(none.selected_adapter, 'manual_nacha_download');
  assert.equal(none.configured, false);
});

test('v49 sync unconfigured names exact, no survival claim', () => {
  const v = syncView({}, true);
  assert.equal(v.configured, false);
  assert.equal(v.survives_deploy_restart, false);
  assert.deepEqual(v.missing_env_names, ENV_NAMES);
  assert.equal(v.paid_disk_required, false);
});
