#!/usr/bin/env python3
"""Readable records of live mode sessions from the live mode log. Read-only.

live_review.py show <session> [<session>...]   | show --from ISO --to ISO
live_review.py list [--days N]
"""
import argparse
import json
import os
import sys
from collections import Counter
from datetime import datetime, timedelta, timezone

CLIP = 400
HEARD_NOTHING_MIN_SECONDS = 5
# One piece can be logged twice within a second or two.
REPEAT_AFTER_SECONDS = 30
STOP_WHO = ('stop_job', 'end_session')
STOP_ROUTES = ('stop_job', 'end')
# Not shown: model and ears are machinery, timing repeats the step rows, noise is in the header.
SKIPPED_KINDS = ('model', 'ears', 'timing', 'noise', 'planner', 'met')


def default_log():
    home = os.environ.get('PA_HOME') or os.path.join(os.path.expanduser('~'), '.pa')
    return os.path.join(home, 'voice-inbox', 'live-mode', 'log.jsonl')


def parse_time(text):
    moment = datetime.fromisoformat(text.replace('Z', '+00:00'))
    return moment if moment.tzinfo else moment.astimezone()


def load_sessions(path):
    """{session id: rows in time order, each with the parsed time under '_t'}."""
    sessions = {}
    with open(path, encoding='utf-8', errors='replace') as handle:
        for line in handle:
            try:
                row = json.loads(line)
                row['_t'] = parse_time(row['at'])
                if isinstance(row['session'], str):
                    sessions.setdefault(row['session'], []).append(row)
            except (ValueError, KeyError, TypeError, AttributeError):
                continue
    for rows in sessions.values():
        rows.sort(key=lambda r: r['_t'])
    return sessions


def noise_row(rows):
    return next((r for r in rows if r.get('kind') == 'noise'), None)


def is_operator(rows):
    """Spoken first words, or nothing heard at all for a while with its sound kept."""
    # The piece heard first (lowest seq) decides: a slow typed test can be logged after what was said next.
    said = [r for r in rows if r.get('kind') == 'utterance']
    first = said[0] if said else None
    for later in said[1:]:
        # A row without a number keeps its place in time.
        if is_number(first.get('seq')) and is_number(later.get('seq')) and later['seq'] < first['seq']:
            first = later
    if first:
        return bool(first.get('mic'))
    noise = noise_row(rows) or {}
    return bool(noise.get('sound')) and number(noise.get('seconds')) >= HEARD_NOTHING_MIN_SECONDS


def is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def number(value):
    return value if is_number(value) else 0


def requests_in(rows):
    """A request is an utterance that was not ignored."""
    return [r for r in rows if r.get('kind') == 'utterance' and r.get('route') != 'ignore']


def sound_of(row):
    """A call's loudness and the room's, with the words: a live voice does not give the same pair twice."""
    mic = row.get('mic')
    if row.get('kind') != 'utterance' or not isinstance(mic, str) or not mic.startswith('call level='):
        return None
    return (mic, str(row.get('heard', '')))


def first_heard(sessions):
    """{sound: (time, session)} of the first time each sound was logged."""
    first = {}
    for session, rows in sessions.items():
        for row in rows:
            key = sound_of(row)
            if key and (key not in first or row['_t'] < first[key][0]):
                first[key] = (row['_t'], session)
    return first


def clip(value):
    """One field on one line: a log value can never fake a line of the record."""
    if isinstance(value, list):
        value = '; '.join(str(v) for v in value)
    elif isinstance(value, dict):
        value = json.dumps(value, ensure_ascii=False)
    text = ' '.join(str(value).split())
    return text if len(text) <= CLIP else text[:CLIP] + '...'


def clock(moment):
    return moment.astimezone().strftime('%H:%M:%S')


def stamp(moment):
    return moment.astimezone().strftime('%Y-%m-%d %H:%M:%S')


def length_of(rows):
    seconds = int((rows[-1]['_t'] - rows[0]['_t']).total_seconds())
    return '%dm %02ds' % divmod(seconds, 60)


def event_lines(row):
    kind = row.get('kind')
    at = clock(row['_t'])
    if kind == 'utterance':
        head = '%s SAID' % at
        if 'seq' in row:
            head += ' #%s' % clip(row['seq'])
        head += ' "%s"' % clip(row.get('heard', ''))
        head += ''.join(' %s=%s' % (k, clip(row[k])) for k in ('route', 'who', 'sure', 'meant') if k in row)
        return [head] + (['    phone: %s' % clip(row['show'])] if row.get('show') else [])
    if kind == 'listen':
        lines = row.get('lines') if isinstance(row.get('lines'), list) else []
        return ['%s OVERHEARD %s' % (at, clip(line)) for line in lines if str(line).startswith('room')]
    if kind == 'master':
        said = row.get('text') or row.get('why') or ''
        return ['%s MASTER do=%s %s' % (at, clip(row.get('do')), clip(said))]
    if kind == 'step':
        head = '%s STEP %s' % (at, clip(row.get('status', '')))
        if row.get('why'):
            head += ' why="%s"' % clip(row['why'])
        if 'turns' in row:
            head += ' turns=%s' % clip(row['turns'])
        return [head] + ['    %s: %s' % (k, clip(row[k])) for k in ('did', 'steps', 'show') if row.get(k)]
    fields = ' '.join('%s=%s' % (k, clip(v)) for k, v in row.items() if k not in ('at', 'kind', 'session', '_t'))
    return ['%s %s %s' % (at, str(kind).upper(), fields)]


def request_times(rows):
    """[(heard, seconds from the utterance to its last step, step rows)]."""
    asked = []
    steps = {}
    for row in rows:
        if row.get('kind') == 'utterance':
            asked.append(row)
        elif row.get('kind') == 'step' and asked:
            same = [u for u in asked if u.get('heard') == row.get('heard')]
            real = [u for u in asked if u.get('route') != 'ignore']
            owner = (same or real or asked)[-1]
            steps.setdefault(id(owner), []).append(row)
    return [(u.get('heard', ''), (steps[id(u)][-1]['_t'] - u['_t']).total_seconds(), len(steps[id(u)]))
            for u in asked if id(u) in steps]


def print_session(session, rows, heard_first):
    on_mac = ' on the Mac' if any(row.get('device') == 'mac' for row in rows) else ''
    print('=== %s (%s)%s ===' % (session, 'operator' if is_operator(rows) else 'test', on_mac))
    print('Start %s  end %s  length %s' % (stamp(rows[0]['_t']), stamp(rows[-1]['_t']), length_of(rows)))
    noise = noise_row(rows)
    fields = ('seconds', 'pieces', 'room', 'room_most', 'loud_seconds', 'sound')
    print('Room noise: %s' % (' '.join('%s=%s' % (k, clip(noise[k])) for k in fields if k in noise)
                              if noise else 'not recorded'))
    fingers = Counter()

    def flush():
        if fingers:
            detail = ', '.join('%s %d' % (name, n) for name, n in fingers.most_common())
            print('    fingers: %d (%s)' % (sum(fingers.values()), detail))
            fingers.clear()

    for row in rows:
        kind = row.get('kind')
        if kind == 'finger':
            fingers[clip(row.get('did', '?'))] += 1
            continue
        if kind in SKIPPED_KINDS:
            continue
        if kind == 'step':
            flush()
        for line in event_lines(row):
            print(line)
        earlier = heard_first.get(sound_of(row))
        if earlier and row['_t'] - earlier[0] >= timedelta(seconds=REPEAT_AFTER_SECONDS):
            print('    SAME RECORDING as %s (%s): likely a test played it into the phone, not the person'
                  % (clip(earlier[1]), stamp(earlier[0])))
    flush()
    times = request_times(rows)
    if times:
        print('Time per request:')
        for heard, seconds, count in times:
            print('    %.1fs (%d step rows) "%s"' % (seconds, count, clip(heard)))
    print()


def print_summary(shown):
    rows = [r for group in shown for r in group]
    steps = [r for r in rows if r.get('kind') == 'step']
    statuses = Counter(clip(r.get('status', '?')) for r in steps)
    whys = Counter(clip(r.get('why') or '(none)') for r in steps if r.get('status') == 'handed_back')
    thinks = [r['ms']['think'] for r in steps if isinstance(r.get('ms'), dict) and number(r['ms'].get('think'))]
    stops = sum(1 for r in rows if r.get('kind') == 'utterance'
                and (r.get('who') in STOP_WHO or r.get('route') in STOP_ROUTES))
    print('=== Summary ===')
    print('Sessions: %d' % len(shown))
    print('Requests: %d' % sum(len(requests_in(group)) for group in shown))
    print('Steps by status: %s' % (', '.join('%s %d' % kv for kv in statuses.most_common()) or 'none'))
    print('Handed back:%s' % ('' if whys else ' none'))
    for why, n in whys.most_common():
        print('    %d x %s' % (n, why))
    print('Unusable replies: %d' % sum(1 for r in rows if r.get('kind') == 'unusable'))
    if thinks:
        print('Think time: average %d ms, longest %d ms' % (round(sum(thinks) / len(thinks)), max(thinks)))
    else:
        print('Think time: not recorded')
    print('Stops said by the person: %d' % stops)


def fail(message):
    print(message, file=sys.stderr)
    return 2


def show(args, sessions):
    ranged = args.since or args.until
    if bool(args.sessions) == bool(ranged):
        return fail('Give either session ids or --from/--to.')
    if args.sessions:
        unknown = [s for s in args.sessions if s not in sessions]
        if unknown:
            return fail('Unknown session: %s' % ', '.join(unknown))
        chosen = args.sessions
    else:
        try:
            since = parse_time(args.since) if args.since else None
            until = parse_time(args.until) if args.until else None
        except ValueError:
            return fail('--from and --to take ISO times, e.g. 2026-12-28T09:00:00Z.')
        chosen = sorted(
            (s for s, rows in sessions.items() if is_operator(rows)
             and (since is None or rows[-1]['_t'] >= since) and (until is None or rows[0]['_t'] <= until)),
            key=lambda s: sessions[s][0]['_t'])
        if not chosen:
            print('No sessions of the operator in that time.')
            return 0
    heard_first = first_heard(sessions)
    for session in chosen:
        print_session(session, sessions[session], heard_first)
    print_summary([sessions[s] for s in chosen])
    return 0


def list_sessions(args, sessions):
    floor = datetime.now(timezone.utc) - timedelta(days=args.days) if args.days is not None else None
    for session, rows in sorted(sessions.items(), key=lambda kv: kv[1][0]['_t']):
        if floor and rows[-1]['_t'] < floor:
            continue
        noise = noise_row(rows)
        seconds = number((noise or {}).get('seconds')) or int((rows[-1]['_t'] - rows[0]['_t']).total_seconds())
        print('%s  %s  %ds  %s  requests=%d' % (
            session, stamp(rows[0]['_t']), seconds, 'operator' if is_operator(rows) else 'test', len(requests_in(rows))))
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description='Readable records of live mode sessions.')
    commands = parser.add_subparsers(dest='command', required=True)
    shower = commands.add_parser('show')
    shower.add_argument('sessions', nargs='*')
    shower.add_argument('--from', dest='since')
    shower.add_argument('--to', dest='until')
    lister = commands.add_parser('list')
    lister.add_argument('--days', type=int)
    for command in (shower, lister):
        command.add_argument('--log', help='log file (default: <PA_HOME>/voice-inbox/live-mode/log.jsonl)')
    args = parser.parse_args(argv)
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding='utf-8', errors='replace')
    path = args.log or default_log()
    try:
        sessions = load_sessions(path)
    except OSError as error:
        return fail('Cannot read the log %s: %s' % (path, error.strerror))
    return (show if args.command == 'show' else list_sessions)(args, sessions)


if __name__ == '__main__':
    try:
        code = main()
        sys.stdout.flush()
        sys.exit(code)
    except BrokenPipeError:
        # "| head" closed the pipe.
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
        sys.exit(0)
