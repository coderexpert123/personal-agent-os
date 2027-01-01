"""live_review.py, run as a real process over a made-up log."""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts' / 'live_review.py'
SPOKEN, TYPED, DEAF = 'live-spoken00-0001', 'live-typed000-0002', 'live-deaf0000-0003'


def row(at, kind, session=SPOKEN, **fields):
    return {'at': '2026-12-28T09:%sZ' % at, 'kind': kind, 'session': session, **fields}


ROWS = [
    row('00:00.000', 'utterance', seq=1, heard='open the garden app', route='job', who='open_app', sure=0.9,
        meant=1, mic='call level=900 room=4'),
    row('00:01.000', 'model', by='some-model', ms=900),
    row('00:02.000', 'ears', ms=100),
    row('00:03.000', 'step', heard='open the garden app', status='opened', why='', turns=1,
        show='Opening it', steps=['Tap Garden'], ms={'think': 1000}),
    row('00:04.000', 'finger', did='tap', x=1, y=2),
    row('00:05.000', 'finger', did='swipe', x=1, y=2),
    row('00:06.000', 'listen', lines=['room 0.2 did you feed the parrot', 'PHONE 0.9 water the fern']),
    row('00:07.000', 'step', heard='open the garden app', status='handed_back', why='not on this screen',
        turns=2, show='x' * 500, ms={'think': 3000}),
    row('00:08.000', 'unusable', by='some-model', reply='{"press": true}'),
    row('00:09.000', 'master', do='answer', text='The garden app is open.'),
    row('00:10.000', 'utterance', seq=2, heard='stop', route='stop_job', who='stop_job', mic='call'),
    row('00:12.000', 'noise', seconds=12, room=3, room_most=40, pieces=2, loud_seconds=0),
    row('01:00.000', 'utterance', TYPED, heard='open the kettle app', route='job'),
    row('01:05.000', 'noise', TYPED, seconds=5),
    row('02:00.000', 'noise', DEAF, seconds=9, sound='unheard.wav'),
]


@pytest.fixture
def home(tmp_path):
    folder = tmp_path / 'voice-inbox' / 'live-mode'
    folder.mkdir(parents=True)
    lines = [json.dumps(r) for r in ROWS]
    lines.insert(3, '{"broken')
    (folder / 'log.jsonl').write_text('\n'.join(lines) + '\n', encoding='utf-8')
    return tmp_path


def run(home, *args):
    env = {**os.environ, 'PA_HOME': str(home), 'TZ': 'UTC'}
    return subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, encoding='utf-8', env=env)


def test_show_gives_a_readable_record(home):
    done = run(home, 'show', SPOKEN)
    assert done.returncode == 0, done.stderr
    out = done.stdout
    assert 'Start 2026-12-28 09:00:00  end 2026-12-28 09:00:12  length 0m 12s' in out
    assert 'room=3 room_most=40' in out
    assert '09:00:00 SAID #1 "open the garden app" route=job who=open_app sure=0.9 meant=1' in out
    assert 'OVERHEARD room 0.2 did you feed the parrot' in out
    assert 'water the fern' not in out
    assert 'MASTER do=answer The garden app is open.' in out
    assert 'STEP handed_back why="not on this screen" turns=2' in out
    assert 'UNUSABLE' in out
    assert 'fingers: 2 (tap 1, swipe 1)' in out
    assert out.index('fingers: 2') < out.index('STEP handed_back')
    assert 'x' * 400 + '...' in out and 'x' * 401 not in out
    assert '7.0s (2 step rows) "open the garden app"' in out
    assert 'MODEL' not in out and 'EARS' not in out


def test_summary_counts(home):
    out = run(home, 'show', SPOKEN).stdout
    summary = out[out.index('=== Summary ==='):]
    assert 'Requests: 2' in summary
    assert 'Steps by status: opened 1, handed_back 1' in summary
    assert '1 x not on this screen' in summary
    assert 'Unusable replies: 1' in summary
    assert 'Think time: average 2000 ms, longest 3000 ms' in summary
    assert 'Stops said by the person: 1' in summary


def test_a_time_range_leaves_out_the_typed_session(home):
    done = run(home, 'show', '--from', '2026-12-28T08:00:00Z', '--to', '2026-12-28T10:00:00Z')
    assert done.returncode == 0, done.stderr
    assert SPOKEN in done.stdout and DEAF in done.stdout
    assert TYPED not in done.stdout


def test_a_typed_test_stays_a_test_when_a_later_spoken_piece_was_logged_first(home):
    race = 'live-race0000-0004'
    extra = [row('03:00.000', 'utterance', race, seq=2, heard='room talk', mic='call'),
             row('03:01.000', 'utterance', race, seq=1, heard='open the kettle app')]
    with open(home / 'voice-inbox' / 'live-mode' / 'log.jsonl', 'a', encoding='utf-8') as handle:
        handle.write(''.join(json.dumps(r) + '\n' for r in extra))
    out = run(home, 'list').stdout
    assert race + '  2026-12-28 09:03:00  1s  test  requests=2' in out


def test_ignored_words_are_not_requests(home):
    with open(home / 'voice-inbox' / 'live-mode' / 'log.jsonl', 'a', encoding='utf-8') as handle:
        handle.write(json.dumps(row('00:11.000', 'utterance', seq=3, heard='cool', route='ignore', mic='call')) + '\n')
    assert 'Requests: 2' in run(home, 'show', SPOKEN).stdout


def test_words_without_a_piece_number_keep_their_place(home):
    bare = 'live-bare0000-0005'
    extra = [row('04:00.000', 'utterance', bare, heard='open the kettle app'),
             row('04:01.000', 'utterance', bare, seq=1, heard='room talk', mic='call')]
    with open(home / 'voice-inbox' / 'live-mode' / 'log.jsonl', 'a', encoding='utf-8') as handle:
        handle.write(''.join(json.dumps(r) + '\n' for r in extra))
    assert bare + '  2026-12-28 09:04:00  1s  test  requests=2' in run(home, 'list').stdout


def test_unknown_session_exits_2(home):
    done = run(home, 'show', 'live-nothing0-0000')
    assert done.returncode == 2
    assert 'Unknown session: live-nothing0-0000' in done.stderr


def test_list_marks_operator_and_test(home):
    done = run(home, 'list', '--log', str(home / 'voice-inbox' / 'live-mode' / 'log.jsonl'))
    assert done.stdout.splitlines() == [
        SPOKEN + '  2026-12-28 09:00:00  12s  operator  requests=2',
        TYPED + '  2026-12-28 09:01:00  5s  test  requests=1',
        DEAF + '  2026-12-28 09:02:00  9s  operator  requests=0',
    ]


def test_a_recording_heard_again_is_marked(home):
    """A test once played one recording into the phone four times; the review reported them as the person's questions."""
    first, again = 'live-first000-0006', 'live-again000-0007'
    sound = dict(heard='will it rain', route='done', mic='call level=2715 room=78')
    extra = [row('05:00.000', 'utterance', first, seq=1, **sound),
             row('05:00.200', 'utterance', first, seq=2, **sound),
             row('06:00.000', 'utterance', again, seq=1, **sound),
             row('06:30.000', 'utterance', again, seq=2, heard='something else', route='done',
                 mic='call level=2715 room=78')]
    with open(home / 'voice-inbox' / 'live-mode' / 'log.jsonl', 'a', encoding='utf-8') as handle:
        handle.write(''.join(json.dumps(r) + '\n' for r in extra))
    mark = 'SAME RECORDING as ' + first + ' (2026-12-28 09:05:00)'
    assert run(home, 'show', again).stdout.count(mark) == 1
    assert 'SAME RECORDING' not in run(home, 'show', first).stdout
    assert 'SAME RECORDING' not in run(home, 'show', SPOKEN).stdout


def test_a_mac_session_says_so_in_its_header_only(home):
    mac, phone_only = 'live-maconly0-0008', SPOKEN
    before = run(home, 'show', phone_only).stdout
    extra = [row('07:00.000', 'utterance', mac, seq=1, heard='open notes', route='job', mic='call', device='mac'),
             row('07:01.000', 'step', mac, heard='open notes', status='opened', turns=1)]
    with open(home / 'voice-inbox' / 'live-mode' / 'log.jsonl', 'a', encoding='utf-8') as handle:
        handle.write(''.join(json.dumps(r) + '\n' for r in extra))
    lines = run(home, 'show', mac).stdout.splitlines()
    assert lines[0] == '=== %s (operator) on the Mac ===' % mac
    assert lines[1].startswith('Start 2026-12-28 09:07:00')
    assert sum('on the Mac' in line for line in lines) == 1
    assert before.splitlines()[0] == '=== %s (operator) ===' % phone_only
    assert 'on the Mac' not in run(home, 'show', phone_only).stdout
