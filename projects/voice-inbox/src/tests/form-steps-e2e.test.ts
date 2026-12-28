/**
 * A form with a choice, a text and a file step, end to end: the real ledger
 * call creates it, the real public/app.js card answers it, and the real
 * answer route stores it.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FORM_FILE_EXTENSIONS } from '../contracts.js';
import { createRouter, type ApiRequest, type RouteDeps } from '../routes.js';
import { createInputRequest, createTask, openLedger, transitionTask, upsertTenant } from '../ledger.js';
import { createSession } from '../identity.js';

process.env.VOICE_INBOX_JWT_SECRET = 'vi-test-jwt-secret-form-steps';

const SRC = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'app.js'), 'utf8');

const CHOICE = {
  id: 'colour', title: 'Which colour?', decide: 'Sets the sign colour.',
  options: [{ label: 'Green', note: 'Calm.' }, { label: 'Red', note: 'Loud.' }],
};
const TEXT = { id: 'words', title: 'What should it say?', decide: 'The sign wording.', type: 'text' };
const FILE = { id: 'logo', title: 'Your logo', decide: 'Printed at the top.', type: 'file' };

function makeFixture(steps: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-form-steps-'));
  const db = openLedger(join(dir, 'ledger.sqlite'));
  writeFileSync(join(dir, 'telegram-topic-names.json'), '{}', 'utf8');
  const deps: RouteDeps = {
    db,
    config: { port: 8787, inboxTopic: '-1001234567890_0', sessionTtlHours: 168, pairingTtlMinutes: 10, minAudioBytes: 8192 },
    repoRoot: '/repo',
    pairingCodesPath: join(dir, 'pairing-codes.json'),
    routeQueuePath: join(dir, 'route-queue.jsonl'),
    topicNamesPath: join(dir, 'telegram-topic-names.json'),
    answersDir: join(dir, 'answers'),
    filesDir: join(dir, 'files'),
    pushStorageDir: join(dir, 'push-storage'),
  };
  const handle = createRouter(deps);
  const tenant = upsertTenant(db, { telegramUserId: 424242, telegramChatId: -1001234567890, displayName: 'Op' });
  const auth = `Bearer ${createSession(db, tenant.tenant_id, 168).token}`;
  const task = createTask(db, tenant.tenant_id, { source: 'text', requestText: 'Ask me' });
  transitionTask(db, tenant.tenant_id, task.task_id, 'routed', { eventKind: 'task.routed' });
  transitionTask(db, tenant.tenant_id, task.task_id, 'running', { eventKind: 'task.progress', eventPayload: { step: 'ask' } });
  const { request } = createInputRequest(db, tenant.tenant_id, task.task_id, {
    kind: 'form', prompt: 'Please answer', params: { steps } as never,
  });
  const path = `/api/v1/tasks/${task.task_id}/inputs/${request.request_id}`;
  const post = (body: Buffer, contentType: string) => {
    const url = new URL(path, 'http://127.0.0.1');
    const req: ApiRequest = {
      method: 'POST', pathname: url.pathname, query: url.searchParams,
      headers: { authorization: auth, 'content-type': contentType }, body, remoteAddress: '203.0.113.9',
    };
    return handle(req);
  };
  const filesDir = join(dir, 'files', task.task_id);
  return {
    taskId: task.task_id,
    post,
    request: { request_id: request.request_id, kind: 'form', prompt: 'Please answer', params: { steps } },
    stored: () => db.prepare('SELECT * FROM input_requests WHERE request_id = ?').get(request.request_id) as Record<string, unknown>,
    uploads: () => (existsSync(filesDir) ? readdirSync(filesDir).sort() : []),
    cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

/** The stored form answer: `{steps, files}`, read back from where the ledger points. */
function storedAnswer(row: Record<string, unknown>): { steps: Record<string, string>; files: Record<string, string> } {
  return JSON.parse(readFileSync(String(row['answer_pointer']), 'utf8'));
}

async function multipart(fd: FormData): Promise<{ body: Buffer; contentType: string }> {
  const res = new Response(fd);
  return { body: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type')! };
}

// ------------------------------------------------------------ client card --

class El {
  attrs: Record<string, string> = {};
  kids: unknown[] = [];
  listeners: Record<string, Array<() => unknown>> = {};
  dataset: Record<string, string> = {};
  value = '';
  files: unknown[] = [];
  hidden = false;
  disabled = false;
  constructor(public tag: string) {}
  append(...k: unknown[]) {
    for (const c of k.flat(Infinity)) {
      if (c !== null && c !== undefined && c !== false) this.kids.push(c);
    }
  }
  replaceChildren(...k: unknown[]) { this.kids = []; this.append(...k); }
  setAttribute(k: string, v: unknown) { this.attrs[k] = String(v); }
  addEventListener(t: string, fn: () => unknown) { (this.listeners[t] ??= []).push(fn); }
  click() {}
  all(): El[] { return [this, ...this.kids.flatMap((c) => (c instanceof El ? c.all() : []))]; }
  querySelector(sel: string): El | null {
    return this.all().find((e) => (e.attrs['class'] ?? '').split(' ').includes(sel.slice(1))) ?? null;
  }
  text(): string { return this.kids.map((c) => (c instanceof El ? c.text() : String(c))).join(''); }
}

function h(tag: string, attrs: Record<string, unknown> | null, ...children: unknown[]): El {
  const el = new El(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as () => unknown);
    else if (k === 'hidden') el.hidden = true;
    else if (k !== 'dataset') el.attrs[k] = v === true ? '' : String(v);
  }
  el.append(...children);
  return el;
}

function between(start: string, end: RegExp): string {
  const at = SRC.indexOf(start);
  assert.ok(at !== -1, `anchor not found: ${start}`);
  const m = end.exec(SRC.slice(at + 1));
  assert.ok(m, `end not found for: ${start}`);
  return SRC.slice(at, at + 1 + m.index);
}
const NEXT_FN = /\n(?:async )?function \w+\(/;

function renderCard(fetch: unknown, taskId: string, req: unknown): El {
  const source = [
    /class ApiError extends Error \{[\s\S]*?\n\}/.exec(SRC)![0],
    between('async function api(', NEXT_FN),
    between('function widgetError(', NEXT_FN),
    between('async function submitAnswer(', NEXT_FN),
    between('const FORMSET_DRAFT_PREFIX', /\n\/\*\*\n \* The comparison view's cards/),
    between('const FORM_DRAFT_PREFIX', /\nfunction renderWidgetCard\(/),
    between('function renderWidgetCard(', NEXT_FN),
  ].join('\n');
  const stubs: Record<string, unknown> = {
    h, fetch,
    API: '/api/v1', getToken: () => 'tok', state: { offline: false, choice: new Map() },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setTimeout: (fn: () => void) => { fn(); return 0; },
    document: { createTextNode: (t: string) => t },
    console: { warn: () => {} },
    parseParams: (r: { params: unknown }) => r.params,
    markAnswered: () => {},
    checkIcon: () => null, planeIcon: () => null,
    clearSession: () => {}, showLogin: () => {}, showNotice: () => {}, clearNotice: () => {},
    describeFetchFailure: () => '', clientLogFailure: () => {}, perfNoteResponse: () => {},
    perfNow: () => 0, perfJson: () => {},
  };
  const factory = new Function(...Object.keys(stubs), `${source}\nreturn renderWidgetCard;`);
  const render = factory(...Object.values(stubs)) as (id: string, r: unknown) => El;
  return render(taskId, req);
}

const fire = async (el: El, type: string) => { for (const fn of el.listeners[type] ?? []) await fn(); };
const byLabel = (card: El, label: string) => {
  const el = card.all().find((e) => e.attrs['aria-label'] === label);
  assert.ok(el, `no control labelled ${label}`);
  return el;
};

describe('form with a choice, a text and a file step', () => {
  it('is answered in the app and stored with both texts and the same file bytes', async () => {
    const fx = makeFixture([CHOICE, TEXT, FILE]);
    try {
      const sent: string[] = [];
      const card = renderCard(async (_url: string, init: { body: FormData | string; headers: Record<string, string> }) => {
        const wire = typeof init.body === 'string'
          ? { body: Buffer.from(init.body), contentType: init.headers['Content-Type']! }
          : await multipart(init.body);
        const res = await fx.post(wire.body, wire.contentType);
        sent.push(JSON.stringify(res.body));
        return { status: res.status, ok: res.status < 400, headers: { get: () => null }, json: async () => res.body };
      }, fx.taskId, fx.request);

      assert.match(card.text(), /Sets the sign colour\./);
      await fire(card.all().find((e) => e.dataset['optValue'] === 'Red')!, 'click');
      await fire(byLabel(card, 'Go to next step'), 'click');
      const field = card.all().find((e) => e.attrs['class'] === 'field wizard-escape')!;
      assert.equal(field.attrs['placeholder'], 'Type your answer');
      field.value = 'Open all day';
      await fire(field, 'input');
      await fire(byLabel(card, 'Go to next step'), 'click');
      assert.equal(byLabel(card, 'Submit answers').disabled, true, 'no file picked yet');
      const input = card.all().find((e) => e.attrs['type'] === 'file')!;
      assert.equal(input.attrs['accept'], FORM_FILE_EXTENSIONS.join(','));
      const bytes = Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]);
      input.files = [new File([bytes], 'logo.png', { type: 'image/png' })];
      await fire(input, 'change');
      await fire(byLabel(card, 'Submit answers'), 'click');
      for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));

      const row = fx.stored();
      assert.equal(row['status'], 'answered', sent.join('\n'));
      const answer = storedAnswer(row);
      assert.deepEqual(answer.steps, { colour: 'Red', words: 'Open all day' });
      assert.deepEqual(readFileSync(answer.files['logo']!), bytes);
    } finally {
      fx.cleanup();
    }
  });
});

describe('form file uploads at the route', () => {
  const two = [
    { id: 'front', title: 'Front', decide: 'Front page.', type: 'file' },
    { id: 'back', title: 'Back', decide: 'Back page.', type: 'file' },
  ];

  it('two file steps with the same file name keep both files', async () => {
    const fx = makeFixture(two);
    try {
      const fd = new FormData();
      fd.append('front', new File(['front'], 'scan.pdf'), 'scan.pdf');
      fd.append('back', new File(['back'], 'scan.pdf'), 'scan.pdf');
      const wire = await multipart(fd);
      const res = await fx.post(wire.body, wire.contentType);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const { files } = storedAnswer(fx.stored());
      assert.equal(readFileSync(files['front']!, 'utf8'), 'front');
      assert.equal(readFileSync(files['back']!, 'utf8'), 'back');
      assert.notEqual(basename(files['front']!), basename(files['back']!));
    } finally {
      fx.cleanup();
    }
  });

  it('a refused upload says why in plain words and leaves no file behind', async () => {
    const cases: Array<[string, Buffer | string, number, RegExp]> = [
      ['virus.exe', 'x', 400, /^This kind of file can’t be sent here\. Allowed: pictures, PDF, Word, text and CSV\.$/],
      ['big.pdf', Buffer.alloc(10_485_761), 413, /^That file is larger than 10 MB\.$/],
    ];
    for (const [name, data, status, message] of cases) {
      const fx = makeFixture(two);
      try {
        const fd = new FormData();
        fd.append('front', new File(['front'], 'scan.pdf'), 'scan.pdf');
        fd.append('back', new File([data as never], name), name);
        const wire = await multipart(fd);
        const res = await fx.post(wire.body, wire.contentType);
        assert.equal(res.status, status);
        assert.match(String((res.body as { message?: string }).message), message);
        assert.deepEqual(fx.uploads(), []);
      } finally {
        fx.cleanup();
      }
    }
    const fx = makeFixture(two); // the answer itself refused: one step has no file
    try {
      const fd = new FormData();
      fd.append('front', new File(['front'], 'scan.pdf'), 'scan.pdf');
      const wire = await multipart(fd);
      const res = await fx.post(wire.body, wire.contentType);
      assert.equal(res.status, 400);
      assert.equal((res.body as { message?: string }).message, 'Choose a file for “Back”.');
      assert.deepEqual(fx.uploads(), []);
    } finally {
      fx.cleanup();
    }
  });

  it('a JSON answer naming a file path is refused', async () => {
    const fx = makeFixture(two);
    try {
      const body = { kind: 'form', answers: {}, files: { front: '/etc/hosts', back: '/etc/hosts' } };
      const res = await fx.post(Buffer.from(JSON.stringify(body)), 'application/json');
      assert.equal(res.status, 400);
      assert.equal((res.body as { error?: string }).error, 'form files are uploads, not JSON');
      assert.equal(fx.stored()['status'], 'pending');
    } finally {
      fx.cleanup();
    }
  });
});
