/**
 * Tests for redact.ts
 *
 * Tests secret redaction from logs and outputs.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { containsCredential, maskBeside, redactCredentials, redactSecrets, resetRedactCache } from '../src/lib/redact.js';

const TEST_PA_HOME = join(tmpdir(), `pa-test-redact-${process.pid}`);

describe('redactSecrets', () => {
  beforeEach(() => {
    // Clean up any existing test directory
    if (existsSync(TEST_PA_HOME)) {
      rmSync(TEST_PA_HOME, { recursive: true, force: true });
    }
    mkdirSync(TEST_PA_HOME, { recursive: true });
    process.env.PA_HOME = TEST_PA_HOME;
  });

  afterEach(() => {
    // Clean up test directory
    if (existsSync(TEST_PA_HOME)) {
      rmSync(TEST_PA_HOME, { recursive: true, force: true });
    }
    delete process.env.PA_HOME;
    resetRedactCache(); // Clear cache so secrets.env from one test don't bleed into the next
  });

  describe('literal secret redaction', () => {
    it('should redact secret values from strings', () => {
      const secretsPath = join(TEST_PA_HOME, 'secrets.env');
      writeFileSync(secretsPath, `
TELEGRAM_BOT_TOKEN=1234567890:ABCdefGHIjklMNOpqrsTUVwxyz
OPENAI_API_KEY=sk-1234567890abcdefghijklmnopqrstuvwxyz
SHORT=value
      `.trim());

      // Clear the cache so new secrets are loaded
      resetRedactCache();

      const input = 'Bot token is 1234567890:ABCdefGHIjklMNOpqrsTUVwxyz and key is sk-1234567890abcdefghijklmnopqrstuvwxyz';
      const result = redactSecrets(input);
      assert.equal(result, 'Bot token is <redacted:TELEGRAM_BOT_TOKEN> and key is <redacted:OPENAI_API_KEY>');
    });

    it('should only redact values >= 8 characters', () => {
      const secretsPath = join(TEST_PA_HOME, 'secrets.env');
      writeFileSync(secretsPath, `
LONG_SECRET=12345678
SHORT=abc
      `.trim());

      resetRedactCache();

      const input = 'Values: 12345678 and abc';
      const result = redactSecrets(input);
      assert.equal(result, 'Values: <redacted:LONG_SECRET> and abc');
    });

    it('should redact secrets sorted longest-first to prevent overlaps', () => {
      const secretsPath = join(TEST_PA_HOME, 'secrets.env');
      writeFileSync(secretsPath, `
SECRET_1=12345678901234567890
SECRET_2=1234567890
      `.trim());

      resetRedactCache();

      const input = 'Token: 12345678901234567890 other: 1234567890';
      const result = redactSecrets(input);
      assert.equal(result, 'Token: <redacted:SECRET_1> other: <redacted:SECRET_2>');
    });

    it('should handle empty secrets.env gracefully', () => {
      const secretsPath = join(TEST_PA_HOME, 'secrets.env');
      writeFileSync(secretsPath, '');

      resetRedactCache();

      const input = 'No secrets here';
      const result = redactSecrets(input);
      assert.equal(result, 'No secrets here');
    });

    it('should handle missing secrets.env gracefully', () => {
      resetRedactCache();

      const input = 'No secrets file';
      const result = redactSecrets(input);
      assert.equal(result, 'No secrets file');
    });

    it('should handle quoted values in secrets.env', () => {
      const secretsPath = join(TEST_PA_HOME, 'secrets.env');
      writeFileSync(secretsPath, `
DOUBLE_QUOTED="1234567890abcdef"
SINGLE_QUOTED='1234567890abcdef'
      `.trim());

      resetRedactCache();

      const input = 'Token: 1234567890abcdef';
      const result = redactSecrets(input);
      assert.equal(result, 'Token: <redacted:DOUBLE_QUOTED>');
    });

    it('should redact a TYPESAFE_API_KEY value from secrets.env', () => {
      const secretsPath = join(TEST_PA_HOME, 'secrets.env');
      writeFileSync(secretsPath, 'TYPESAFE_API_KEY=ts_live_abcdef1234567890');

      resetRedactCache();

      const result = redactSecrets('key ts_live_abcdef1234567890 end');
      assert.equal(result, 'key <redacted:TYPESAFE_API_KEY> end');
    });
  });

  describe('generic shape pattern redaction', () => {
    it('should redact Stripe-like tokens (sk- prefix)', () => {
      const input = 'Stripe key: ' + ['sk', '-1234567890abcdefghijklmnop'].join('');
      const result = redactSecrets(input);
      assert.equal(result, 'Stripe key: <redacted:token>');
    });

    it('should redact Slack tokens (xoxb/xoxa/xoxp/xoxs/xoxr)', () => {
      const input = 'Slack bot: ' + ['xoxb', '-1234567890-1234567890abcdef'].join('');
      const result = redactSecrets(input);
      assert.equal(result, 'Slack bot: <redacted:token>');
    });

    it('should redact Google tokens (AIza prefix)', () => {
      const input = 'Google token: ' + ['AIza', '1234567890abcdefghijklmnopqrstuvwxyz'].join('');
      const result = redactSecrets(input);
      assert.equal(result, 'Google token: <redacted:token>');
    });

    it('should redact GitHub tokens (ghp/gho/ghu/ghs/ghr prefix)', () => {
      const input = 'GitHub pat: ' + ['ghp', '_1234567890abcdefghijklmnopqrstuvwxyz123456'].join('');
      const result = redactSecrets(input);
      assert.equal(result, 'GitHub pat: <redacted:token>');
    });

    it('should redact Bearer tokens', () => {
      const input = 'Authorization: ' + ['Bearer', ' 1234567890abcdefghijklmnopqrstuvwxyz1234567890ab'].join('');
      const result = redactSecrets(input);
      assert.equal(result, 'Authorization: <redacted:token>');
    });

    it('should not redact short tokens below minimum length', () => {
      const input = 'Short: sk-12345';
      const result = redactSecrets(input);
      assert.equal(result, 'Short: sk-12345');
    });

    it('masks a tvly- key, with or without an environment word; bare prefixes stay readable', () => {
      const KEY32 = 'Ab9Cd8Ef7Gh6Jk5Lm4Np3Qr2St4Uv6Wx'; // exactly 32 mixed characters
      assert.equal(KEY32.length, 32);
      const devKey = `tvly-dev-${KEY32}`;
      const plainKey = `tvly-${KEY32}`;
      for (const key of [devKey, plainKey]) {
        const input = `key ${key} end`;
        assert.equal(redactSecrets(input), 'key <redacted:token> end');
        assert.equal(redactCredentials(input), 'key <redacted:token> end');
        assert.equal(containsCredential(key), true);
      }
      for (const bare of ['tvly-', 'tvly-dev-']) {
        const input = `prefix ${bare} suffix`;
        assert.equal(redactSecrets(input), input);
        assert.equal(redactCredentials(input), input);
        assert.equal(containsCredential(bare), false);
      }
    });
  });

  describe('password written in a sentence — not a log credential', () => {
    // Password masking belongs to the past-work search (redactCredentials)
    // only: redactSecrets' logs keep the sentence readable and the yes/no
    // gate does not fire on it.
    it('redactSecrets leaves the sentence unchanged and containsCredential is false', () => {
      const input = 'the password is Zq7fake9Kd2x';
      assert.equal(redactSecrets(input), input);
      assert.equal(containsCredential(input), false);
    });
  });

  describe('object redaction', () => {
    it('should recursively redact string values in nested objects', () => {
      const secretsPath = join(TEST_PA_HOME, 'secrets.env');
      writeFileSync(secretsPath, 'SECRET=1234567890abcdef');

      resetRedactCache();

      const input = {
        message: 'The secret is 1234567890abcdef',
        nested: {
          key: 'Also contains 1234567890abcdef here',
        },
        number: 42,
      };

      const result = redactSecrets(input as Record<string, unknown>);
      assert.deepEqual((result as Record<string, unknown>).message, 'The secret is <redacted:SECRET>');
      assert.deepEqual((result as Record<string, unknown>).nested, {
        key: 'Also contains <redacted:SECRET> here',
      });
      assert.equal((result as Record<string, unknown>).number, 42);
    });

    it('should redact values in arrays', () => {
      const secretsPath = join(TEST_PA_HOME, 'secrets.env');
      writeFileSync(secretsPath, 'TOKEN=sk-1234567890abcdefghijklmnop');

      resetRedactCache();

      const input = {
        items: ['Token: sk-1234567890abcdefghijklmnop', 'Another: sk-1234567890abcdefghijklmnop'],
      };

      const result = redactSecrets(input as Record<string, unknown>);
      assert.deepEqual((result as Record<string, unknown>).items, [
        'Token: <redacted:TOKEN>',
        'Another: <redacted:TOKEN>',
      ]);
    });

    it('should not redact short common words', () => {
      const input = {
        message: 'The password is password123 and secret is secret',
        count: 3,
      };

      const result = redactSecrets(input as Record<string, unknown>);
      assert.equal((result as Record<string, unknown>).message, 'The password is password123 and secret is secret');
      assert.equal((result as Record<string, unknown>).count, 3);
    });
  });

  describe('zero false positives', () => {
    it('should not redact ordinary prose with common words', () => {
      const input = 'The quick brown fox jumps over the lazy dog. The secret is safe.';
      const result = redactSecrets(input);
      assert.equal(result, input);
    });

    it('should not redact URLs with legitimate structure', () => {
      const input = 'Visit https://example.com/path/to/resource';
      const result = redactSecrets(input);
      assert.equal(result, input);
    });

    it('should not redact valid email addresses', () => {
      const input = 'Contact user@example.com for support';
      const result = redactSecrets(input);
      assert.equal(result, input);
    });

    it('should not redact short identifiers (< 8 chars)', () => {
      const input = 'ID: abc12345 (7 chars) is safe';
      const result = redactSecrets(input);
      assert.equal(result, input);
    });
  });
});

describe('redactSecrets — stored auth tokens (auth broker)', () => {
  beforeEach(() => {
    if (existsSync(TEST_PA_HOME)) {
      rmSync(TEST_PA_HOME, { recursive: true, force: true });
    }
    mkdirSync(TEST_PA_HOME, { recursive: true });
    process.env.PA_HOME = TEST_PA_HOME;
  });

  afterEach(() => {
    if (existsSync(TEST_PA_HOME)) {
      rmSync(TEST_PA_HOME, { recursive: true, force: true });
    }
    delete process.env.PA_HOME;
    resetRedactCache();
  });

  it('redacts a stored auth/<provider>.json token value', () => {
    const authDir = join(TEST_PA_HOME, 'auth');
    mkdirSync(authDir, { recursive: true });
    writeFileSync(
      join(authDir, 'notion.json'),
      JSON.stringify({ access_token: 'sample-notion-token-abcdefgh', short_field: 'abcdefg' })
    );

    resetRedactCache();

    const result = redactSecrets('token sample-notion-token-abcdefgh here');
    assert.equal(result, 'token <redacted:auth:notion> here');

    // Known-bad control: a 7-char value in the SAME file must NOT be
    // redacted — proves the >= 8 rule still discriminates for auth tokens.
    const shortResult = redactSecrets('short value abcdefg here');
    assert.equal(shortResult, 'short value abcdefg here');
  });

  it('does not load auth/requests/*.json — its values survive verbatim', () => {
    const requestsDir = join(TEST_PA_HOME, 'auth', 'requests');
    mkdirSync(requestsDir, { recursive: true });
    writeFileSync(
      join(requestsDir, 'ir-000000000000.json'),
      JSON.stringify({ state: 'somestatevalue123' })
    );

    resetRedactCache();

    const result = redactSecrets('state is somestatevalue123 here');
    assert.equal(result, 'state is somestatevalue123 here');
  });

  it('does not load auth/standing.json', () => {
    const authDir = join(TEST_PA_HOME, 'auth');
    mkdirSync(authDir, { recursive: true });
    writeFileSync(
      join(authDir, 'standing.json'),
      JSON.stringify({ 't-1234567': { conversation_id: 'vi-abcdef012345' } })
    );

    resetRedactCache();

    const result = redactSecrets('conversation vi-abcdef012345 here');
    assert.equal(result, 'conversation vi-abcdef012345 here');
  });

  it('leaves a field marked ordinary readable in logs, and still masks the token beside it', () => {
    const authDir = join(TEST_PA_HOME, 'auth');
    mkdirSync(authDir, { recursive: true });
    writeFileSync(
      join(authDir, 'relogin-runs.json'),
      JSON.stringify({ codex: { requested_by: 'garden-planner', detail: 'zq7fake-token-9kd2x' } })
    );
    resetRedactCache();

    assert.equal(
      redactSecrets('garden-planner asked, got zq7fake-token-9kd2x'),
      'garden-planner asked, got <redacted:auth:relogin-runs>'
    );
  });

  it('a file named like an Object.prototype member is still masked and blocked', () => {
    const authDir = join(TEST_PA_HOME, 'auth');
    mkdirSync(authDir, { recursive: true });
    for (const [i, base] of ['constructor', 'toString', '__proto__'].entries()) {
      const value = `prototype-member-token-${i}`;
      writeFileSync(join(authDir, `${base}.json`), JSON.stringify({ access_token: value }));
      resetRedactCache();
      assert.equal(redactSecrets(`token ${value} here`), `token <redacted:auth:${base}> here`, base);
      assert.equal(containsCredential(value), true, base);
    }
  });

  it('redacts a stored google-token.json value', () => {
    writeFileSync(
      join(TEST_PA_HOME, 'google-token.json'),
      JSON.stringify({ refresh_token: 'dummy-refresh-token-12345678' })
    );

    resetRedactCache();

    const result = redactSecrets('token dummy-refresh-token-12345678 here');
    assert.equal(result, 'token <redacted:auth:google-token> here');
  });
});

describe('redactCredentials', () => {
  beforeEach(() => {
    if (existsSync(TEST_PA_HOME)) {
      rmSync(TEST_PA_HOME, { recursive: true, force: true });
    }
    mkdirSync(TEST_PA_HOME, { recursive: true });
    process.env.PA_HOME = TEST_PA_HOME;
  });

  afterEach(() => {
    if (existsSync(TEST_PA_HOME)) {
      rmSync(TEST_PA_HOME, { recursive: true, force: true });
    }
    delete process.env.PA_HOME;
    resetRedactCache();
  });

  it('keeps an ordinary setting readable and masks a credential', () => {
    writeFileSync(
      join(TEST_PA_HOME, 'secrets.env'),
      ['SAMPLE_PROJECT_NAME=garden-planner', 'SAMPLE_TOKEN=zq7fakeToken9kd2x'].join('\n')
    );
    resetRedactCache();

    const input = 'project garden-planner token zq7fakeToken9kd2x';
    assert.equal(redactCredentials(input), 'project garden-planner token <redacted:SAMPLE_TOKEN>');
    // The same input through redactSecrets: the ordinary setting is masked too.
    assert.equal(
      redactSecrets(input),
      'project <redacted:SAMPLE_PROJECT_NAME> token <redacted:SAMPLE_TOKEN>'
    );
  });

  it('masks a value stored under both kinds, whichever function walks it', () => {
    writeFileSync(
      join(TEST_PA_HOME, 'secrets.env'),
      ['SAMPLE_PROJECT_NAME=shared-value-1', 'SAMPLE_TOKEN=shared-value-1'].join('\n')
    );
    resetRedactCache();

    for (const fn of [redactSecrets, redactCredentials]) {
      const out = fn('x shared-value-1 y') as string;
      assert.ok(!out.includes('shared-value-1'), `the shared value must be masked, got ${out}`);
      assert.match(out, /<redacted:[A-Z_]+>/, fn.name);
    }
  });

  it('walks objects with the same keep rule', () => {
    writeFileSync(
      join(TEST_PA_HOME, 'secrets.env'),
      ['SAMPLE_PROJECT_NAME=garden-planner', 'SAMPLE_TOKEN=zq7fakeToken9kd2x'].join('\n')
    );
    resetRedactCache();

    const out = redactCredentials({ title: 'garden-planner notes', nested: ['token zq7fakeToken9kd2x'] }) as Record<string, unknown>;
    assert.equal(out.title, 'garden-planner notes');
    assert.deepEqual(out.nested, ['token <redacted:SAMPLE_TOKEN>']);
  });

  describe('password written in a sentence', () => {
    const V = 'Zq7fake9Kd2x';
    const M = '<redacted:password>';

    it('masks only the value, keeping the rest of the sentence', () => {
      const MASKED: Array<[string, string]> = [
        [`connect with password ${V}`, `connect with password ${M}`],
        [`password (${V})`, `password (${M})`],
        [`password: (${V})`, `password: (${M})`],
        [`password, ${V}`, `password, ${M}`],
        [`password:\r\n${V}`, `password:\r\n${M}`],
        ['password:\n' + ' '.repeat(16) + V, 'password:\n' + ' '.repeat(16) + M],
        [`password was reset to ${V}`, `password was reset to ${M}`],
        [`password is now ${V}`, `password is now ${M}`],
        [`password for wifi: ${V}`, `password for wifi: ${M}`],
        [`passwords are ${V}`, `passwords are ${M}`],
        [`password -> ${V}`, `password -> ${M}`],
        [`password – ${V}`, `password – ${M}`],
        [`password ${V}`, `password ${M}`],
        [`**Password:** ${V}`, `**Password:** ${M}`],
        [`[password] [${V}]`, `[password] [${M}]`],
        [`The password is ${V}.`, `The password is ${M}.`],
        [`PASSWORD=${V}`, `PASSWORD=${M}`],
        [`DB_PASSWORD=${V}`, `DB_PASSWORD=${M}`],
        [`PASSWORD_NAME=${V}`, `PASSWORD_NAME=${M}`],
        ['password Zq7f,ake9Kd2x', `password ${M}`],
        [
          JSON.stringify({ new_text: JSON.stringify({ password: V }) }),
          JSON.stringify({ new_text: JSON.stringify({ password: M }) }),
        ],
        [
          JSON.stringify({ t: `the "password" is ${V}` }),
          JSON.stringify({ t: `the "password" is ${M}` }),
        ],
        [`password ${'a1b2c3'.repeat(25)}`, `password ${M}`], // a 150-character value
        [`https://a:${V}@host/`, `https://a:${M}@host/`],
      ];
      for (const [input, expected] of MASKED) {
        const out = redactCredentials(input) as string;
        assert.ok(!out.includes(V), `the value must be gone: ${input}`);
        assert.equal(
          (out.match(/<redacted:password>/g) ?? []).length,
          1,
          `the placeholder must appear exactly once: ${input} -> ${out}`
        );
        assert.equal(out, expected, input);
      }
    });

    it('leaves ordinary prose about passwords alone', () => {
      for (const input of [
        'password reset form',
        'the password is wrong',
        'EPFO new password reset form',
        'password-protected PDFs',
        'password-manager2 integration',
        'password reset 2026',
        'password for https://example.com/a1',
        'password in vault, see vi-324a4d31cea2',
        'password list in notes2026.md',
        'password sent 2026-12-16T18:29:02Z',
        `password file ${['C', '/work1/dir2file'].join(':')}`,
        'echo $PWD/build2026',
        'PWD=/home/user/project1',
        'passwords: see the vault',
        'password <redacted:password> here',
      ]) {
        assert.equal(redactCredentials(input), input, input);
      }
    });

    it('processes long blank runs, repeated password words and web-address runs in under 500 ms each', () => {
      const cases: Array<[string, string]> = [
        ['password ( + blanks', 'password (' + ' '.repeat(200000)],
        ['password repeated', 'password '.repeat(20000)],
        ['password + value repeated', `password ${V} `.repeat(20000)],
        ['no url, one long run', 'a'.repeat(200000)],
        ['url userinfo with a long value', '://a:' + 'b'.repeat(200000)],
        ['many url separators', '://'.repeat(60000)],
      ];
      for (const [label, text] of cases) {
        redactCredentials(text); // load the patterns once, outside the clock
        const t0 = process.hrtime.bigint();
        redactCredentials(text);
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        assert.ok(ms < 500, `${label} took ${ms.toFixed(1)} ms`);
      }
    });

    it('masking twice gives the same text as masking once', () => {
      const inputs = [
        `connect with password ${V}`,
        `The password is ${V}.`,
        `PASSWORD=${V}`,
        `https://a:${V}@host/`,
        `password '${V}' then build a1b2c3d4 and x9y8z7w6 and lane77x ` +
          'word '.repeat(5) +
          'abc123def '.repeat(6),
        `password is ${V} and ref q1w2e3r4 `.repeat(8),
      ];
      for (const input of inputs) {
        const once = redactCredentials(input) as string;
        const twice = redactCredentials(once) as string;
        assert.equal(twice, once, `not idempotent on: ${input}`);
      }
    });

    it('maskBeside: a password word in the label covers the text beside it', () => {
      const out = maskBeside('Router password', `admin user\n${V}`);
      assert.ok(!out.includes(V), `the value must be masked, got ${out}`);
      assert.equal((out.match(/<redacted:password>/g) ?? []).length, 1, out);
      assert.equal(out, `admin user\n${M}`, 'the rest of the text is unchanged');
    });

    it('maskBeside: an ordinary label leaves the text unchanged', () => {
      assert.equal(maskBeside('Router', V), V);
    });
  });

  describe('objects: a password word in a title or key covers the text beside it', () => {
    const V = 'Zq7fake9Kd2x';
    const M = '<redacted:password>';

    const OBJECTS: Array<Record<string, unknown>> = [
      { title: 'Router password', snippet: V, doc_id: 'trace:7284f83f-1111-4222-8333-abcdefabcdef' },
      { key: 'wifi_password', new_text: V },
      { wifi_password: V },
      { conversation_id: 'vi-324a4d31cea2', title: 'Feedback on password hiding', recap: `code is ${V}` },
    ];

    it('masks the neighbouring value and keeps the ids', () => {
      assert.deepEqual(redactCredentials(OBJECTS[0]), { title: 'Router password', snippet: M, doc_id: 'trace:7284f83f-1111-4222-8333-abcdefabcdef' });
      assert.deepEqual(redactCredentials(OBJECTS[1]), { key: 'wifi_password', new_text: M });
      assert.deepEqual(redactCredentials(OBJECTS[2]), { wifi_password: M });
      assert.deepEqual(redactCredentials(OBJECTS[3]), { conversation_id: 'vi-324a4d31cea2', title: 'Feedback on password hiding', recap: `code is ${M}` });
    });

    it('redactSecrets leaves every object unchanged', () => {
      for (const input of OBJECTS) {
        assert.deepEqual(redactSecrets(input), input);
      }
    });

    it('masking twice equals masking once', () => {
      for (const input of OBJECTS) {
        const once = redactCredentials(input);
        const twice = redactCredentials(once as Record<string, unknown>);
        assert.deepEqual(twice, once, `not idempotent on ${JSON.stringify(input)}`);
      }
    });
  });

  describe('a quoted value further away (15-40 words)', () => {
    const V = 'FAKE4821';
    const M = '<redacted:password>';
    const NOTE_BEFORE =
      'Garden club archive password (shared folder, checked 3 Mar 2020 with the spring list): ' +
      'ask the treasurer for the printed sheet, then use the word on the back page - ';
    const NOTE_AFTER = '; NOT the gate number';
    const note = (q: string): string => `${NOTE_BEFORE}${q}${V}${q}${NOTE_AFTER}`;
    const maskedNote = (q: string): string => `${NOTE_BEFORE}${q}${M}${q}${NOTE_AFTER}`;
    // The value must sit in the far zone (words 15-40): any closer and the
    // unquoted form below would be masked too, so the test would stop proving
    // the quote rule.
    const wordsToValue = (): number => {
      const at = NOTE_BEFORE.search(/password/i);
      assert.notEqual(at, -1, 'the note must name a password word');
      const between = NOTE_BEFORE.slice(at + 'password'.length);
      return between.split(/\s+/).filter(Boolean).length + 1; // + the value's own run
    };

    it('masks the quoted value 15-40 words after the password word, every other word kept', () => {
      const distance = wordsToValue();
      assert.ok(distance >= 15 && distance <= 40, `the value must stay in the far zone, sits at word ${distance}`);
      for (const q of ['`', "'", '"']) {
        const out = redactCredentials(note(q)) as string;
        assert.ok(!out.includes(V), `the value must be gone (${q}): ${note(q)}`);
        assert.equal((out.match(/<redacted:password>/g) ?? []).length, 1, out);
        assert.equal(out, maskedNote(q), `every other word must stay: ${out}`);
      }
    });

    it('masks the same note inside a JSON.stringify string', () => {
      for (const q of ['`', "'", '"']) {
        const input = JSON.stringify({ note: note(q) });
        const out = redactCredentials(input) as string;
        assert.ok(!out.includes(V), `the value must be gone (${q}): ${input}`);
        assert.equal((out.match(/<redacted:password>/g) ?? []).length, 1, out);
        assert.equal(out, JSON.stringify({ note: maskedNote(q) }), out);
      }
    });

    it('leaves the same note unchanged without quotes around the value', () => {
      const input = `${NOTE_BEFORE}${V}${NOTE_AFTER}`;
      assert.equal(redactCredentials(input), input);
      const json = JSON.stringify({ note: input });
      assert.equal(redactCredentials(json), json);
    });

    it('leaves a quoted value 41 or more words away unchanged', () => {
      const input = `password ${'word '.repeat(40)}'${V}'`;
      assert.equal(redactCredentials(input), input);
    });

    it('leaves a quoted record id, date, file name or path 20 words away unchanged', () => {
      for (const quoted of ['vi-324a4d31cea2', '2026-12-16T18:29:02Z', 'notes2026.md', 'D:/example/x1/dir2']) {
        const input = `password ${'word '.repeat(19)}'${quoted}'`;
        assert.equal(redactCredentials(input), input, input);
      }
    });

    it('a later password word still masks an unquoted value the far rule skipped', () => {
      const input = `password alpha ${'word '.repeat(18)}${V} word password ${V}`;
      const out = redactCredentials(input) as string;
      assert.equal(
        out,
        `password alpha ${'word '.repeat(18)}${V} word password ${M}`,
        `the far unquoted value stays, the near one is masked: ${out}`
      );
    });

    it('masking twice equals masking once for all of these', () => {
      const inputs = [
        note('`'),
        note("'"),
        note('"'),
        JSON.stringify({ note: note('`') }),
        JSON.stringify({ note: note('"') }),
        `${NOTE_BEFORE}${V}${NOTE_AFTER}`,
        `password ${'word '.repeat(40)}'${V}'`,
        `password ${'word '.repeat(19)}'vi-324a4d31cea2'`,
        `password alpha ${'word '.repeat(18)}${V} word password ${V}`,
      ];
      for (const input of inputs) {
        const once = redactCredentials(input) as string;
        const twice = redactCredentials(once) as string;
        assert.equal(twice, once, `not idempotent on: ${input}`);
      }
    });
  });

  describe('a far quoted value never uncovers a nearer password', () => {
    const M = '<redacted:password>';
    const count = (out: string): number => (out.match(/<redacted:password>/g) ?? []).length;

    // In the broken version the far quoted value moves the shared offset, so
    // the second password word skips FAKE4821, which is near to it.
    const REPRODUCER =
      'password ' + 'w '.repeat(9) + 'password ' + 'w '.repeat(9) + 'FAKE4821 ' + 'w '.repeat(9) + '`Zq7Lm2Nv`';

    // Both password words see the same far quoted value.
    const SHARED_FAR = `password ${'w '.repeat(9)}password ${'w '.repeat(14)}'Zq7Lm2Nv'`;

    // Far for the first password word, near for the second one.
    const FAR_THEN_NEAR = `password ${'w '.repeat(9)}password ${'w '.repeat(9)}'Zq7Lm2Nv'`;

    it('hides both values of the reproducer', () => {
      const out = redactCredentials(REPRODUCER) as string;
      assert.ok(!out.includes('FAKE4821'), `the nearer password must be gone: ${out}`);
      assert.ok(!out.includes('Zq7Lm2Nv'), `the far quoted value must be gone: ${out}`);
      assert.equal(count(out), 2, `each value must be hidden once: ${out}`);
    });

    it('returns a far quoted value both password words see exactly once', () => {
      const out = redactCredentials(SHARED_FAR) as string;
      assert.ok(!out.includes('Zq7Lm2Nv'), out);
      assert.equal(count(out), 1, `the value must be hidden once: ${out}`);
    });

    it('returns a run once when it is far for one password word and near for the next', () => {
      const out = redactCredentials(FAR_THEN_NEAR) as string;
      assert.ok(!out.includes('Zq7Lm2Nv'), out);
      assert.equal(count(out), 1, `the value must be hidden once: ${out}`);
    });

    it('masking twice equals masking once for all three', () => {
      for (const input of [REPRODUCER, SHARED_FAR, FAR_THEN_NEAR]) {
        const once = redactCredentials(input) as string;
        const twice = redactCredentials(once) as string;
        assert.equal(twice, once, `not idempotent on: ${input}`);
      }
    });
  });
});

describe('containsCredential', () => {
  beforeEach(() => {
    if (existsSync(TEST_PA_HOME)) {
      rmSync(TEST_PA_HOME, { recursive: true, force: true });
    }
    mkdirSync(TEST_PA_HOME, { recursive: true });
    process.env.PA_HOME = TEST_PA_HOME;
  });

  afterEach(() => {
    if (existsSync(TEST_PA_HOME)) {
      rmSync(TEST_PA_HOME, { recursive: true, force: true });
    }
    delete process.env.PA_HOME;
    resetRedactCache();
  });

  it('table: ordinary settings are not credentials, everything else is', () => {
    const cleanHome = (): void => {
      if (existsSync(TEST_PA_HOME)) rmSync(TEST_PA_HOME, { recursive: true, force: true });
      mkdirSync(TEST_PA_HOME, { recursive: true });
      process.env.PA_HOME = TEST_PA_HOME;
    };
    const writeSecrets = (lines: string[]): void => {
      writeFileSync(join(TEST_PA_HOME, 'secrets.env'), lines.join('\n') + '\n', 'utf8');
    };
    const writeAuth = (file: string, obj: unknown): void => {
      mkdirSync(join(TEST_PA_HOME, 'auth'), { recursive: true });
      writeFileSync(join(TEST_PA_HOME, 'auth', file), JSON.stringify(obj), 'utf8');
    };
    const writeGoogle = (obj: unknown): void => {
      writeFileSync(join(TEST_PA_HOME, 'google-token.json'), JSON.stringify(obj), 'utf8');
    };
    const genericToken = ['sk', '-1234567890abcdefghijklmnop'].join('');

    interface Row { label: string; setup: () => void; value: string; expected: boolean; twice?: boolean }
    const rows: Row[] = [
      // Ordinary settings from E7b: not credentials.
      { label: 'PA_USER_NAME', setup: () => writeSecrets(['PA_USER_NAME=Marigolda']), value: 'Marigolda', expected: false },
      { label: 'BRIEF_STATEMENT_PROVIDER', setup: () => writeSecrets(['BRIEF_STATEMENT_PROVIDER=Juniper Bank']), value: 'Juniper Bank', expected: false },
      { label: 'PA_BRIEFS_DIR', setup: () => writeSecrets(['PA_BRIEFS_DIR=D:/Sample Files/Briefs']), value: 'D:/Sample Files/Briefs', expected: false },
      { label: 'ordinary program path', setup: () => writeSecrets(['SAMPLE_TOOL_PATH=C:/Program Files/Tool/tool.exe']), value: 'C:/Program Files/Tool/tool.exe', expected: false },
      { label: 'ordinary repo path with spaces', setup: () => writeSecrets(['SAMPLE_NOTES_DIR=D:/Sample Repos/notes']), value: 'D:/Sample Repos/notes', expected: false },
      { label: 'ordinary home-relative log path', setup: () => writeSecrets(['SAMPLE_LOG_DIR=~/logs']), value: '~/logs', expected: false },
      { label: 'ordinary home-relative path with a segment', setup: () => writeSecrets(['SAMPLE_ARCHIVE_DIR=~/logs/archive']), value: '~/logs/archive', expected: false },
      { label: 'requested_by in relogin-runs.json', setup: () => writeAuth('relogin-runs.json', { runs: [{ requested_by: 'voice-inbox' }] }), value: 'voice-inbox', expected: false },
      { label: 'token_uri in google-token.json', setup: () => writeGoogle({ token_uri: 'https://oauth2.example.test/token' }), value: 'https://oauth2.example.test/token', expected: false },
      { label: 'scopes in google-token.json', setup: () => writeGoogle({ scopes: ['https://www.example.test/auth/drive'] }), value: 'https://www.example.test/auth/drive', expected: false },
      // Credentials.
      { label: 'password', setup: () => writeSecrets(['SAMPLE_PASSWORD=Plumtree!4471']), value: 'Plumtree!4471', expected: true },
      { label: 'opaque id', setup: () => writeSecrets(['SAMPLE_CLIENT_ID=zq81kd02mmxa7719']), value: 'zq81kd02mmxa7719', expected: true },
      { label: 'e-mail address', setup: () => writeSecrets(['PA_USER_NAME=marigolda@example.test']), value: 'marigolda@example.test', expected: true },
      { label: '10-digit number', setup: () => writeSecrets(['PA_USER_NAME=1234567890']), value: '1234567890', expected: true },
      { label: 'web address', setup: () => writeSecrets(['PA_BRIEFS_DIR=https://www.example.test/auth/drive']), value: 'https://www.example.test/auth/drive', expected: true },
      { label: 'GOOD_NAME with digits in value', setup: () => writeSecrets(['GOOD_NAME=abc12345']), value: 'abc12345', expected: true },
      { label: 'credential word in name', setup: () => writeSecrets(['PROVIDER_TOKEN_NAME=Marigolda']), value: 'Marigolda', expected: true },
      { label: 'unknown key note in relogin-runs.json', setup: () => writeAuth('relogin-runs.json', { note: 'unlisted-note-value' }), value: 'unlisted-note-value', expected: true },
      { label: 'requested_by in notion.json', setup: () => writeAuth('notion.json', { requested_by: 'voice-inbox' }), value: 'voice-inbox', expected: true },
      { label: 'same value as ordinary and credential', setup: () => writeSecrets(['PA_USER_NAME=Marigolda', 'SAMPLE_PASSWORD=Marigolda']), value: 'Marigolda', expected: true },
      { label: 'generic token shape', setup: () => undefined, value: genericToken, expected: true, twice: true },
      // Values that look like settings but carry a credential (refute check on 88a6d83).
      { label: 'command line with a password argument', setup: () => writeSecrets(['SAMPLE_SYNC_CMD=C:/Tools/sync.exe --user bob --password Plumtree!4471']), value: 'C:/Tools/sync.exe --user bob --password Plumtree!4471', expected: true },
      { label: 'curl command with a header', setup: () => writeSecrets(['SAMPLE_API_CMD=/usr/bin/curl -H "X-Auth: 9f8e7d6c5b4a32109f8e7d6c" api.example.test']), value: '/usr/bin/curl -H "X-Auth: 9f8e7d6c5b4a32109f8e7d6c" api.example.test', expected: true },
      { label: 'webhook path with an id segment', setup: () => writeSecrets(['SAMPLE_WEBHOOK_PATH=/services/T0FAKE000/B0FAKE000/Zx9qLm3nPv8rTs2uWy5aBc7d']), value: '/services/T0FAKE000/B0FAKE000/Zx9qLm3nPv8rTs2uWy5aBc7d', expected: true },
      { label: 'bot base with a token', setup: () => writeSecrets(['SAMPLE_BOT_BASE=/bot123456789:AAHfakefakefakefakefake/']), value: '/bot123456789:AAHfakefakefakefakefake/', expected: true },
      { label: 'protocol-relative hook base', setup: () => writeSecrets(['SAMPLE_HOOK_BASE=//hooks.example.test/catch/1234567/q8w7e6r5t4y3']), value: '//hooks.example.test/catch/1234567/q8w7e6r5t4y3', expected: true },
      { label: 'password word inside the name', setup: () => writeSecrets(['DBPASSWORD_NAME=correct horse battery staple']), value: 'correct horse battery staple', expected: true },
      { label: 'passwd word inside the name', setup: () => writeSecrets(['MASTERPASSWD_PATH=/Plumtree-Harbor-77']), value: '/Plumtree-Harbor-77', expected: true },
      { label: 'topic word inside the name', setup: () => writeSecrets(['NTFY_TOPIC_NAME=violet-anchor-hidden-lantern']), value: 'violet-anchor-hidden-lantern', expected: true },
    ];

    for (const row of rows) {
      cleanHome();
      row.setup();
      resetRedactCache();
      assert.equal(containsCredential(row.value), row.expected, row.label);
      if (row.twice) assert.equal(containsCredential(row.value), row.expected, `${row.label} (second call)`);
    }

    // In logs an ordinary secrets.env setting is still masked; an auth-file
    // field marked ordinary is left readable.
    cleanHome();
    writeSecrets(['PA_USER_NAME=Marigolda']);
    writeAuth('relogin-runs.json', { runs: [{ requested_by: 'voice-inbox' }] });
    resetRedactCache();
    assert.equal(redactSecrets('Marigolda voice-inbox'), '<redacted:PA_USER_NAME> voice-inbox');
  });
});
