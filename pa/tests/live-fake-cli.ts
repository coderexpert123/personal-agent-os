/**
 * A stand-in for the claude CLI on stream-json input, as measured on 2.1.358:
 *  - with --replay-user-messages every message it takes in is printed back with
 *    its uuid, the prompt too;
 *  - a message is taken in between two steps, or after the result, where it
 *    starts another turn;
 *  - it exits once its input is closed and it has nothing left to do.
 * Files in PA_HOME steer it: finish (end the turn), crash-<name> (exit 3), deaf (take
 * nothing in until the turn ends), silent (print nothing after taking a message
 * in), resumed (an empty result before the prompt, as after a killed background
 * task), meta (the first result ends with a [PA_META] line), linger (stay after the
 * input is closed), bad (an error result, then only wait for the end of its input).
 */
export const FAKE_LIVE_CLI = [
  "const fs = require('fs'); const home = process.env.PA_HOME;",
  "const on = (f) => fs.existsSync(home + '/' + f);",
  "const say = (o) => fs.writeSync(1, JSON.stringify(o) + '\\n');",
  "const replay = process.argv.includes('--replay-user-messages');",
  "const me = process.argv[2] || 'claude';",
  "let queue = [], taken = [], working = false, open = true, quiet = false, broken = false, rest = '';",
  "const take = () => {",
  "  for (const m of queue.splice(0)) {",
  "    taken.push(m.message.content);",
  "    fs.appendFileSync(home + '/taken.log', JSON.stringify({ me, pid: process.pid, text: m.message.content }) + '\\n');",
  "    if (replay) say({ type: 'user', isReplay: true, uuid: m.uuid, message: m.message, session_id: 'sess-live' });",
  "    if (taken.length > 1 && on('silent')) quiet = true;",
  "  }",
  "};",
  "process.stdin.on('data', (d) => {",
  "  rest += d; const lines = rest.split('\\n'); rest = lines.pop();",
  "  for (const l of lines) if (l.trim()) queue.push(JSON.parse(l));",
  "});",
  "process.stdin.on('end', () => { open = false; });",
  "say({ type: 'system', subtype: 'init', session_id: 'sess-live' });",
  "let wait = 0;",
  "if (on('resumed')) { wait = 6; say({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, session_id: 'sess-live', result: '' }); }",
  "setInterval(() => {",
  "  if (on('crash-' + me)) process.exit(3);",
  "  if (wait-- > 0) return;",
  "  if (!working) {",
  "    if (queue.length > 0 && !broken) { working = true; take(); return; }",
  "    if (!open && !on('linger')) process.exit(0);",
  "    return;",
  "  }",
  "  if (on('bad')) { working = false; broken = true; say({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'broken' }); return; }",
  "  if (on('finish')) {",
  "    working = false;",
  "    say({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } });",
  "    say({ type: 'result', subtype: 'success', is_error: false, session_id: 'sess-live', result: 'ANSWER[' + me + ']: ' + taken.join(' + ') + (on('meta') && taken.length === 1 ? '\\n[PA_META]: {}' : '') });",
  "    return;",
  "  }",
  "  if (!on('deaf')) take();",
  "  if (!quiet) say({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } });",
  "}, 50);",
].join('\n');
