import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PEER_LINE_MAX_CHARS, peerRequestLine, readPeerBody, withSenderConversation } from '../src/lib/bus-peer-text.js';

describe('bus peer readable text', () => {
  it('names the sending conversation and quotes the message', () => {
    const body = withSenderConversation('GitHub  page', '## Please check\n- the **main** page');
    assert.deepEqual(readPeerBody(body), { about: 'GitHub page', text: '## Please check\n- the **main** page' });
    assert.equal(peerRequestLine('work', 'opened', body), 'Your work assistant (“GitHub page”) asks: Please check the main page');
    assert.equal(peerRequestLine('personal', 'answer', 'Done.'), 'Your personal assistant answered: Done.');
  });

  it('stays unnamed without a label and within the line cap', () => {
    assert.equal(withSenderConversation(null, 'x'), 'x');
    assert.ok(peerRequestLine('work', 'further', withSenderConversation('a'.repeat(200), 'word '.repeat(200))).length <= PEER_LINE_MAX_CHARS);
  });
});
