import { environmentOf, KIOSK, projectView, ruleOf, type SettingsState, SHOP, sourceOf } from './settings-desk.tsx';
import { trackingRule, trackingState } from './settings-tracking-desk.ts';

const LONG = 'PaymentProviderTimeoutException_in_checkout_confirmation_step_for_returning_customers_with_vouchers';
const AT = '2026-11-25T08:00:00.000Z';

export function filled(): Partial<SettingsState> {
  const token = { id: 'token-1', prefix: 'dsp_AB12', createdAt: AT, expiresAt: null, lastUsedAt: AT };
  return {
    projects: [
      {
        ...SHOP,
        repos: [
          { repo: 'acme/shop', issues: 'all' },
          { repo: `acme/${LONG.toLowerCase()}`, issues: 'all' },
        ],
        areaLabels: ['checkout', 'catalog'],
      },
      { ...KIOSK, agentEnabled: false },
      projectView('BACK', `Back office and ${LONG}`),
    ],
    repoStates: [
      {
        repo: 'acme/shop',
        state: 'app_not_installed',
        lastReadAt: null,
        installUrl: 'https://github.com/apps/desk/installations/new',
      },
    ],
    openTickets: { SHOP: 12, KIOSK: 0, BACK: 1234 },
    sources: [
      sourceOf('shop-web', 'SHOP', 'http', {
        displayName: 'Shop web',
        health: 'healthy',
        lastErrorAt: AT,
        settings: { origins: ['https://shop.example.com'] },
        tokens: [token],
      }),
      sourceOf('shop-logs', 'SHOP', 'victoria', {
        displayName: `Shop logs ${LONG}`,
        health: 'failing',
        settings: { environmentTag: 'production', logsUrl: `http://victoria-logs:9428/${LONG}` },
        problem: { code: 'victoria_network_error', stream: 'logs', since: AT },
      }),
      sourceOf('shop-old', 'SHOP', 'victoria', {
        displayName: 'Shop old',
        health: 'broken',
        issues: [{ path: ['settings', 'logsUrl'], code: 'needs_logs_or_traces_url' }],
      }),
      sourceOf('kiosk-floor', 'KIOSK', 'collector', { displayName: 'Kiosk floor' }),
    ],
    environments: {
      SHOP: {
        revision: 3,
        environments: [
          environmentOf('SHOP', 'staging', 0, { statusKey: null, lastVersion: '1.2.3', lastPolledAt: AT }),
          environmentOf('SHOP', 'production', 1, {
            isClosing: true,
            lastPolledAt: AT,
            lastPollError: 'timeout',
            lastGoodAt: AT,
          }),
        ],
      },
    },
    tracking: trackingState({
      rules: [
        trackingRule(1, { outcome: 'tracked', labels: ['hotfix'], note: 'A hotfix always ships.' }),
        trackingRule(2, { labels: [LONG.toLowerCase()], types: ['bug'], sources: ['error'], note: `Noise: ${LONG}` }),
        trackingRule(3),
        trackingRule(4, { labels: ['never'] }),
      ],
    }),
    rules: [
      ruleOf('rule-1', '*connection reset by peer*', { droppedCount: 128, lastDroppedAt: AT }),
      ruleOf('rule-2', LONG, { enabled: false, reason: `Noise: ${LONG}` }),
    ],
  };
}
