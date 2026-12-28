/** Safe transitions when removing an active or inactive server/local profile. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { SubsonicAuth } from '@/api/subsonic';
import { planProfileRemoval } from '@/lib/profileIdentity';
import type { Profile } from '@/store/auth';

const navidromeA: SubsonicAuth = {
  serverUrl: 'https://a.example',
  username: 'alice',
  token: 't1',
  salt: 's1',
  serverType: 'navidrome',
};
const serverA: Profile = { ...navidromeA, _type: 'server' };
const serverB: Profile = {
  serverUrl: 'https://b.example',
  username: 'bob',
  token: 't2',
  salt: 's2',
  serverType: 'jellyfin',
  _type: 'server',
};
const localPhone: Profile = {
  _type: 'offline',
  name: 'Offline',
  source: { mode: 'device' },
};

describe('planProfileRemoval', () => {
  it('routes to login when deleting the last active server profile', () => {
    const plan = planProfileRemoval(serverA, {
      auth: navidromeA,
      offline: false,
      offlineSource: null,
      profiles: [serverA],
    });
    assert.equal(plan.wasActive, true);
    assert.deepEqual(plan.remaining, []);
    assert.equal(plan.nextProfile, null);
    assert.equal(plan.nextRoute, 'login');
  });

  it('routes to login when deleting the last active local profile', () => {
    const plan = planProfileRemoval(localPhone, {
      auth: null,
      offline: true,
      offlineSource: { mode: 'device' },
      profiles: [localPhone],
    });
    assert.equal(plan.wasActive, true);
    assert.deepEqual(plan.remaining, []);
    assert.equal(plan.nextProfile, null);
    assert.equal(plan.nextRoute, 'login');
  });

  it('switches to remaining server profile when active server is removed', () => {
    const plan = planProfileRemoval(serverA, {
      auth: navidromeA,
      offline: false,
      offlineSource: null,
      profiles: [serverA, serverB],
    });
    assert.equal(plan.wasActive, true);
    assert.equal(plan.remaining.length, 1);
    assert.deepEqual(plan.nextProfile, serverB);
    assert.equal(plan.nextRoute, 'switch');
  });

  it('switches to local profile when only local profile remains', () => {
    const plan = planProfileRemoval(serverA, {
      auth: navidromeA,
      offline: false,
      offlineSource: null,
      profiles: [serverA, localPhone],
    });
    assert.equal(plan.wasActive, true);
    assert.deepEqual(plan.nextProfile, localPhone);
    assert.equal(plan.nextRoute, 'switch');
  });

  it('recognizes active server reached through an alternate Auto-URL', () => {
    const activeAlt: SubsonicAuth = {
      ...navidromeA,
      serverUrl: 'http://192.168.1.50:4533',
      urls: ['https://a.example', 'http://192.168.1.50:4533'],
    };
    const plan = planProfileRemoval(serverA, {
      auth: activeAlt,
      offline: false,
      offlineSource: null,
      profiles: [serverA],
    });
    assert.equal(plan.wasActive, true);
    assert.equal(plan.nextRoute, 'login');
    assert.deepEqual(plan.remaining, []);
  });

  it('stays on current session when deleting an inactive profile', () => {
    const plan = planProfileRemoval(serverB, {
      auth: navidromeA,
      offline: false,
      offlineSource: null,
      profiles: [serverA, serverB],
    });
    assert.equal(plan.wasActive, false);
    assert.deepEqual(plan.remaining, [serverA]);
    assert.equal(plan.nextProfile, null);
    assert.equal(plan.nextRoute, 'stay');
  });
});
