// Run: node test/probes/probe-profile-back.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../app/src/main/java/com/personalagentos/voiceinbox/ProfileHistoryPolicy.java', import.meta.url), 'utf8');
const init = source.match(/String BACK_JS =([\s\S]*?);\r?\n/);
assert.ok(init, 'missing native back script');
const back = vm.runInNewContext(`(${init[1]})`);

function press(view, allowed, sameDocument, fail = false) {
  const events = [];
  const page = vm.createContext({
    history: {
      back() { events.push('back'); },
      replaceState(...args) { events.push(JSON.parse(JSON.stringify(args))); },
    },
    clientLog(msg) { events.push(msg); },
    renderView(v) {
      if (fail) throw Error('broken page');
      events.push(v);
    },
  });
  if (sameDocument !== undefined) {
    page.navigation = { currentEntry: { index: 1 }, entries: () => [{ sameDocument }, {}] };
  }
  // app.js is a classic script: its lexical state is not window.state.
  if (view !== undefined) vm.runInContext(`const state={view:${JSON.stringify(view)}}`, page);
  events.push(vm.runInContext(`${back}(${allowed},'native back -> ')`, page));
  return events;
}

const replace = [{ v: 'list', id: null }, ''];
const home = [replace, 'list', 'native back -> home', 'home'];
assert.deepEqual(press('conversation', false, true), home); // bounded history at floor 49
assert.deepEqual(press('settings', true, false), home); // previous document, even on same host
assert.deepEqual(press('archive', true), home); // no Navigation API
assert.deepEqual(press('settings', true, true), ['back', 'native back -> pop', 'pop']);
for (const root of ['list', 'login', undefined]) assert.deepEqual(press(root, true, true), ['exit']);
assert.deepEqual(press('conversation', false, true, true), [replace, 'native back -> error', 'error']);
console.log('PASS - native profile back');
