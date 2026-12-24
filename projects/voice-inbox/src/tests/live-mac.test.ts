/** Live mode on a Mac: the phone's rules in a Mac's words, through the same routes. No network. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MAC_MASTER_STABLE, MAC_TALK_STABLE, macDeps, macQuestions, macReply } from '../live-mac.js';
import { handleVoiceLiveRoute } from '../live-mode-route.js';
import { sortQuestions, TALK_STABLE, type LiveDeps, type LiveReply } from '../live-mode.js';

const said = MAC_TALK_STABLE.replace(/\nLines below that say phone mean this Mac\.$/, '');

describe('live mode on a Mac', () => {
  it('has the phone\'s instructions without the phone, and its own steps', () => {
    assert.doesNotMatch(said, /\bphone\b|Android|sketch|quick settings|recent apps/);
    assert.match(said, /^You run a Mac for one person/);
    assert.match(said, /Go to https:/);
    assert.match(said, /Press the keys cmd\+t/);
    // Five lines are the phone's alone. One more or less means a line was reworded: look at PHONE_ONLY.
    assert.equal(said.split('\n').length, TALK_STABLE.split('\n').length - 5 + 6);
    assert.doesNotMatch(MAC_MASTER_STABLE.replace(/\n[^\n]*$/, ''), /\bphone\b|Android/);
  });

  it('asks Jev about a Mac, and leaves the names of apps alone', () => {
    const asked = macQuestions(sortQuestions([{ label: 'Phone', package: 'com.apple.mobilephone' }, { label: 'Your phone', package: 'x.y' }]));
    assert.doesNotMatch(JSON.stringify({ ...asked, app: null }), /\bphone\b/);
    assert.match(JSON.stringify(asked.app), /Your phone/);
  });

  it('answers a Mac through its own model, takes its picture without full access, and leaves the phone as it was', async () => {
    const thought: Array<{ who: string; stable: string; picture?: string }> = [];
    const deps = (who: string): LiveDeps => ({
      transcribe: async () => null,
      ask: async () => ({ who: { choice: 'question', probabilities: { question: 0.9 } }, meant: { noul: 0.95 }, money: { noul: 0.01 } }),
      think: async (parts) => { thought.push({ who, stable: parts.stable, picture: parts.picture }); return { text: JSON.stringify({ say: 'It is on your phone.' }), by: 'model' }; },
      notes: () => '', toAssistant: async () => true, log: () => undefined, now: () => 1_000_000,
      finger: async () => { throw new Error('a Mac has no finger'); },
    });
    const post = (body: unknown) => handleVoiceLiveRoute({ body: Buffer.from(JSON.stringify(body)) } as never, 'POST', ['voice-live', 'utterance'], 'operator', deps('phone'), () => deps('mac'));
    const one = { text: 'where is my ticket', front_app: 'Notes', screen: '- Text "x"', picture: 'aGVsbG8=', picture_size: '1280x800' };
    const mac = await post({ ...one, session: 'mac-test-1', device: 'mac' });
    assert.equal((mac.body as LiveReply).show, 'It is on your phone.', 'a model may mean a real phone');
    await post({ ...one, session: 'live-test-mac' });
    assert.deepEqual(thought.map((t) => [t.who, t.stable === MAC_TALK_STABLE, t.picture]), [['mac', true, 'aGVsbG8='], ['phone', false, undefined]]);
    assert.equal(macDeps(deps('x')).finger, undefined);
    assert.equal((await handleVoiceLiveRoute({ body: Buffer.from('{"device":"mac"}') } as never, 'POST', ['voice-live', 'ready'], 'member', deps('phone'))).status, 403);
  });

  it('says Mac in the server\'s own lines', () => {
    const reply = macReply({ ok: true, heard: '', route: 'ask', show: 'Shall your assistant on the computer do this instead of the phone: x?', pending: { kind: 'wait', say: "I can't do the rest on the phone: y" } } as LiveReply);
    assert.deepEqual([reply.show, reply.pending?.say], ['Shall your assistant do this instead: x?', "I can't do the rest here: y"]);
  });
});
