import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { BUNDLED_HEADPHONES } from '@/lib/autoeqBundled';
import {
  bundledCatalogEntries,
  filtersToAutoEqText,
  isHttpUrl,
  mergeCatalogEntries,
  parametricEqUrls,
  parseAutoEqIndex,
  parseCustomEqDocument,
  searchCatalog,
  type CatalogEntry,
} from '@/lib/autoeqCatalog';

const INDEX = `# Index

- [Sony WF-1000XM5](./oratory1990/in-ear/Sony%20WF-1000XM5) by oratory1990
- [Moondrop Chu](./crinacle/711%20in-ear/Moondrop%20Chu) by crinacle on 711
- [Rare Old Model](./Innerfidelity/over-ear/Rare%20Old%20Model) by Innerfidelity
`;

describe('autoeq catalog', () => {
  it('ships a real offline pack covering current headphones', () => {
    assert.ok(BUNDLED_HEADPHONES.length >= 80);
    assert.ok(BUNDLED_HEADPHONES.length <= 100);
    const names = new Set(BUNDLED_HEADPHONES.map((row) => row.name));
    for (const name of [
      'Sony WF-C510',
      'Sony WF-1000XM5',
      'Sony WH-1000XM5',
      'Moondrop Chu 2',
      'Moondrop Aria 2',
      'Moondrop Blessing 3',
      'Truthear x Crinacle Zero RED',
      'Truthear Hexa',
      'Truthear Nova',
      'Sennheiser HD 600',
      'Sennheiser HD 650',
      'Sennheiser IE 200',
      'Apple AirPods Pro 2',
      'Samsung Galaxy Buds2 Pro',
      'Samsung Galaxy Buds3 Pro',
      "TANGZU Wan'er S.G",
      'Beyerdynamic DT 770 Pro',
      'Beyerdynamic DT 990 Pro',
      'HIFIMAN Sundara',
      'FiiO FH5',
    ]) {
      assert.equal(names.has(name), true, name);
    }
    for (const row of BUNDLED_HEADPHONES) {
      assert.match(row.preset, /^Preamp:/);
      assert.match(row.preset, /Filter 1: ON (?:PK|LSC|HSC)/);
    }
    const standIn = BUNDLED_HEADPHONES.find((row) => row.name === 'Sony WF-C510');
    assert.match(standIn?.rig ?? '', /WF-C500/);
  });

  it('parses an AutoEq INDEX and points at the named ParametricEQ file', () => {
    const rows = parseAutoEqIndex(
      INDEX,
      'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results/INDEX.md',
    );
    assert.equal(rows.length, 3);
    assert.equal(rows[0]?.id, 'oratory1990/in-ear/Sony WF-1000XM5');
    assert.equal(rows[0]?.source, 'oratory1990');
    assert.equal(rows[1]?.source, 'crinacle on 711');
    const urls = parametricEqUrls(rows[0]!.presetUrl!);
    assert.equal(
      urls[0],
      'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results/oratory1990/in-ear/Sony%20WF-1000XM5/Sony%20WF-1000XM5%20ParametricEQ.txt',
    );
    assert.equal(urls[1]?.endsWith('/ParametricEQ.txt'), true);
  });

  it('keeps the offline copy when the same path is also in the index', () => {
    const remote: CatalogEntry[] = parseAutoEqIndex(
      INDEX,
      'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results/INDEX.md',
    );
    const merged = mergeCatalogEntries([bundledCatalogEntries(), remote]);
    const xm5 = merged.filter((row) => row.id === 'oratory1990/in-ear/Sony WF-1000XM5');
    assert.equal(xm5.length, 1);
    assert.equal(xm5[0]?.origin, 'bundled');
    assert.equal(xm5[0]?.preset?.includes('Preamp:'), true);
    assert.equal(merged.some((row) => row.name === 'Rare Old Model'), true);
  });

  it('finds Chu II, Zero:RED and brands without caring about punctuation', () => {
    const entries = bundledCatalogEntries();
    assert.equal(searchCatalog(entries, 'chu ii').some((row) => row.name === 'Moondrop Chu 2'), true);
    assert.equal(
      searchCatalog(entries, 'zero:red').some((row) => row.name.includes('Zero RED')),
      true,
    );
    assert.equal(searchCatalog(entries, 'wf-c510').some((row) => row.name === 'Sony WF-C510'), true);
    assert.equal(searchCatalog(entries, '').every((row) => row.origin !== 'index'), true);
  });

  it('reads a community JSON list, a filter object, and one preset file', () => {
    const json = parseCustomEqDocument(
      JSON.stringify({
        headphones: [
          {
            name: 'Sample IEM',
            source: 'squiglink',
            preset: 'Preamp: -3.0 dB\nFilter 1: ON PK Fc 1000 Hz Gain 2 dB Q 1.2',
          },
          {
            name: 'Object EQ',
            preamp: -2,
            filters: [{ type: 'LSC', fc: 105, gain: 3, q: 0.7 }],
          },
          { name: 'Bad', url: 'javascript:alert(1)' },
        ],
      }),
      'https://example.com/presets.json',
    );
    assert.equal(json.error, undefined);
    assert.equal(json.entries.length, 2);
    assert.match(json.entries[1]?.preset ?? '', /Filter 1: ON LSC Fc 105 Hz/);
    assert.equal(filtersToAutoEqText(0, [{ type: 'PK', freq: 500, gain: 1, q: 1 }])?.includes('Fc 500'), true);

    const one = parseCustomEqDocument(
      'Preamp: -1 dB\nFilter 1: ON PK Fc 2000 Hz Gain -1 dB Q 1',
      'https://example.com/aria.txt',
    );
    assert.equal(one.entries[0]?.name, 'aria');
    assert.equal(isHttpUrl('https://example.com/INDEX.md'), true);
    assert.equal(isHttpUrl('javascript:alert(1)'), false);
    assert.equal(parseCustomEqDocument('not a catalog', 'https://example.com/x').error, 'unrecognized');
  });
});
