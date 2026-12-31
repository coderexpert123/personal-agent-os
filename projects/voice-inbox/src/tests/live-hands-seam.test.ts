/**
 * The hand-over from this server to a program: the real LiveHands, the real engine with its child process and prelude. judge()
 * in a program is true or false by how sure the server's small model is.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Engine } from '../live-engine.js';
import { LiveHands } from '../live-hands.js';
import type { HandsAnswer, HandsItem, HandsProvider, HandsWorld } from '../live-hands-types.js';
import { resolvePythonCommand } from '../python-command.js';

const SESSION = 'mac-seam';

for (const [sure, said] of [[0.9, 'true'], [0.79, 'false']] as const) {
  it('judge() is ' + said + ' for sure ' + sure, async () => {
    const asked: string[] = [];
    const says = ['{"note": "Looking"}\nreturn typeof (await judge("has it opened?", "Doors are open")) + " " + (await judge("has it opened?", "Doors are open"));', '{"done": "seen", "finished": true}'];
    const provider: HandsProvider = {
      id: 'scripted', pictures: false, ready: () => true, failed: () => undefined,
      open: async () => ({ name: 'scripted', over: false, close: () => undefined, say: async (text) => { asked.push(text); return says.shift() ?? null; } }),
    };
    const world: HandsWorld = {
      providers: () => [provider],
      ask: async () => ({ q: { noul: sure } }),
      clean: async () => (text) => text,
      engine: (host) => new Engine(host),
      log: () => undefined,
      now: () => Date.now(),
    };
    const hands = new LiveHands(world);
    const open = hands.begin({ session: SESSION, task: 'look', moving: false, values: {}, notes: {}, request: 'look', heard: 'look', trail: [], turns: 0, lacks: [], free: async () => false });
    try {
      for (let answer; ;) {
        const message = await hands.post(SESSION, { job: open.job, ...(answer ? { answer } : {}) }, false);
        answer = undefined;
        if ('end' in message) break;
        if ('op' in message) answer = { id: message.op.id, ok: true, ms: 0, data: { app: 'shop.example', w: 800, h: 600, items: [], outline: '- Text "Doors are open"' } };
      }
      assert.ok(asked[1]!.includes('RETURNED: boolean ' + said), asked[1]);
    } finally { hands.end(SESSION, 'over'); }
  });
}

it('a press that looks like another one than their yes was for ends the program, and the next message says why', async () => {
  const asked: string[] = [];
  const program = '{"approve": [{"label": "Delete", "when": "the picnic draft"}]}\nawait press("Delete");\nreturn "gone";';
  const says = [program, program, '{"done": "left", "finished": true}'];
  const provider: HandsProvider = {
    id: 'scripted', pictures: false, ready: () => true, failed: () => undefined,
    open: async () => ({ name: 'scripted', over: false, close: () => undefined, say: async (text) => { asked.push(text); return says.shift() ?? null; } }),
  };
  const world: HandsWorld = {
    providers: () => [provider], ask: async () => ({ q: { noul: 0.95 }, fits: { noul: 0.02 } }), clean: async () => (text) => text,
    engine: (host) => new Engine(host), log: () => undefined, now: () => Date.now(),
  };
  const hands = new LiveHands(world);
  const items: HandsItem[] = [{ id: 'e1', role: 'Button', name: 'Delete', x: 100, y: 40, w: 80, h: 20, final: true }];
  const data = { app: 'notes.example', w: 800, h: 600, items, outline: '- Text "Family pictures"\n- Button [e1] "Delete"' };
  const ops: string[] = [];
  let open = hands.begin({ session: SESSION, task: 'tidy up', moving: false, values: {}, notes: {}, request: 'delete the picnic draft', heard: '', trail: [], turns: 0, lacks: [], free: async () => false });
  const drive = async (): Promise<string> => {
    for (let answer; ;) {
      const message = await hands.post(SESSION, { job: open.job, ...(answer ? { answer } : {}) }, false);
      answer = undefined;
      if ('end' in message) return hands.step(SESSION, { job: open.job, status: 'done', why: '', locked: false }).ask?.say ?? '';
      if ('op' in message) { ops.push(message.op.name); answer = { id: message.op.id, ok: true, ms: 0, data }; }
    }
  };
  try {
    assert.match(await drive(), /^Shall I press "Delete"/);
    const task = (hands as unknown as { tasks: Map<string, { ask: { job: string } }> }).tasks.get(SESSION)!;
    open = (hands.yes(SESSION, task.ask.job) as { open: typeof open }).open;
    assert.match(await drive(), /^Shall I still press "Delete".*Family pictures/, 'the second time the person is asked');
    assert.equal(asked.length, 2);
    assert.match(asked[1]!, /YOUR PROGRAM 1 ENDED: .*[\s\S]*Your press of "Delete" was held back: nothing was pressed.*Family pictures/);
    assert.ok(!ops.includes('press'));
  } finally { hands.end(SESSION, 'over'); }
});

// The Mac app's own `elements` answer for ten long paragraphs above two buttons, over a made-up Mac.
const PARAGRAPHS = `
import importlib.util, json, sys
sys.path[:0] = ['.', '../scripts']
# Only the made-up Mac is taken from the Python tests, so pytest itself is not needed here.
sys.modules.setdefault('pytest', __import__('unittest.mock').mock.MagicMock())
import test_live_mac as t
spec = importlib.util.spec_from_file_location('live_mac', '../mac/live_mac.py')
mac = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mac)
mac.time.sleep = lambda s: None
text = lambda i: ('Paragraph %d ' % i + 'lorem ipsum dolor sit amet ' * 80)[:1996 - len(str(i))] + ' END%d' % i  # 2,000 characters
screen = [t.node('TextView', (100, 40 * i, 900, 40 * i + 30), text(i)) for i in range(1, 11)]
screen += [t.node('Button', (100, 500, 200, 540), 'Decline'), t.node('Button', (300, 500, 400, 540), 'Reply')]
_, server, _ = t.channel(mac, t.Page(*screen), t.start(t.yes('Reply')), t.op('elements'))
print(json.dumps(server.answers()[0]['data']))
`;

it('a program reads long paragraphs whole and the model still sees the buttons under them', async () => {
  const data = JSON.parse(execFileSync(resolvePythonCommand(), ['-c', PARAGRAPHS], { cwd: fileURLToPath(new URL('../../tests', import.meta.url)), encoding: 'utf8' }));
  assert.ok(data.outline.length > 14_000, String(data.outline.length));
  const asked: string[] = [];
  const says = ['{"note": "Reading"}\nreturn (await text()).includes("END3") + " " + JSON.stringify(await ui({words: true})).includes("END3");', '{"done": "read", "finished": true}'];
  const provider: HandsProvider = {
    id: 'scripted', pictures: false, ready: () => true, failed: () => undefined,
    open: async () => ({ name: 'scripted', over: false, close: () => undefined, say: async (text) => { asked.push(text); return says.shift() ?? null; } }),
  };
  const world: HandsWorld = {
    providers: () => [provider], ask: async () => ({}), clean: async () => (text) => text,
    engine: (host) => new Engine(host), log: () => undefined, now: () => Date.now(),
  };
  const hands = new LiveHands(world);
  const open = hands.begin({ session: SESSION, task: 'look', moving: false, values: {}, notes: {}, request: 'look', heard: 'look', trail: [], turns: 0, lacks: [], free: async () => false });
  try {
    for (let answer; ;) {
      const message = await hands.post(SESSION, { job: open.job, ...(answer ? { answer } : {}) }, false);
      answer = undefined;
      if ('end' in message) break;
      if ('op' in message) answer = { id: message.op.id, ok: true, ms: 0, data };
    }
    const all = asked.join('\n');
    assert.match(all, /RETURNED: true true/);
    const screen = asked.find((text) => text.includes('THE SCREEN'))!;
    assert.match(screen, /- Button \[\w+\] "Decline"[^]*- Button \[\w+\] "Reply"/);
    assert.ok(!screen.includes('END3'), 'the model gets the shortened lines');
  } finally { hands.end(SESSION, 'over'); }
});

// The server's own start and press, with its names, handed to the Mac app's rules: nine nameless tiles, and one is pressed.
const TILES = `
import importlib.util, json, sys
sys.path[:0] = ['.', '../scripts']
sys.modules.setdefault('pytest', __import__('unittest.mock').mock.MagicMock())
import test_live_mac as t
spec = importlib.util.spec_from_file_location('live_mac', '../mac/live_mac.py')
mac = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mac)
mac.time.sleep = lambda s: None
app = t.Page(t.node('Button', (100, 100, 200, 200)))
_, server, _ = t.channel(mac, app, *json.loads(sys.argv[1]), lacks=())
print(json.dumps([[a['ok'] for a in server.answers()], len(t.clicks(app))]))
`;

for (const knows of [true, false]) {
  it('the Mac app takes the nameless press of a server that was ' + (knows ? '' : 'not ') + 'told it knows ""', async () => {
    const tiles: HandsItem[] = Array.from({ length: 9 }, (_, n) => ({ id: 't' + n, role: 'Button', name: '', x: 150 + (n % 3) * 110, y: 150 + Math.floor(n / 3) * 110, w: 100, h: 100 }));
    const says = ['{"note": "Playing"}\nawait press({x: 150, y: 150}); return "pressed";', '{"done": "played", "finished": true}'];
    const provider: HandsProvider = {
      id: 'scripted', pictures: false, ready: () => true, failed: () => undefined,
      open: async () => ({ name: 'scripted', over: false, close: () => undefined, say: async () => says.shift() ?? null }),
    };
    const world: HandsWorld = {
      providers: () => [provider], clean: async () => (text) => text, engine: (host) => new Engine(host), log: () => undefined, now: () => Date.now(),
      ask: async (request) => Object.fromEntries(Object.keys(request.questions).map((name) => [name, { noul: name === 'places' ? 0.05 : name === 'words' ? 0.01 : name === 'asks' || name === 'one' ? 0.02 : 0.9 }])),
    };
    const hands = new LiveHands(world);
    const open = hands.begin({ session: SESSION, task: 'play', moving: false, values: {}, notes: {}, request: 'play', heard: 'play', trail: [], turns: 0, lacks: [], free: async () => false, ...(knows ? { nameless: true as const } : {}) });
    const forTheMac: unknown[] = [];
    try {
      for (let answer: HandsAnswer | undefined; ;) {
        const message = await hands.post(SESSION, { job: open.job, ...(answer ? { answer } : {}) }, false);
        answer = undefined;
        if ('end' in message) break;
        if ('start' in message) forTheMac.push(message);
        if ('op' in message) {
          if (message.op.name === 'press') forTheMac.push(message);
          answer = { id: message.op.id, ok: true, ms: 0, data: message.op.name === 'elements' ? { app: 'tickets.example', w: 1440, h: 900, items: tiles, outline: '- Text "Tiles"' }
            : { data: 'iVBORw0KGgo=', type: 'png', width: 640, height: 400, left: 0, top: 0, w: 1440, h: 900, age_ms: 0 } };
        }
      }
    } finally { hands.end(SESSION, 'over'); }
    const [start, press] = forTheMac as [{ start: { nameless?: true } }, { op: { args: { names: string[] } } }];
    assert.deepEqual([start.start.nameless, press.op.args.names], knows ? [true, ['']] : [undefined, []]);
    const got = execFileSync(resolvePythonCommand(), ['-c', TILES, JSON.stringify(forTheMac)], { cwd: fileURLToPath(new URL('../../tests', import.meta.url)), encoding: 'utf8' });
    assert.deepEqual(JSON.parse(got), [[true], 1]);
  });
}
