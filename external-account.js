'use strict';

const PROFILE = Object.freeze({
  id: 'welcome-any-and-everything-external-account',
  display_name: 'Welcome to Any and Everything Banking Account',
  account_type: 'external_account',
  status: 'profile_configured_pending_external_provider',
  connection: Object.freeze({
    connected: false,
    provider: null,
    externally_verified: false,
    live_transfers_enabled: false,
  }),
  opening_balance: Object.freeze({
    policy: 'zero_without_import',
    amount_minor: 0,
    currency: 'USD',
  }),
  balance: Object.freeze({
    amount_minor: null,
    currency: 'USD',
    source: 'external_provider_only',
    status: 'unavailable_until_provider_connection',
  }),
  separation: Object.freeze({
    independent_account_identity: true,
    legacy_station_balance_imported: false,
    legacy_ledger_linked: false,
    ledger_transfer_on_setup: false,
  }),
});

function getExternalAccountProfile() {
  return {
    ...PROFILE,
    connection: { ...PROFILE.connection },
    opening_balance: { ...PROFILE.opening_balance },
    balance: { ...PROFILE.balance },
    separation: { ...PROFILE.separation },
  };
}

module.exports = { getExternalAccountProfile };
