import { decoded, readableAddress } from '@web/address.ts';
import {
  DESK_LINKS,
  legacySettingsPath,
  needsProject,
  pageNameOf,
  projectLinks,
  settingsProjectOf,
  settingsStart,
} from '@web/settings-pages-model.ts';
import { describe, expect, test } from 'vitest';

describe('the index of the settings', () => {
  test('names the pages of the desk as the desk says them, and leads to the clients', () => {
    expect(DESK_LINKS.map((link) => [link.label, link.to])).toEqual([
      ['Projects', '/settings/projects'],
      ['Name and accent', '/settings/desk'],
      ['Workflow', '/settings/desk/workflow'],
      ['Release tracking', '/settings/desk/release-tracking'],
      ['Model and limit', '/settings/desk/agent'],
      ['People', '/settings/people'],
      ['Your AI clients', '/connect'],
    ]);
    expect(projectLinks('SHOP').map((link) => link.label)).toEqual([
      'General',
      'Error sources',
      'Repositories',
      'Environments',
      'Privacy',
      'Ignore rules',
      'AI agent',
    ]);
  });

  test.each([
    ['/settings/projects', 'Projects'],
    ['/settings/projects/new', 'New project'],
    ['/settings/projects/SHOP', 'General'],
    ['/settings/projects/SHOP/', 'General'],
    ['/settings/projects/SHOP/sources', 'Error sources'],
    ['/settings/projects/SHOP/agent', 'AI agent'],
    ['/settings/desk/agent', 'Model and limit'],
    ['/settings/elsewhere', 'Settings'],
  ])('knows the name of %s', (pathname, name) => {
    expect(pageNameOf(pathname)).toBe(name);
  });

  test('knows which project an address is about', () => {
    expect(settingsProjectOf('/settings/projects/SHOP/privacy')).toEqual({ key: 'SHOP', rest: '/privacy' });
    expect(settingsProjectOf('/settings/projects/new')).toBeNull();
    expect(settingsProjectOf('/settings/desk')).toBeNull();
  });
});

describe('an address with a percent sign that stands for nothing', () => {
  test('is read as it stands, and never breaks the page', () => {
    expect(settingsProjectOf('/settings/projects/100%')).toEqual({ key: '100%', rest: '' });
    expect(pageNameOf('/settings/projects/100%/sources')).toBe('Error sources');
    expect([decoded('SHOP%2D1'), decoded('100%'), decoded('%E0%A4%A')]).toEqual(['SHOP-1', '100%', '%E0%A4%A']);
    expect(
      ['/tickets/SHOP-1', '/tickets/100%25', '/tickets/100%', '/settings/projects/%'].map(readableAddress),
    ).toEqual([true, true, false, false]);
  });
});

describe('opening the settings', () => {
  test('goes to General of the project chosen last, else to the projects', () => {
    expect(settingsStart('', 'KIOSK', 'SHOP')).toBe('/settings/projects/KIOSK');
    expect(settingsStart('', null, 'SHOP')).toBe('/settings/projects');
  });

  test.each([
    ['#projects', '/settings/projects'],
    ['#new-project', '/settings/projects/new'],
    ['#installation', '/settings/desk'],
    ['#workflow', '/settings/desk/workflow'],
    ['#release-tracking', '/settings/desk/release-tracking'],
    ['#ai-agent', '/settings/desk/agent'],
    ['#people', '/settings/people'],
    ['#error-sources', '/settings/projects/KIOSK/sources'],
    ['#release-environments', '/settings/projects/KIOSK/environments'],
    ['#project-SHOP', '/settings/projects/SHOP'],
    ['#project-A%20B', '/settings/projects/A%20B'],
    ['#project-100%', '/settings/projects/100%25'],
    ['#something-else', '/settings/projects'],
  ])('follows the old link %s', (hash, path) => {
    expect(settingsStart(hash, 'KIOSK', 'SHOP')).toBe(path);
    expect(legacySettingsPath(hash, 'KIOSK')).toBe(path);
  });

  test('takes the default project for an old link to a section, when none was chosen', () => {
    expect(settingsStart('#error-sources', null, 'SHOP')).toBe('/settings/projects/SHOP/sources');
    expect(settingsStart('#error-sources', null, null)).toBe('/settings/projects');
    expect(needsProject('#error-sources')).toBe(true);
    expect(needsProject('#people')).toBe(false);
  });
});
