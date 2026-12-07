import { describe, it, expect } from 'vitest';
import { parseProjectFile, fingerprint } from '../src/project-file';

const file = (rules: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ version: 1, ...extra, firewall: { rules } }, null, 2);

describe('parseProjectFile', () => {
  it('turns rules into one item per host and per path', () => {
    const { items, skipped } = parseProjectFile(file([
      { host: 'Registry.npmjs.org', action: 'allow', reason: 'npm install' },
      { host: 'api.github.com', action: 'allow', paths: ['/repos/org/*'] },
      { host: 'nexus.corp.local', action: 'allow', tlsInspection: false },
      { host: '*.example.com', action: 'deny' },
    ]));
    expect(skipped).toEqual([]);
    expect(items.map((i) => [i.key, fingerprint(i), i.reason])).toEqual([
      ['registry.npmjs.org', 'allow', 'npm install'],
      ['api.github.com', 'path-only', undefined],
      ['api.github.com/repos/org/*', 'allow', undefined],
      ['nexus.corp.local', 'allow,no-tls', undefined],
      ['*.example.com', 'deny', undefined],
    ]);
  });

  it('reads the example in examples/huddle.json', async () => {
    const fs = await import('fs');
    const text = fs.readFileSync(new URL('../../examples/huddle.json', import.meta.url), 'utf8');
    expect(parseProjectFile(text).items.map((i) => i.key)).toEqual(['registry.npmjs.org', 'api.github.com', 'api.github.com/repos/infosupport/*', 'telemetry.example.com']);
  });

  it('skips unknown top-level sections; without firewall.rules the file says nothing about the firewall', () => {
    expect(parseProjectFile(JSON.stringify({ version: 1, env: {} }))).toEqual({ items: [], skipped: ['env'], firewall: false });
    expect(parseProjectFile(JSON.stringify({ version: 1, firewall: {} })).firewall).toBe(false);
    expect(parseProjectFile(JSON.stringify({ version: 1, firewall: { rules: [] } }))).toEqual({ items: [], skipped: [], firewall: true });
  });

  it.each([
    ['not json', '{', /not valid JSON/],
    ['a newer version', JSON.stringify({ version: 2 }), /newer Huddle/],
    ['no version', JSON.stringify({ firewall: { rules: [] } }), /version must be 1/],
    ['an unknown rule field', file([{ host: 'a.com', action: 'allow', hots: 1 }]), /firewall\.rules\[0\]: unknown field "hots"/],
    ['a bad host', file([{ host: 'https://a.com', action: 'allow' }]), /rules\[0\].*host/],
    ['a bare wildcard', file([{ host: '*', action: 'allow' }]), /host/],
    ['a bad action', file([{ host: 'a.com', action: 'maybe' }]), /action/],
    ['paths on a deny', file([{ host: 'a.com', action: 'deny', paths: ['/x'] }]), /paths/],
    ['paths without TLS inspection', file([{ host: 'a.com', action: 'allow', paths: ['/x'], tlsInspection: false }]), /tlsInspection/],
    ['a path without a slash', file([{ host: 'a.com', action: 'allow', paths: ['x'] }]), /paths/],
    ['a duplicate host', file([{ host: 'a.com', action: 'allow' }, { host: 'A.com', action: 'deny' }]), /rules\[1\].*more than once/],
    ['an unknown firewall field', JSON.stringify({ version: 1, firewall: { rule: [] } }), /firewall: unknown field "rule"/],
    ['rules: null', JSON.stringify({ version: 1, firewall: { rules: null } }), /firewall.rules must be a list/],
    ['firewall: null', JSON.stringify({ version: 1, firewall: null }), /firewall must be an object/],
    ['firewall: a list', JSON.stringify({ version: 1, firewall: [] }), /firewall must be an object/],
  ])('refuses %s', (_name, text, error) => {
    expect(() => parseProjectFile(text as string)).toThrow(error as RegExp);
  });

  it('knows the lines of each rule, for git blame', () => {
    const text = [
      '{',                                                    // 1
      '  "version": 1,',                                      // 2
      '  "firewall": { "rules": [',                           // 3
      '    { "host": "a.com", "action": "allow" },',          // 4
      '    {',                                                // 5
      '      "host": "b.com",',                               // 6
      '      "action": "allow",',                             // 7
      '      "paths": [',                                     // 8
      '        "/x"',                                         // 9
      '      ]',                                              // 10
      '    }',                                                // 11
      '  ] }',                                                // 12
      '}',                                                    // 13
    ].join('\n');
    const lines = Object.fromEntries(parseProjectFile(text).items.map((i) => [i.key, i.lines]));
    expect(lines).toEqual({ 'a.com': [4], 'b.com': [6, 7, 8, 9], 'b.com/x': [6, 7, 8, 9] });
  });

  // Windows PowerShell 5.1's `Set-Content -Encoding UTF8` starts the file with a byte order mark.
  it('reads a file that starts with a UTF-8 byte order mark, with the same lines', () => {
    const text = file([{ host: 'a.com', action: 'allow' }]);
    const plain = parseProjectFile(text);
    expect(parseProjectFile('﻿' + text)).toEqual(plain);
    expect(plain.items[0].lines).toEqual([6, 7]);
  });

  it('takes the lines from firewall.rules only, and from the last one like JSON.parse', () => {
    const text = [
      '{ "version": 1,',                                             // 1
      '  "extra": { "rules": [ { "host": "x" } ] },',                 // 2
      '  "firewall": { "rules": [ { "host": "old.com" } ] },',       // 3
      '  "firewall": { "rules": [',                                   // 4
      '    { "host": "a.com", "action": "allow" }',                   // 5
      '  ] }',                                                        // 6
      '}',                                                            // 7
    ].join('\n');
    expect(parseProjectFile(text).items.map((i) => [i.key, i.lines])).toEqual([['a.com', [5]]]);
  });
});
