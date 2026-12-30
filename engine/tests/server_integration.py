#!/usr/bin/env python3
"""Runs the real app without audio and attacks its control server.

usage: server_integration.py <VSC Engine binary> <quit_app binary> [<VSC Test Effect.vst3> [<vsc_midi_device binary> [<windows binary>]]]

No audio device, tap or system setting is touched, and the app gets a settings
folder of its own (CFFIXED_USER_HOME, on Linux HOME), so the user's settings are never read or
written. Every block below is a bug that existed before 1.0.
"""
import array, glob, http.client, json, math, os, re, shutil, socket, stat, subprocess, sys, tempfile, threading, time, urllib.parse

APP, QUIT = sys.argv[1], sys.argv[2]
EFFECT = sys.argv[3] if len(sys.argv) > 3 else None
MIDI = sys.argv[4] if len(sys.argv) > 4 else None
WINDOWS = sys.argv[5] if len(sys.argv) > 5 else None
MAC = sys.platform == 'darwin'
SETTINGS = '/Library/Application Support/VSC' if MAC else '/.config/VSC'
ROOT = tempfile.mkdtemp(prefix='vsc-test-')
failures = 0
STARTED = []
STARTS = threading.Semaphore(4)     # one app starts in 0.3 s, but 19 at once keep each other waiting for 5 to 15 s


def check(ok, what, detail=''):
    global failures
    failures += not ok
    print(('ok    ' if ok else 'FAIL  ') + what + ('' if ok else f'   {detail}'), flush=True)


class Engine:
    env = {}

    def __init__(self, name, files=None, expect_up=True, outputs=None, env=None):
        self.env = env or {}
        s = socket.socket(); s.bind(('127.0.0.1', 0)); self.port = s.getsockname()[1]; s.close()
        self.home = os.path.join(ROOT, name)
        self.dir = self.home + SETTINGS
        os.makedirs(self.dir + '/presets', exist_ok=True)
        for k, v in (files or {}).items():
            with open(f'{self.dir}/{k}', 'w') as f: f.write(v)
        self.outputs = outputs
        self.launch(expect_up)

    def launch(self, expect_up=True):
        env = {**os.environ, 'CFFIXED_USER_HOME' if MAC else 'HOME': self.home, 'VSC_TEST_NO_AUDIO': '1', 'VSC_TEST_PORT': str(self.port)}
        env.pop('XDG_CONFIG_HOME', None)
        if getattr(self, 'outputs', None): env['VSC_TEST_OUTPUTS'] = self.outputs
        with STARTS:
            self.p = subprocess.Popen([APP], env={**env, **self.env}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            STARTED.append(self.p)
            up = expect_up and self.wait_up()
        if expect_up and not up:
            raise RuntimeError('engine did not start: ' + ('no answer' if self.p.poll() is None else f'ended with {self.p.returncode}'))

    def wait_up(self, t=20):
        end = time.time() + t
        while time.time() < end and self.p.poll() is None:
            try: self.rq('GET', '/api/presets'); return True
            except OSError: time.sleep(.05)
        return False

    def rq(self, method, path, body=None, headers=None, host=None, t=5):
        h = {'Host': host or f'127.0.0.1:{self.port}', **({'Content-Type': 'application/json'} if body is not None else {}), **(headers or {})}
        c = http.client.HTTPConnection('127.0.0.1', self.port, timeout=t)
        c.request(method, path, json.dumps(body) if isinstance(body, (dict, list)) else body, h)
        r = c.getresponse(); d = r.read(); c.close()
        return r.status, d, dict(r.getheaders())

    def load(self, name):
        with open(f'{self.dir}/{name}') as f: return json.load(f)

    def quit(self, t=8):
        for _ in range(50):                         # an app that has just started cannot be asked yet
            if subprocess.run([QUIT, str(self.p.pid)]).returncode == 0: break
            time.sleep(.1)
        else: print('note  the quit request was not accepted')
        try: self.p.wait(t); return self.p.returncode == 0
        except subprocess.TimeoutExpired:
            out = f'/tmp/vsc-hang-{self.p.pid}.txt'
            if MAC: subprocess.run(['/usr/bin/sample', str(self.p.pid), '1', '-file', out], capture_output=True)
            else:
                with open(out, 'w') as f: subprocess.run(['gdb', '-p', str(self.p.pid), '-batch', '-ex', 'thread apply all bt'], stdout=f, stderr=f)
            print('note  hung, stacks are in ' + out); self.p.kill(); self.p.wait(); return False


BAND = {'type': 0, 'frequency': 1000, 'gainDb': 6, 'q': 1}


def test_requests():
    e = Engine('requests')
    me = f'http://127.0.0.1:{e.port}'
    check(e.rq('POST', '/api/feedback', {'enabled': True}, {'Origin': me})[0] == 200, 'own page may change settings')
    evil = {'Origin': 'https://evil.example'}
    check(e.rq('POST', '/api/feedback', {'enabled': False}, evil)[0] == 403, 'website cannot change settings')
    check(e.rq('POST', '/api/feedback', '{"enabled":false}', {**evil, 'Content-Type': 'text/plain'})[0] == 403, 'nor with a simple request')
    check(json.loads(e.rq('GET', '/api/feedback')[1])['enabled'] is True, 'and nothing was changed')
    check(e.rq('GET', '/api/output-devices', host='evil.example')[0] == 403, 'DNS rebinding cannot read')
    check('Access-Control-Allow-Origin' not in e.rq('GET', '/api/presets', headers={'Origin': 'http://localhost:3000'})[2], 'no CORS grant to other origins')
    ext = {'Origin': 'chrome-extension://abcdef', 'X-VSC-Extension': '1'}
    s, _, h = e.rq('POST', '/api/browser/sync', {'browser': 'chrome', 'tabs': []}, ext)
    check(s == 200 and h.get('Access-Control-Allow-Origin') == ext['Origin'], 'browser extension still syncs', (s, h))
    s, _, h = e.rq('OPTIONS', '/api/browser/sync', headers=ext)
    check(s == 204 and 'X-VSC-Extension' in h.get('Access-Control-Allow-Headers', ''), 'extension preflight', (s, h))
    check(e.rq('POST', '/api/browser/sync', {'browser': 'chrome', 'tabs': []}, evil)[0] == 403, 'website cannot post tabs')

    # A command in the body of a refused request, exactly where the server reads on.
    def hide(line, headers):
        inner = f'POST /api/monitor HTTP/1.1\r\nHost: 127.0.0.1:{e.port}\r\nContent-Type: application/json\r\nContent-Length: 13\r\n\r\n{{"mute":true}}'.encode()
        head = f'{line} HTTP/1.1\r\nHost: 127.0.0.1:{e.port}\r\n{headers}Content-Length: '.encode()
        fill = 4096 - len(head) - 8                       # 8: the number, and two line ends
        with socket.create_connection(('127.0.0.1', e.port), 3) as c:
            got = b''
            try:
                c.sendall(head + b'%04d\r\n\r\n' % (fill + len(inner)) + b' ' * fill + inner)
                while d := c.recv(65536): got += d
            except ConnectionResetError: pass             # closed with the rest unread
            except TimeoutError: got += b'HTTP/1.1 (still open)'
        return got.count(b'HTTP/1.1 ')
    for line, headers in (('POST /api/eq', 'Origin: https://evil.example\r\nContent-Type: text/plain\r\n'), ('POST /api/eq', 'Content-Type: text/plain\r\n'),
                          ('POST /api/browser/sync', 'Content-Type: application/json\r\n'), ('GET /api/eq', '')):
        n = hide(line, headers)
        check(n <= 1 and not json.loads(e.rq('GET', '/api/monitor')[1])['mute'], f'nothing in the body of a refused request is carried out ({line}, {headers[:14].strip() or "no type"})', n)
        e.rq('POST', '/api/monitor', {'mute': False})
    c = http.client.HTTPConnection('127.0.0.1', e.port, timeout=5); c.request('GET', '/api/monitor'); c.getresponse().read(); first = c.sock
    c.request('GET', '/api/monitor'); c.getresponse().read(); check(first is not None and c.sock is first, 'other connections stay open'); c.close()

    for depth in (33, 5000, 200000):
        check(e.rq('POST', '/api/eq', '[' * depth)[0] == 400 and e.p.poll() is None, f'JSON nested {depth} deep is refused')
    check(e.rq('POST', '/api/eq', '{"global":')[0] == 400, 'broken JSON is refused')
    try: big = e.rq('POST', '/api/eq', 'x' * (17 << 20), t=10)[0]
    except OSError: big = 413                       # connection closed while still sending
    check(big == 413 and e.p.poll() is None, 'oversized body is refused', big)

    r = json.loads(e.rq('POST', '/api/eq', {'global': [{**BAND, 'gainDb': 1e9, 'frequency': 1e9, 'q': 1e9}], 'channels': []})[1])['global'][0]
    check(r['gainDb'] <= 24 and r['frequency'] <= 20000 and r['q'] <= 18, 'EQ values are limited', r)
    r = json.loads(e.rq('POST', '/api/settings/ducking', {'enabled': True, 'db': 1e9, 'attackMs': -5, 'triggers': []})[1])
    check(r['ducking']['db'] <= 60.1 and r['ducking']['attackMs'] >= 1, 'ducking values are limited', r.get('ducking'))

    for name in ('../../escape', '~nosuchuser', '~', 'x' * 400):
        e.rq('POST', '/api/presets/save', {'name': name})
    stray = [f for r, _, fs in os.walk(ROOT) for f in fs if 'escape' in f and not r.endswith('/presets')]
    names = json.loads(e.rq('GET', '/api/presets')[1])['presets']
    check(e.rq('GET', '/api/app-mixer/icon?id=1')[0] == 404, 'no icon for an unknown app')
    check(json.loads(e.rq('GET', '/api/setup')[1])['microphone'] in ('granted', 'denied', 'undecided'), 'setup guide gets its state')
    repo = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..')
    versions = {json.load(open(os.path.join(repo, f)))['version'] for f in ('webui/package.json', 'chrome-extension/manifest.json', 'firefox-extension/manifest.json')}
    check({json.loads(e.rq('GET', '/api/settings')[1])['version']} == versions, 'reports its version, the same as interface and extensions')
    check(not stray and len(names) == 4, 'odd preset names stay in the folder and are saved', (stray, names))
    check(e.quit(), 'quits cleanly')


# What the page reads: an object each time, not a text with one inside.
def test_answers_are_objects():
    e = Engine('answers'); here = os.path.dirname(os.path.abspath(__file__)) + '/../Source'; asked = 0
    for p in sorted({p for f in glob.glob(here + '/Control*.cpp') for p in re.findall(r'server->Get \("(/api/[^"]+)"', open(f).read())}):
        s, d, h = e.rq('GET', p)
        if s != 200 or 'json' not in h.get('Content-Type', ''): continue             # needs a question, or is a picture
        asked += 1; r = json.loads(d); check(isinstance(r, dict), f'{p} answers with an object', repr(r)[:80])
    check(asked > 25, 'and that is most of them', asked)
    r = json.loads(e.rq('GET', '/api/audio-settings')[1]); check(isinstance(r, dict) and {'sampleRate', 'bufferSize', 'sampleRates', 'bufferSizes'} <= set(r), 'sample rate and buffer size are in there', r)
    s, d, _ = e.rq('POST', '/api/audio-settings', {'sampleRate': 48000}); check(isinstance(json.loads(d), dict) and e.p.poll() is None, 'also after a change, or an error', (s, d[:80])); e.quit()


def test_changes():
    """Several pages at once: each finds out what the others changed, and which part of the settings it is."""
    e = Engine('changes', files={'presets/Old.json': json.dumps({'global': [BAND], 'channels': []})})
    def marks(): return json.loads(e.rq('GET', '/api/changes')[1])
    def differs(what, path, body, *parts):
        was = marks(); st = e.rq('POST', path, body)[0]; now = marks(); got = {k for k in now if now[k] != was[k]}
        check(st == 200 and set(parts) == got, f'{what} marks {", ".join(parts) or "nothing"}', (st, got))
    for _ in range(200):                                  # the search for plugins at the start is a change, too
        if not json.loads(e.rq('GET', '/api/plugins')[1])['searching']: break
        time.sleep(.05)
    a = marks(); check(a == marks() and len(a) >= 15, 'the marks stay the same while nothing changes', a)
    differs('a filter', '/api/eq', {'global': [BAND], 'channels': [], 'label': 'X'}, 'sound', 'output')      # the name of the correction is shown with the output
    # Changed and back again, between two looks of a page: that is no earlier state, or the page that changed it goes on showing its own.
    for path, there, back, part in (('/api/monitor', {'mono': True}, {'mono': False}, 'monitor'), ('/api/eq/bypass', {'on': True}, {'on': False}, 'sound'), ('/api/routing', {'master': .5}, {'master': 1}, 'routing'),
                                    ('/api/routing/in', {'master': .5}, {'master': 1}, 'routingIn'), ('/api/eq/in/bypass', {'on': True}, {'on': False}, 'mic'), ('/api/settings/ducking', {'enabled': True}, {'enabled': False}, 'settings')):
        was = marks()[part]; e.rq('POST', path, there); e.rq('POST', path, back); check(marks()[part] != was, f'{part}, there and back, has another mark')
    differs('the room', '/api/eq/room', {'global': [BAND], 'channels': []}, 'sound')
    differs('a switch', '/api/eq/bypass', {'on': True}, 'sound')
    differs('the EQ of the microphone', '/api/eq/in', {'global': [BAND], 'channels': []}, 'mic')
    differs('Dim', '/api/monitor', {'dim': True}, 'monitor')
    differs('ducking', '/api/settings/ducking', {'enabled': True, 'db': 9, 'triggers': ['a.b']}, 'settings', 'scenes')
    differs('a scene', '/api/scenes/save', {'name': 'S'}, 'scenes')
    differs('a stored preset', '/api/presets/save', {'name': 'New'}, 'presets')
    differs('a curve', '/api/measurements/curves', {'curves': []}, 'measurements')
    differs('a wire of the microphone', '/api/routing/in', {'matrix': [[True] * 16]}, 'routingIn')
    r = json.loads(e.rq('GET', '/api/routing')[1])
    differs('a wire', '/api/routing', {'matrix': [None, [True, True] + [False] * 14]}, 'routing', 'speakers')
    differs('a fader', '/api/routing', {'inputs': [None, None, {'gain': .5, 'phase': True}]}, 'routing', 'speakers')
    now = json.loads(e.rq('GET', '/api/routing')[1])
    check(now['inputs'][2] == {'gain': .5, 'phase': True} and now['matrix'][1][:2] == [True, True] and now['matrix'][0] == r['matrix'][0] and now['inputs'][:2] == r['inputs'][:2] and now['outputs'] == r['outputs'] and now['master'] == r['master'],
          'a part of Routing leaves the rest alone', now['inputs'][:3])
    # A change that was made for another mode or output, just before a switch.
    def sound(): d = json.loads(e.rq('GET', '/api/eq')[1]); return d['global'], d['bypass'], d['room']['global'], d['room']['on']
    place, a, b = json.loads(e.rq('GET', '/api/eq')[1])['place'], sound(), json.loads(e.rq('GET', '/api/routing')[1])
    late = [e.rq('POST', p, {**body, 'place': 'elsewhere|x'})[0] for p, body in (('/api/eq', {'global': [], 'channels': []}), ('/api/eq/bypass', {'on': not a[1]}), ('/api/eq/room', {'global': [], 'channels': []}), ('/api/eq/room/bypass', {'on': a[3]}), ('/api/routing', {'master': .25}), ('/api/speakers', {'crossover': 120}))]
    check(late == [200] * 6 and a == sound() and b == json.loads(e.rq('GET', '/api/routing')[1]), 'a change for another output changes nothing', (late, a, sound()))
    e.rq('POST', '/api/eq', {'global': [BAND, BAND], 'channels': [], 'place': place}); check(place and len(sound()[0]) == 2, 'one for this output does', place)
    was = marks(); check(e.quit(), 'quits'); e.launch(); check(all(was[k] != v for k, v in marks().items()), 'after a start, all of it is news')

    # Many pages, each with the six connections a browser keeps open.
    held = []
    for _ in range(48):
        c = http.client.HTTPConnection('127.0.0.1', e.port, timeout=5); c.request('GET', '/api/monitor'); c.getresponse().read(); held.append(c)
    t = time.time(); st = e.rq('GET', '/api/changes')[0]; t = time.time() - t; [c.close() for c in held]
    check(st == 200 and t < 1, 'eight pages at once do not keep the ninth waiting', round(t, 2))
    e.quit()


def test_pairing():
    e = Engine('pairing')
    s = json.loads(e.rq('GET', '/api/settings')[1])
    check(s['remote'] is False and s['urls'] == [], 'LAN access is off by default', s)
    check(s['name'] and not s['name'].endswith('.local'), 'the computer has a name for its remotes')
    e.rq('POST', '/api/settings/remote', {'remote': True})
    s, ok = {'urls': []}, 0
    for _ in range(50):                                 # the server moves to the new address meanwhile
        time.sleep(.1)
        try: s = json.loads(e.rq('GET', '/api/settings')[1])
        except OSError: ok = 0; continue
        ok = ok + 1 if s['urls'] else 0
        if ok >= 5: break
    check(s['remote'] and all('?pair=' in u for u in s['urls']), 'pairing links are shown on the Mac', s['urls'])
    token = s['urls'][0].split('=')[1]
    st, d, h = e.rq('GET', '/?pair=' + token)
    # A page, not a redirect: after a click in webmail a redirect counts as coming from there, and the browser keeps the cookie back.
    check(st == 200 and b"location.replace('/')" in d and token.encode() not in d and 'HttpOnly' in h.get('Set-Cookie', '') and 'SameSite=Strict' in h['Set-Cookie'] and token in h['Set-Cookie'],
          'pairing link sets the cookie', (st, d, h))
    check('Set-Cookie' not in e.rq('GET', '/?pair=' + '0' * 32)[2], 'a wrong token does not')
    e.rq('POST', '/api/settings/remote', {'newToken': True})
    check('Set-Cookie' not in e.rq('GET', '/?pair=' + token)[2], 'unpairing makes old links invalid')

    # Through the real network address. Off by default because a firewall such as
    # Little Snitch holds the connection and asks the user. The rules themselves
    # are covered by server_tests.cpp.
    if s['ip'] and os.environ.get('VSC_TEST_LAN'):
        token = json.loads(e.rq('GET', '/api/settings')[1])['urls'][0].split('=')[1]

        def lan(path, cookie=None):
            c = http.client.HTTPConnection(s['ip'], e.port, timeout=30)
            c.request('GET', path, headers={'Cookie': cookie} if cookie else {})
            r = c.getresponse(); d = r.read(); c.close(); return r.status, d
        check(lan('/api/eq')[0] == 401 and lan('/')[0] == 401, 'unpaired device has no access')
        check(lan('/api/eq', 'vsc_pair=' + token)[0] == 200, 'paired device has access')
        check(token.encode() not in lan('/api/settings', 'vsc_pair=' + token)[1], 'the token is not shown to other devices')
    else: print('skip  access over the network (set VSC_TEST_LAN=1)')
    check(e.quit(), 'quits cleanly in LAN mode')
    mode = stat.S_IMODE(os.stat(e.dir).st_mode)
    check(mode & 0o077 == 0, 'other users of the Mac cannot read the token', oct(mode))


def test_storage():
    state = json.dumps({'eq': {'global': [BAND], 'channels': []}, 'routing': {}})
    e = Engine('storage', {'state.json': state})
    check(json.loads(e.rq('GET', '/api/eq')[1])['global'][0]['gainDb'] == 6, 'saved state loads')
    e.rq('POST', '/api/eq', {'global': [{**BAND, 'gainDb': 3}], 'channels': []})
    check(e.quit() and e.load('state.json')['eq']['global'][0]['gainDb'] == 3, 'an edit right before quitting is saved')
    e.launch(); e.quit()                            # a good start leaves a backup
    with open(e.dir + '/state.json', 'w') as f: f.write('{"eq": {"global": [ {"type":')
    e.launch()
    check(json.loads(e.rq('GET', '/api/eq')[1])['global'][0]['gainDb'] == 3, 'damaged state falls back to the last good copy')
    check('damaged' in json.loads(e.rq('GET', '/api/settings')[1]).get('notice', ''), 'and the UI is told')
    check(any('damaged' in f for f in os.listdir(e.dir)), 'the damaged file is kept')
    ts = [threading.Thread(target=lambda i=i: [e.rq('POST', '/api/settings/' + ('autoprofiles' if i % 2 else 'ducking'),
          {'enabled': True, 'triggers': ['a.b']}) for _ in range(20)]) for i in range(8)]
    [t.start() for t in ts]; [t.join() for t in ts]
    s = e.load('settings.json')
    check(s.get('autoProfiles') is True and s.get('ducking', {}).get('triggers') == ['a.b'], 'parallel changes do not lose each other', s)
    e.quit()


def test_microphone_is_not_heard():
    """A preset that wires the microphone to channels 1 and 2 put it on the speakers."""
    def wires(*on): return [[(i, o) in on for o in range(8)] for i in range(16)]
    old = {'eq': {'global': [BAND], 'channels': []}, 'routing': {'matrix': wires((0, 0), (1, 1))}, 'routingIn': {'matrix': wires((0, 0), (0, 1))}}
    e = Engine('mic', {'state.json': json.dumps(old), 'presets/mic.json': json.dumps(old)})
    def mon(): return json.loads(e.rq('GET', '/api/mic-monitor')[1])
    played = [True, True] + [False] * 6
    check(mon() == {'on': False, 'blocked': played}, 'a saved state cannot put the microphone on the output', mon())
    check(json.loads(e.rq('GET', '/api/routing/in')[1])['matrix'] == wires((0, 0), (0, 1)), 'its wires are still loaded')
    e.rq('POST', '/api/presets/load', {'name': 'mic'})
    check(mon() == {'on': False, 'blocked': played}, 'nor can a preset', mon())
    e.rq('POST', '/api/routing', {'matrix': wires((0, 0), (1, 1), (2, 0))})
    check(mon()['blocked'] == [True] * 3 + [False] * 5, 'a channel closes when it is wired to the output', mon())
    e.rq('POST', '/api/mic-monitor', {'on': True})
    check(mon() == {'on': True, 'blocked': [False] * 8}, 'it opens only when asked for', mon())
    e.rq('POST', '/api/input-device', {'uid': 'other'})
    check(mon()['on'] is False, 'another microphone starts unheard')
    e.rq('POST', '/api/mic-monitor', {'on': True}); e.quit(); e.launch()
    check(mon()['on'] is False and mon()['blocked'][0], 'and it is off again after a restart', mon())
    e.quit()

    # As many loudspeakers as an app has channels: those of the microphone are among them.
    lst = ROOT + '/outputs-mic'; open(lst, 'w').write('big|12')
    e = Engine('mic-more', outputs=lst); e.rq('POST', '/api/output-device', {'uid': 'big'}); e.rq('POST', '/api/listening', {'mode': 'multichannel'})
    check(mon()['blocked'] == played, 'the upmix takes only left and right', mon())
    e.rq('POST', '/api/speakers', {'upmix': False}); check(mon()['blocked'] == [i != 3 for i in range(8)], 'without it no channel of the microphone is open that a loudspeaker plays', mon())
    e.rq('POST', '/api/speakers', {'sub': True}); check(mon()['blocked'] == [True] * 8, 'nor with a subwoofer', mon())
    e.rq('POST', '/api/listening', {'mode': 'loudspeakers'}); check(mon()['blocked'] == played, 'until that ends', mon()); e.quit()


def test_headphones_and_loudspeakers():
    """One button swaps output, EQ and name; each side keeps its own."""
    lst = ROOT + '/outputs'
    def plugged(*u):
        with open(lst, 'w') as f: f.write('\n'.join(u))
    plugged('phones', 'monitors', 'tv')
    e = Engine('listening', outputs=lst)
    def eq(g, label): e.rq('POST', '/api/eq', {'global': [{**BAND, 'gainDb': g}], 'channels': [], 'label': label, 'trimDb': -g})
    def out(u): e.rq('POST', '/api/output-device', {'uid': u})
    def go(mode, **kw): s, b, _ = e.rq('POST', '/api/listening', {'mode': mode, **kw}); return s, json.loads(b)
    def now():
        d = json.loads(e.rq('GET', '/api/output-profile')[1]); q = json.loads(e.rq('GET', '/api/eq')[1])
        return d['listening']['now'], d['device'], d['preset'], [b['gainDb'] for b in q['global']], q['trimDb']
    H, L = 'headphones', 'loudspeakers'
    out('phones'); eq(3, 'HD 650')
    check(now() == (H, 'phones', 'HD 650', [3], -3), 'starts as headphones', now())

    # Both on one output: only the EQ changes.
    s, d = go(L)
    check(s == 200 and now() == (L, 'phones', '', [], 0), 'loudspeakers start flat on the same output', now())
    check(d['eq']['global'] == [] and d['listening']['now'] == L, 'the answer has the new EQ')
    eq(5, 'LS50'); go(H)
    check(now() == (H, 'phones', 'HD 650', [3], -3), 'back to the headphone correction', now())
    go(L)
    check(now() == (L, 'phones', 'LS50', [5], -5), 'and to that of the loudspeakers', now())

    # Each on its own output.
    go(L, device='monitors')
    check(now() == (L, 'monitors', 'LS50', [5], -5), 'choosing the output of what plays takes the EQ along', now())
    go(H)
    check(now() == (H, 'phones', 'HD 650', [3], -3), 'the button changes the output, too', now())
    go(L); eq(6, 'LS50 warmer'); go(H); go(L)
    check(now() == (L, 'monitors', 'LS50 warmer', [6], -6), 'changes made meanwhile are kept', now())
    go(H, device='tv')
    check(now()[:2] == (L, 'monitors'), 'choosing the output of the other one changes nothing yet', now())
    go(H)
    check(now() == (H, 'tv', 'HD 650', [3], -3), 'it is used at the next switch', now())
    go(H, device='phones')

    # The button follows the output.
    out('monitors')
    check(now() == (L, 'monitors', 'LS50 warmer', [6], -6), 'choosing the output of the loudspeakers selects them', now())
    out('phones')
    check(now() == (H, 'phones', 'HD 650', [3], -3), 'and the other way round', now())
    out('tv')
    check(now()[:2] == (H, 'tv'), 'a third output changes nothing about it', now())
    out('phones')

    # Something unplugged.
    plugged('phones', 'tv')
    s, d = go(L)
    check(s == 409 and 'Test monitors is not connected' in d.get('error', ''), 'loudspeakers that are not there: says so', d.get('error'))
    check(now() == (H, 'phones', 'HD 650', [3], -3), 'and everything stays as it was', now())
    check(go(L, device='gone')[0] == 409 and go('radio')[0] == 400, 'nonsense is refused')
    plugged('phones', 'monitors')

    # Without settings per output, the button still swaps both.
    e.rq('POST', '/api/settings/autoprofiles', {'enabled': False})
    go(L); check(now() == (L, 'monitors', 'LS50 warmer', [6], -6), 'works without settings per output', now())
    go(H); check(now() == (H, 'phones', 'HD 650', [3], -3), 'in both directions', now())
    e.rq('POST', '/api/settings/autoprofiles', {'enabled': True})
    go(L); time.sleep(.6); e.quit(); e.launch()
    n = now(); check((n[0], *n[2:]) == (L, 'LS50 warmer', [6], -6), 'remembered after a restart', n)
    out('monitors'); go(H)
    check(now() == (H, 'phones', 'HD 650', [3], -3), 'with both sides', now())

    # Three of them. The third starts at the output of the loudspeakers.
    M = 'multichannel'; s, d = go(M)
    check(s == 200 and now()[:2] == (M, 'monitors') and now()[3] == [6], 'multichannel starts at the output of the loudspeakers, with what that has', now())
    eq(1, 'five of them'); go(H); go(M); check(now() == (M, 'monitors', 'five of them', [1], -1), 'and keeps its own', now())
    go(L); check(now() == (L, 'monitors', 'LS50 warmer', [6], -6), 'apart from two loudspeakers on the same output', now())
    go(H); out('monitors'); check(now()[0] == L, 'if both play there, that output brings back the one used last', now())
    go(M); go(H); out('monitors'); check(now() == (M, 'monitors', 'five of them', [1], -1), 'whichever it was', now()); go(H)
    ts = [threading.Thread(target=go, args=(m,)) for m in [H, L] * 8]
    [t.start() for t in ts]; [t.join() for t in ts]
    n = now(); check(n in ((H, 'phones', 'HD 650', [3], -3), (L, 'monitors', 'LS50 warmer', [6], -6)), 'many switches at once never mix the two', n)
    check(e.quit(), 'and quits')


def test_output_channels():
    """Each side has its own device and its own pair of channels on it."""
    lst = ROOT + '/outputs2'
    def plugged(*u):
        with open(lst, 'w') as f: f.write('\n'.join(u))
    plugged('mac', 'ifc|8', 'big|12')
    e = Engine('channels', outputs=lst)
    H, L = 'headphones', 'loudspeakers'
    def eq(g, label): e.rq('POST', '/api/eq', {'global': [{**BAND, 'gainDb': g}], 'channels': [], 'label': label, 'trimDb': 0})
    def go(mode, **kw): s, b, _ = e.rq('POST', '/api/listening', {'mode': mode, **kw}); return s, json.loads(b)
    def state(): return json.loads(e.rq('GET', '/api/output-profile')[1])
    def now():
        d = state(); l = d['listening']; q = json.loads(e.rq('GET', '/api/eq')[1])
        return l['now'], d['device'], l[l['now']]['channel'], json.loads(e.rq('GET', '/api/routing')[1])['numOutputs'], d['preset'], [b['gainDb'] for b in q['global']]
    e.rq('POST', '/api/output-device', {'uid': 'mac'}); eq(3, 'Cans')
    s, b, _ = e.rq('POST', '/api/output-device', {'uid': 'gone'}); b = json.loads(b)
    check(s == 500 and b['error'] == 'This output is not connected.' and b['current'] == 'mac', 'an output that is not there: why, and which one plays on', (s, b.get('error'), b['current']))
    check(now() == (H, 'mac', 0, 2, 'Cans', [3]), 'starts with all channels', now())

    # One interface for both.
    s, d = go(H, device='ifc', channel=3)
    check(s == 200 and now() == (H, 'ifc', 3, 2, 'Cans', [3]), 'headphones on 3/4: a stereo bus', now())
    go(L, device='ifc', channel=0)
    check(now()[:3] == (H, 'ifc', 3), 'the loudspeakers on the same device: the headphones play on', now())
    go(L); eq(5, 'Monitors')
    check(now() == (L, 'ifc', 0, 8, 'Monitors', [5]), 'loudspeakers on all channels', now())
    go(L, device='ifc', channel=1)
    check(now() == (L, 'ifc', 1, 2, 'Monitors', [5]), 'only other channels: the EQ stays', now())
    go(H); check(now() == (H, 'ifc', 3, 2, 'Cans', [3]), 'the button changes the channels', now())
    go(L); check(now() == (L, 'ifc', 1, 2, 'Monitors', [5]), 'and back', now())
    e.rq('POST', '/api/output-device', {'uid': 'ifc'})
    check(now()[:3] == (L, 'ifc', 1), 'restarting the audio keeps them', now())

    s, d = go(H, device='ifc', channel=8)
    check(s == 409 and 'no channels 8/9' in d['error'] and d['listening'][H]['channel'] == 3, 'channels that do not exist are refused', d.get('error'))
    check(go(H, device='mac', channel=3)[0] == 409, 'also on a stereo device')
    go(H, device='big', channel=11)
    check(state()['listening'][H] == {'device': 'big', 'deviceName': 'Test big', 'channel': 11, 'label': 'Cans'}, 'channels above 8 can be used', state()['listening'][H])
    go(H); check(now() == (H, 'big', 11, 2, 'Cans', [3]), 'after the switch', now())
    go(H, device='big'); check(now()[2] == 11, 'the device alone keeps the channels', now())
    go(H, device='mac'); check(now()[:4] == (H, 'mac', 0, 2), 'another device starts with all', now())

    # Chosen in Settings: each device brings back its own EQ.
    eq(-4, 'Mac'); time.sleep(.6)
    go(H, device='big', recall=True); check(now() == (H, 'big', 0, 8, 'Cans', [3]), 'in use: its own EQ comes back', now())
    go(H, device='mac', recall=True); check(now()[4:] == ('Mac', [-4]), 'and that of the other one', now())
    go(L, device='big', channel=1, recall=True)
    check(now()[:2] == (H, 'mac') and state()['listening'][L]['label'] == 'Cans', 'not in use: the EQ of the new device waits', state()['listening'][L])
    go(L, device='ifc', channel=1, recall=True)
    check(state()['listening'][L]['label'] == 'Monitors', 'and the first one is not lost', state()['listening'][L])
    go(L, device='mac', recall=True); go(L)
    check(now() == (L, 'mac', 0, 2, 'Monitors', [5]), 'both on one device: the EQ of the other one is not taken', now())
    go(H, device='ifc', channel=5); go(L, device='ifc', channel=1)

    # Unplugged and back, and after a restart.
    go(H); time.sleep(.6); e.quit(); e.launch()
    d = state()['listening']
    check((d['now'], d[H]['device'], d[H]['channel'], d[L]['channel']) == (H, 'ifc', 5, 1), 'remembered after a restart', d)
    e.rq('POST', '/api/output-device', {'uid': 'mac'})
    check(now()[:4] == (H, 'mac', 0, 2), 'an output chosen elsewhere belongs to what is in use', now())
    check(state()['listening'][H]['deviceName'] == 'Test mac', 'with its name', state()['listening'][H])
    e.rq('POST', '/api/output-device', {'uid': 'ifc'})
    check(now()[:3] == (L, 'ifc', 1), 'the output of the loudspeakers comes with their channels', now())
    d = json.loads(e.rq('GET', '/api/output-devices')[1])['devices']
    check([x['channels'] for x in d] == [2, 8, 12], 'the list says how many channels there are')
    check(e.quit(), 'and quits')


def test_source_formats():
    """A source with more channels than there are loudspeakers, with fewer, and in another order. Every channel plays noise of its own."""
    lst = ROOT + '/outputs-source'
    with open(lst, 'w') as f: f.write('\n'.join(['mac', 'big|16', 'six|6']))
    old = {'eq': {'global': [], 'channels': []}, 'routing': {'matrix': [[(i, o) in ((0, 0), (1, 1)) for o in range(8)] for i in range(16)]}}      # from before 1.4
    e = Engine('source', {'presets/old.json': json.dumps(old)}, outputs=lst, env={'VSC_TEST_SIGNAL': 'all'})
    def get(p='/api/source'): return json.loads(e.rq('GET', p)[1])
    def post(b, p='/api/source'): s, d, _ = e.rq('POST', p, b); return s, json.loads(d)
    def only(*on): e.rq('POST', '/api/routing', {'inputs': [{'gain': 1.0 if not on or i in on else 0.0, 'phase': False} for i in range(16)]})
    def heard(want, of='outputs', t=8):                                      # dB against one channel as it is, for those that play. Waits until it is right: the meters fall slowly
        time.sleep(.3); end = time.time() + t
        while True:
            m = [20 * math.log10(max(1e-6, x) / .05) for x in get('/api/meters')[of]]
            near = {i: round(x, 1) for i, x in enumerate(m) if x > -40}
            if near.keys() == want.keys() and all(abs(near[i] - want[i]) < .7 for i in want): return True, near
            if time.time() > end: return False, near
            time.sleep(.05)
    def plays(what, want, **kw): ok, m = heard(want, **kw); check(ok, what, (want, m))
    roles = lambda d: ' '.join(c or '-' for c in d['channels']).rstrip(' -')

    d = get(); check(d['format'] == 'auto' and not d['mixes'] and roles(d) == 'L R' and d['orders'] == {} and len(d['formats']) == 20 and d['made'] == [], 'nothing is said about the source at first', d)
    only(4); plays('then the third channel and above stay out of headphones', {})
    s, d = post({'format': '5.1.4'})
    check(s == 200 and roles(d) == 'L R C Sub Ls Rs Tl Tr Tbl Tbr' and d['order'] == 'smpte' and list(d['orders']) == ['smpte', 'film', 'dts'] and d['orders']['film'] == 'L C R Ls Rs Sub Tl Tr Tbl Tbr'.split() and d['to'] == ['L', 'R'] and d['even'], '5.1.4 in the usual order', d)
    check(d['mix'][:10] == [[0, None], [None, 0], [-3.01, -3.01], [None, None], [-3.01, None], [None, -3.01], [-3.01, None], [None, -3.01], [-3.01, None], [None, -3.01]] and d['mix'][10:] == [[None, None]] * 6, 'as it goes to two', d['mix'])
    # Alone, a surround counts 1.5 dB more in BS.1770 than a loudspeaker in front, the LFE does not count.
    plays('the surround on the left, as loud as on its own loudspeaker', {0: 1.5}); check(abs(get()['evenDb'] - 4.51) < .06, 'and what that takes', get()['evenDb'])
    only(2); plays('the centre on both', {0: -3, 1: -3}); only(9); plays('the back of the top on the right', {1: 0}); only(3); plays('no LFE', {})
    post({'even': False}); only(4); plays('without the same loudness, 3 dB less', {0: -3}); check('evenDb' not in get(), 'and nothing is added'); post({'even': True})
    s, d = post({'order': 'film'}); check(roles(d) == 'L C R Ls Rs Sub Tl Tr Tbl Tbr' and d['order'] == 'film', 'the order of films', d); only(3); plays('which the mix follows', {0: 1.5})
    s, d = post({'channel': {'index': 0, 'role': 'Ls'}}); check(roles(d).split()[:4] == ['Ls', 'C', 'R', 'L'] and d['order'] == 'own', 'a channel gets another role, and the two swap', d)
    s, d = post({'order': 'smpte'}); only(4)
    s, d = post({'level': {'from': 'Ls', 'to': 'L', 'db': -9}}); check(s == 200 and d['mix'][4] == [-9, None] and d['own'] == {'Ls>L': -9}, 'a level of its own in the mix', d['own'])
    s, d = post({'level': {'from': 'Ls', 'to': 'R', 'db': 0}}); post({'even': False}); plays('and a wire of its own', {0: -9, 1: 0}); post({'even': True})
    s, d = post({'level': {'from': 'Tl', 'to': 'L', 'db': None}}); check(d['mix'][6] == [None, None] and d['own'] == {'Ls>L': -9, 'Ls>R': 0, 'Tl>L': None}, 'one that is off', d['own'])
    s, d = post({'level': {'from': 'Tl', 'to': 'L', 'db': 'usual'}}); check(d['mix'][6] == [-3.01, None] and 'Tl>L' not in d['own'], 'and as usual again', d['own']); s, d = post({'level': {'from': 'Tl', 'to': 'L', 'db': None}})
    bad = [{'format': '4.2'}, {'order': 'mine'}, {'channel': {'index': 16, 'role': 'L'}}, {'channel': {'index': 0, 'role': 'X'}}, {'level': {'from': 'Ls', 'to': 'Tc', 'db': 0}}, {'level': {'from': 'Ls', 'to': 'L', 'db': 'much'}}, {'mix': {'Ls': 0}}, {'channels': ['L']}]
    check(all(post(b)[0] == 400 for b in bad) and {**get(), 'evenDb': 0} == {**d, 'evenDb': 0}, 'nonsense changes nothing', [post(b)[0] for b in bad])
    check(post({'format': 'auto', 'place': 'elsewhere|x'})[1]['format'] == '5.1.4', 'nor does something from before another output was chosen')

    # Kept with a preset, after a restart, and one mix for each kind of loudspeakers.
    e.rq('POST', '/api/presets/save', {'name': 'mine'}); s, d = post({'mix': None}); check(d['own'] == {} and d['mix'][4] == [-3.01, None], 'the usual mix again', d['own'])
    post({'format': 'auto'}); e.rq('POST', '/api/presets/load', {'name': 'mine'}); d = get(); check(d['format'] == '5.1.4' and d['own'] == {'Ls>L': -9, 'Ls>R': 0, 'Tl>L': None}, 'a preset has the format and its mix', d['own'])
    e.rq('POST', '/api/presets/load', {'name': 'old'}); check(get()['format'] == 'auto', 'one from before knows none, so it sounds as it did'); post({'format': '5.1.4'}); post({'channel': {'index': 1, 'role': 'C'}}); time.sleep(.2)
    e.quit(); e.launch(); d = get(); check(roles(d).split()[:3] == ['L', 'C', 'R'] and d['own'] == {'Ls>L': -9, 'Ls>R': 0, 'Tl>L': None} and d['order'] == 'own', 'all of it is there after a restart', d); post({'order': 'smpte'}); post({'mix': None})
    # What the wires of Routing do with left and right, they do with the mix.
    r = json.loads(e.rq('GET', '/api/routing')[1]); kept = json.loads(json.dumps(r['matrix'])); r['matrix'][0][:2], r['matrix'][1][:2] = [False, True], [True, False]; e.rq('POST', '/api/routing', {'matrix': r['matrix']}); only(4); plays('left and right swapped', {1: 1.5}); e.rq('POST', '/api/routing', {'matrix': kept})
    blocked = json.loads(e.rq('GET', '/api/mic-monitor')[1])['blocked']; check(blocked == [i != 3 for i in range(8)], 'the microphone stays out of all channels that are mixed', blocked)

    # More than two loudspeakers. Without the upmix: only the mix.
    e.rq('POST', '/api/output-device', {'uid': 'big'}); e.rq('POST', '/api/listening', {'mode': 'multichannel'}); e.rq('POST', '/api/speakers', {'upmix': False, 'layout': '5', 'sub': True, 'speakers': [{'role': r, 'cut': 0} for r in 'L R C Ls Rs Lb Rb Tl Tr Tbl Tbr'.split()]})      # no crossover: it would change the peaks of noise
    d = get(); check(d['to'] == ['L', 'R', 'C', 'Sub', 'Ls', 'Rs'] and d['mix'][8] == [None] * 4 + [-3.01, None] and d['mix'][6] == [-3.01] + [None] * 5 and d['mix'][3][3] == 0 and d['made'] == [], '5.1.4 to 5.1', d['mix'])
    only(8); plays('the back of the top on the surround', {4: -1.5}); only(6); plays('the front of it in front', {0: 0}); only(2); plays('the centre as it is', {2: 0})
    e.rq('POST', '/api/speakers', {'layout': '5+4'}); s = get('/api/speakers'); check(s['layout'] == '5+4' and s['bus'] == ['L', 'R', 'C', 'Sub', 'Ls', 'Rs', 'Tl', 'Tr', 'Tbl', 'Tbr'] and s['outputs'] == 16 and not s['shared'], '5.1.4 loudspeakers', s['bus'])
    only(8); plays('5.1.4 to 5.1.4 is as it was', {8: 0}); check(get()['evenDb'] == 0, 'nothing is added then', get()['evenDb'])
    e.rq('POST', '/api/speakers', {'layout': '9+6'}); d = get(); check(len(d['to']) == 16, '9.1.6 has all 16 channels', d['to'])
    # With it: what is missing is made, the rest is left alone.
    e.rq('POST', '/api/speakers', {'layout': '5+4', 'upmix': True}); s, d = post({'format': '5.1'}); check(d['made'] == ['Tl', 'Tr', 'Tbl', 'Tbr'] and d['mix'][4][4] == 0, 'from 5.1 to 5.1.4: the upmix makes the top', d['made'])
    only()
    # Those of 9.1.6 before it fall silent. Their meters fall with the audio, so on a busy computer it takes longer.
    for _ in range(40):
        time.sleep(.25); m = get('/api/meters')['signals']
        if all(x > .002 for x in m[:10]) and max(m[10:]) == 0: break
    check(all(x > .002 for x in m[:10]) and max(m[10:]) == 0, 'every loudspeaker has something to play', m)
    s, d = post({'format': '2.0'}); check(d['made'] == ['C', 'Ls', 'Rs', 'Tl', 'Tr', 'Tbl', 'Tbr'], 'from stereo: all but left and right', d['made'])
    s, d = post({'format': '5.1.4'}); check(d['made'] == [] and get('/api/speakers')['upmix'] is True, 'from 5.1.4 there is nothing to make', d)
    s = post({'even': False}, '/api/speakers')[1]; check(s['even'] is False and get()['even'] is False, 'the same switch in Loudspeakers', s['even']); post({'even': True})
    e.rq('POST', '/api/speakers', {'layout': '7'}); s, d = post({'format': '5.1'}); check(d['mix'][4][4] == -3.01 and d['mix'][4][6] == -3.01, 'with the upmix, the surround of 5.1 plays from the back, too', d['mix'][4])
    for f in ('1.0', 'LCRS', '6.1', '7.1.4', '9.1.6', 'Auro 13.1'):
        for l in ('3', '7+4'): e.rq('POST', '/api/speakers', {'layout': l}); s, d = post({'format': f}); check(s == 200 and d['format'] == f, f'{f} to {l}', d)
    post({'format': 'auto'}); e.rq('POST', '/api/speakers', {'layout': '5', 'upmix': False}); only(4); plays('nothing said: as before, a film plays as it is', {4: 0}); e.quit()


def test_room_stage():
    """A second stage for the room: belongs to the loudspeakers, not to a preset."""
    lst = ROOT + '/outputs3'
    with open(lst, 'w') as f: f.write('phones\nmonitors\ntv')
    old = {'global': [{**BAND, 'gainDb': 4}], 'channels': [], 'trimDb': -4}
    e = Engine('room', {'settings.json': json.dumps({'listening': {'now': 'headphones', 'headphones': {'device': 'phones', 'label': 'Old', 'eq': old},
        'loudspeakers': {'device': 'monitors', 'label': 'Old too', 'eq': old}}})}, outputs=lst)
    H, L = 'headphones', 'loudspeakers'
    def post(p, b): s, r, _ = e.rq('POST', p, b); return s, json.loads(r)
    def eq(): return json.loads(e.rq('GET', '/api/eq')[1])
    def gains(r): return [b['gainDb'] for b in r['global']], [[b['gainDb'] for b in c] for c in r['channels'][:2]]
    def go(mode, **kw): return post('/api/listening', {'mode': mode, **kw})[1]
    def dev(g, label='X'): post('/api/eq', {'global': [{**BAND, 'gainDb': g}], 'channels': [], 'label': label, 'trimDb': 0})
    e.rq('POST', '/api/output-device', {'uid': 'phones'})
    d = go(L)
    check(gains(d['eq'])[0] == [4] and gains(d['eq']['room']) == ([], [[], []]) and d['eq']['room']['on'], 'settings of an older version: no room correction', d['eq']['room']['on'])
    room = {'global': [], 'channels': [[{**BAND, 'gainDb': -7}], [{**BAND, 'gainDb': -5}]], 'trimDb': -1, 'label': 'Living room'}
    s, r = post('/api/eq/room', room)
    check(s == 200 and gains(r) == ([], [[-7], [-5]]) and r['label'] == 'Living room' and r['on'], 'left and right have their own filters', r['label'])
    dev(2, 'Warm'); q = eq()
    check(gains(q)[0] == [2] and gains(q['room']) == ([], [[-7], [-5]]) and q['preset'] == 'Warm', 'a change of the first stage leaves the room alone', gains(q['room']))
    post('/api/presets/save', {'name': 'P'}); dev(6); post('/api/eq/room', {**room, 'channels': [[{**BAND, 'gainDb': -9}], []]})
    _, p = post('/api/presets/load', {'name': 'P'}); q = eq()
    check('room' not in p['eq'] and gains(q)[0] == [2] and gains(q['room']) == ([], [[-9], []]), 'so does a preset', gains(q['room']))
    post('/api/eq', {'global': [], 'channels': [], 'label': 'Both', 'room': room}); q = eq()
    check(gains(q) == ([], [[], []]) and gains(q['room']) == ([], [[-7], [-5]]), 'both at once', gains(q['room']))

    check(gains(go(H)['eq']['room']) == ([], [[], []]), 'headphones have no room')
    d = go(L); check(gains(d['eq']['room']) == ([], [[-7], [-5]]) and d['eq']['room']['label'] == 'Living room', 'the loudspeakers get it back', d['eq']['room']['label'])
    check(post('/api/eq/room/bypass', {'on': True})[1] == {'bypass': True} and not eq()['room']['on'], 'can be switched off')
    go(H); go(L); check(not eq()['room']['on'], 'and stays off'); time.sleep(.6); e.quit(); e.launch()
    q = eq()['room']; check(gains(q) == ([], [[-7], [-5]]) and not q['on'] and q['trimDb'] == -1 and q['label'] == 'Living room', 'remembered after a restart', (q['on'], q['label']))
    post('/api/eq/room/bypass', {'on': False})
    go(L, device='tv', recall=True); check(gains(eq()['room']) == ([], [[], []]), 'other loudspeakers: not this room correction')
    go(L, device='monitors', recall=True); check(gains(eq()['room']) == ([], [[-7], [-5]]), 'back with their device', gains(eq()['room']))
    check(e.rq('POST', '/api/eq/room', 'x')[0] == 400 and gains(eq()['room']) == ([], [[-7], [-5]]), 'nonsense is refused')
    check(e.quit(), 'and quits')


def test_presets_and_switches():
    """A headphone preset used to replace the routing and the microphone EQ as well, and off was off for every output."""
    lst = ROOT + '/outputs4'
    with open(lst, 'w') as f: f.write('phones\nmonitors')
    def wires(*on): return [[(i, o) in on for o in range(8)] for i in range(16)]
    full = {'eq': {'global': [{**BAND, 'gainDb': 5}], 'channels': [], 'trimDb': -5}, 'routing': {'master': 1.5, 'matrix': wires((0, 1), (1, 0))},
            'eqIn': {'global': [{**BAND, 'gainDb': 9}], 'channels': []}, 'routingIn': {'matrix': wires((0, 5))}}
    e = Engine('switches', {'presets/Full.json': json.dumps(full), 'presets/Old.json': json.dumps({'global': [{**BAND, 'gainDb': 1}], 'left': [], 'right': []})}, outputs=lst)
    def get(p): return json.loads(e.rq('GET', p)[1])
    def post(p, b): s, r, _ = e.rq('POST', p, b); return s, json.loads(r)
    def gain(p='/api/eq'): return [b['gainDb'] for b in get(p)['global']]
    e.rq('POST', '/api/output-device', {'uid': 'phones'})
    post('/api/eq/in', {'global': [{**BAND, 'gainDb': -2}], 'channels': []}); before = get('/api/routing'), get('/api/routing/in')
    s, r = post('/api/presets/load', {'name': 'Full', 'only': 'eq'})
    check(s == 200 and gain() == [5] and get('/api/eq')['trimDb'] == -5 and get('/api/eq')['preset'] == 'Full', 'a preset loads its EQ', gain())
    check((get('/api/routing'), get('/api/routing/in')) == before and gain('/api/eq/in') == [-2], 'and leaves routing and microphone alone', gain('/api/eq/in'))
    post('/api/presets/load', {'name': 'Old', 'only': 'eq'}); check(gain() == [1], 'also one of the first version', gain())
    post('/api/presets/load', {'name': 'Full'}); check(get('/api/routing')['master'] == 1.5 and gain('/api/eq/in') == [9], 'all of it only when asked', get('/api/routing')['master'])

    def off(): return get('/api/eq')['bypass']
    post('/api/eq/bypass', {'on': True}); check(off(), 'the EQ can be switched off')
    post('/api/eq', {'global': [{**BAND, 'gainDb': 3}], 'channels': []}); check(off(), 'a change by hand leaves it off')
    check(not post('/api/listening', {'mode': 'loudspeakers', 'device': 'monitors'})[1].get('error') and not post('/api/listening', {'mode': 'loudspeakers'})[1]['eq'].get('on') is False and not off(), 'the loudspeakers have a switch of their own', off())
    check(post('/api/listening', {'mode': 'headphones'})[1]['eq']['on'] is False and off(), 'the headphones are still off')
    post('/api/eq/in/bypass', {'on': True}); time.sleep(.6); e.quit(); e.launch()
    check(off() and get('/api/eq/in')['bypass'] and gain() == [3], 'also after a restart', (off(), gain()))
    post('/api/presets/load', {'name': 'Old', 'only': 'eq'}); check(not off(), 'what is loaded is heard')
    post('/api/eq', {'global': [{**BAND, 'gainDb': 4}], 'channels': [], 'on': False}); check(off() and gain() == [4], 'filters and switch in one go')
    post('/api/eq', {'global': [], 'channels': [], 'on': True}); check(not off(), 'and back on')
    post('/api/eq/bypass', {'on': True}); post('/api/presets/save', {'name': 'Quiet'})
    check('on' not in json.load(open(e.dir + '/presets/Quiet.json'))['eq'], 'a preset does not store that it was off')
    check(e.quit(), 'and quits')


def test_ducking_roles():
    e = Engine('roles', {'settings.json': json.dumps({'ducking': {'enabled': True, 'db': 20, 'triggers': ['com.google.Chrome']}}),
        'scenes.json': json.dumps([{'name': 'Old', 'gains': {}, 'ducking': {'enabled': True, 'db': 20, 'triggers': ['com.google.Chrome']}}])})
    d = json.loads(e.rq('GET', '/api/settings')[1])['ducking']
    check(d['triggers'] == ['com.google.Chrome'] and d['exempt'] == [], 'ducking saved by an older version loads', d)
    check(json.loads(e.rq('GET', '/api/scenes')[1])['active'] == 'Old', 'and an old scene still matches')

    def tab(i, audible=False, **more): return {'id': i, 'title': f't{i}', 'url': 'https://x', 'audible': audible, 'playing': audible, 'volume': 1, **more}
    def sync(tabs, browser='chrome', **more):
        b = {'browser': browser, 'protocol': 2, 'open': [t['id'] for t in tabs], 'tabs': tabs, **more}
        r = json.loads(e.rq('POST', '/api/browser/sync', b, {'X-VSC-Extension': '1'})[1])
        return {x['tabId']: round(x['gain'], 3) for x in r['duck']}
    def role(i, r, browser='chrome'): e.rq('POST', '/api/browser/tab-role', {'browser': browser, 'tabId': i, 'role': r})
    def duck(**kw): e.rq('POST', '/api/settings/ducking', {**d, **kw})
    def tabs_of(browser='chrome'):
        b = next(b for b in json.loads(e.rq('GET', '/api/browser/tabs')[1])['browsers'] if b['browser'] == browser)
        return {t['id']: t.get('role') for t in b['tabs']}

    duck(triggers=[])
    check(sync([tab(1, True), tab(2, True)]) == {}, 'without roles the tabs are left alone')
    role(1, 'master'); role(3, 'none')
    check(sync([tab(1, True), tab(2, True), tab(3, True)]) == {2: .1}, 'a master tab turns the other tabs down, except those without a role')
    check(tabs_of() == {1: 'master', 2: None, 3: 'none'}, 'the UI sees the roles', tabs_of())
    sync([tab(7, True)], 'firefox'); role(7, 'slave', 'firefox')
    for _ in range(20):                                   # a master counts for 0.4 s after its last report; a busy Mac can take longer than that
        sync([tab(1, True), tab(2, True), tab(3, True)]); other = sync([tab(7, True)], 'firefox')
        if other == {7: .1}: break
    check(other == {7: .1}, 'also in another browser', other)
    time.sleep(.6)
    check(sync([tab(1, True, muted=True), tab(2, True), tab(3)]) == {2: 1}, 'a muted master does nothing, and slaves come back')
    check(sync([tab(1), tab(2, True), tab(3)]) == {2: 1}, 'nor does a silent one')
    duck(triggers=[], enabled=False)
    check(sync([tab(1, True), tab(2, True), tab(3)]) == {2: 1}, 'nor with ducking switched off')
    duck(triggers=[], exempt=['com.google.Chrome' if MAC else 'google-chrome'])
    check(sync([tab(1, True), tab(2, True), tab(3)]) == {2: 1}, 'a tab follows its browser unless it has its own role')
    role(2, 'slave')
    check(sync([tab(1, True), tab(2, True), tab(3)]) == {2: .1}, 'and its own role comes first')
    sync([tab(2, True), tab(3)])
    check(sync([tab(1, True), tab(2, True), tab(3)]) == {2: 1} or time.sleep(.6) or sync([tab(1, True), tab(2, True), tab(3)]) == {2: 1}, 'a closed tab loses its role')
    check(sync([tab(1, True), tab(2, True)], protocol=0) == {}, 'an older extension is not asked to duck')
    duck(triggers=['a.b'], exempt=['c.d']); e.rq('POST', '/api/scenes/save', {'name': 'New'})
    duck(triggers=['a.b']); names = json.loads(e.rq('GET', '/api/scenes')[1])
    check(names['active'] == '', 'a scene is no longer active when a role changes', names)
    e.rq('POST', '/api/scenes/load', {'name': 'New'})
    d2 = json.loads(e.rq('GET', '/api/settings')[1])['ducking']
    check((d2['triggers'], d2['exempt']) == (['a.b'], ['c.d']), 'a scene brings the roles back', d2)
    e.quit()
    check(e.load('settings.json')['ducking']['exempt'] == ['c.d'], 'roles are saved')


def test_tab_levels():
    e = Engine('levels')
    png = 'data:image/png;base64,iVBORw0KGgo='
    def tab(i, audible=False, **more): return {'id': i, 'title': f't{i}', 'url': 'https://x', 'icon': png, 'audible': audible, 'playing': audible, 'volume': 1, **more}
    def sync(tabs=None, rev=1, **more):
        b = {'browser': 'chrome', 'protocol': 3, 'rev': rev, **more}
        if tabs is not None: b |= {'open': [t['id'] for t in tabs], 'tabs': tabs}
        return json.loads(e.rq('POST', '/api/browser/sync', b, {'X-VSC-Extension': '1'})[1])
    def levels(): return json.loads(e.rq('GET', '/api/app-mixer/levels')[1])['levels']
    def tabs_of(): return {t['id']: t for b in json.loads(e.rq('GET', '/api/browser/tabs')[1])['browsers'] for t in b['tabs']}

    check(sync(rev=5)['resend'], 'a list the engine does not have is asked for')
    r = sync([tab(1, True), tab(2, True), tab(3), tab(4, True, muted=True)], rev=5)
    check(not r['resend'] and not r['watched'] and r['next'] == 500, 'nobody looks: the extension may rest', r)
    check(not sync(rev=5)['resend'] and len(tabs_of()) == 4, 'an unchanged list need not be sent again')
    check(levels() == {'chrome:1': None, 'chrome:2': None, 'chrome:3': 0, 'chrome:4': 0}, 'unknown is not shown as silent', levels())
    asked = time.monotonic()
    r = sync(rev=5, levels={'1': [.5, .1], '9': [1, 1], '2': ['x'], '3': [float('1e39'), 0]})
    check(r['watched'] and r['next'] == 50, 'now somebody looks', r)
    v = levels(); least = .5 * math.exp(-(time.monotonic() - asked) / .15)        # a meter falls by 58 dB a second (PeakMeter.h)
    check(least * .99 < v['chrome:1'] <= .5 and v['chrome:2'] is None and v['chrome:3'] == 0 and 'chrome:9' not in v, 'a measured tab has its level', v)
    time.sleep(.7)
    check(levels()['chrome:1'] is None, 'until it is no longer reported')
    t = tabs_of()
    check([t[i]['inUse'] for i in (1, 2, 3, 4)] == [True, True, False, False], 'only tabs that were heard are in use', t)
    sync([tab(1), tab(2, True), tab(3)], rev=6)
    check(tabs_of()[1]['inUse'], 'a tab that was paused stays for a while')
    sync([tab(2, True)], rev=7); sync([tab(1), tab(2, True)], rev=8)
    check(not tabs_of()[1]['inUse'], 'but not after it was closed')

    s, body, h = e.rq('GET', tabs_of()[2]['icon'])
    check(s == 200 and h.get('Content-Type') == 'image/png' and 'sandbox' in h.get('Content-Security-Policy', ''), 'the icon of a tab is a link', (s, h))
    sync([tab(1, icon='https://evil.example/x.png'), tab(2, icon='data:text/html;base64,PGI+')], rev=9)
    check([t['icon'] for t in tabs_of().values()] == ['', ''] and e.rq('GET', '/api/browser/icon?browser=chrome&id=2')[0] == 404, 'anything else is no icon')
    e.rq('POST', '/api/browser/tab-command', {'browser': 'firefox', 'tabId': 1, 'cmd': 'playpause'})
    r = json.loads(e.rq('POST', '/api/browser/sync', {'browser': 'firefox', 'protocol': 3, 'rev': 1}, {'X-VSC-Extension': '1'})[1])
    check(r['commands'] == [], 'no command waits for a browser that is not there')
    e.quit()


def test_browser_plugin():
    e = Engine('plugin')
    folder = e.dir + '/Browser plugin/VSC Tab Control'
    s, d, _ = e.rq('GET', '/api/browser/plugin')
    check(s == 200 and all(not b['connected'] for b in json.loads(d)['browsers']), 'browsers are listed', d)
    check(not os.path.exists(folder), 'nothing is laid out before it is asked for')
    check(e.rq('POST', '/api/browser/plugin/install', {'browser': 'chrome'})[0] == 200, 'plugin files are laid out')
    names = {'manifest.json', 'background.js', 'keepalive.js', 'meter.js'}
    check(set(os.listdir(folder)) == names, 'and are complete', os.listdir(folder))
    check(e.rq('POST', '/api/browser/plugin/install', {'browser': '../x'})[0] == 400, 'an unknown browser is refused')
    e.rq('POST', '/api/browser/sync', {'browser': 'chrome', 'protocol': 2, 'open': [], 'tabs': []}, {'X-VSC-Extension': '1'})
    b = {b['browser']: b for b in json.loads(e.rq('GET', '/api/browser/plugin')[1])['browsers']}
    check(b['chrome']['connected'] and not b['chrome']['current'], 'a plugin that reports is shown as connected, an old one as old', b)
    e.rq('POST', '/api/browser/sync', {'browser': 'chrome', 'protocol': 3, 'rev': 1, 'open': [], 'tabs': []}, {'X-VSC-Extension': '1'})
    b = {b['browser']: b for b in json.loads(e.rq('GET', '/api/browser/plugin')[1])['browsers']}
    check(b['chrome']['current'], 'and a new one as current', b)
    e.quit()
    with open(folder + '/background.js', 'w') as f: f.write('// an older version')
    e.launch(); e.quit()
    check(os.path.getsize(folder + '/background.js') > 1000, 'a new version of VSC updates the installed files')


def test_quit_after_server_restart():
    ok = True
    for i in range(6):
        e = Engine(f'restart{i}')
        for on in (True, False, True, False):
            for _ in range(20):                     # a request during the restart itself may be dropped
                try: e.rq('POST', '/api/settings/remote', {'remote': on}); break
                except OSError: time.sleep(.05)
            time.sleep(.3 if on or i % 2 else .002 * i)
        ok = e.quit() and ok
    check(ok, 'quits right after the server restarted')


def test_many_connections():
    e = Engine('burst'); dropped = [0]

    def burst():
        for _ in range(60):
            try: e.rq('GET', '/api/presets')
            except OSError: dropped[0] += 1
    ts = [threading.Thread(target=burst) for _ in range(16)]
    [t.start() for t in ts]; [t.join() for t in ts]
    check(dropped[0] == 0, 'many connections at once are all answered', dropped[0])
    e.quit()


def test_quit_during_switch():
    for i in range(3):
        e = Engine(f'hang{i}'); go = [True]

        def hammer():
            while go[0]:
                try: e.rq('POST', '/api/output-device', {'uid': 'no-such-device'}, t=3)
                except OSError: pass
        ts = [threading.Thread(target=hammer) for _ in range(4)]
        [t.start() for t in ts]; time.sleep(.5)
        check(e.quit(6), f'quits during device changes #{i + 1}'); go[0] = False
        [t.join() for t in ts]


def test_port_taken():
    k = socket.socket(); k.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); k.bind(('127.0.0.1', 0)); k.listen()
    e = Engine.__new__(Engine); e.port = k.getsockname()[1]
    e.home = ROOT + '/port'; e.dir = e.home + SETTINGS; os.makedirs(e.dir)
    e.launch(expect_up=False); time.sleep(2)
    check(e.p.poll() is None, 'keeps running when the port is taken')
    k.close()
    check(e.wait_up(12), 'takes the port once it is free')
    e.quit()


def test_measuring():
    """The sweep, the recording and the way out. The loudspeaker and the room are simulated in the engine."""
    e = Engine('measuring')
    def get(): return json.loads(e.rq('GET', '/api/measure')[1])
    def start(**kw): s, b, _ = e.rq('POST', '/api/measure/start', {'mic': 'test', **kw}); return s, json.loads(b)
    def wait():
        end = time.time() + 8
        while time.time() < end and get()['state'] == 'running': time.sleep(.02)
        return get()
    def recording():
        s, b, _ = e.rq('GET', '/api/measure/recording'); return s, array.array('f', b if s == 200 else b'')
    def loud(x): return max(abs(v) for v in x)
    check(get()['state'] == 'idle' and recording()[0] == 404, 'nothing is recorded before the first measurement', get())
    check(e.rq('POST', '/api/measure/start', {})[0] == 400, 'a microphone has to be named')
    check(start(channel=2)[0] == 409 and start(channel=0, then=2)[0] == 409 and get()['state'] == 'idle', 'an output channel that does not exist is refused')
    s, d = start(channel=0, levelDb=-20, seconds=1)
    check(s == 200 and d['state'] == 'running', 'a measurement starts', d)
    check(start()[0] == 409, 'only one at a time')
    d = wait(); s, x = recording()
    check(d['state'] == 'done' and len(x) == d['samples'] == round(3.2 * d['inRate']), 'the recording is complete', (d, len(x)))
    lead = int(.6 * d['inRate'])
    check(loud(x[:lead]) < 1e-4 and loud(x[lead + 24000:lead + 48000]) > .01, 'silence first, then the sweep', (loud(x[:lead]), loud(x[lead:])))
    quiet = loud(x)
    start(channel=0, levelDb=20, seconds=1); d = wait()
    check(d['levelDb'] == -6 and loud(recording()[1]) < quiet * 5.2, 'no level above -6 dB', d)
    e.rq('POST', '/api/eq', {'global': [], 'channels': [], 'trimDb': -20})
    start(channel=0, levelDb=-20, seconds=1, throughEq=True); wait(); through = loud(recording()[1])
    start(channel=0, levelDb=-20, seconds=1); wait(); past = loud(recording()[1])
    check(abs(past / quiet - 1) < .3 and .05 < through / past < .2, 'past the equalizer, or through it when asked', (quiet, past, through))
    s, d = start(channel=0, then=1, levelDb=-20, seconds=1); d = wait(); x = recording()[1]; second = lead + round(d['thenAt'] * d['inRate'])
    check(s == 200 and d['state'] == 'done' and abs(d['thenAt'] - 1.3) < 1e-3 and len(x) == round(4.5 * d['inRate']), 'two loudspeakers in one recording', (d, len(x)))
    check(loud(x[lead + 24000:lead + 48000]) > .01 and loud(x[second - 4000:second]) < 1e-3 and loud(x[second + 24000:second + 48000]) > .01, 'one after the other, with silence in between', [loud(x[i:i + 4000]) for i in range(0, len(x) - 4000, 24000)])
    check(abs(d['ratio'] - 1) < 1e-9, 'the simulated clocks run alike, or the second loudspeaker would seem to be elsewhere', d['ratio'])
    start(channel=0, levelDb=-20, seconds=1); check(wait()['thenAt'] == 0, 'and one on its own as before')
    check(start(channels=[])[0] == 409 and start(channels=[0, 5])[0] == 409 and start(signals=['C'])[0] == 409, 'a list has to fit the output')

    # More of them: they overlap. The way through crossover and wires is another one.
    lst = ROOT + '/outputs-measuring'; open(lst, 'w').write('big|12'); m = Engine('measuring-more', outputs=lst); old, e = e, m
    e.rq('POST', '/api/output-device', {'uid': 'big'}); e.rq('POST', '/api/listening', {'mode': 'multichannel'}); e.rq('POST', '/api/speakers', {'upmix': False, 'layout': '5', 'sub': True, 'wires': {'Sub': [4, 9]}})
    s, d = start(channels=[0, 1, 2, 3, 8], levelDb=-20, seconds=5.5); d = wait(); x = recording()[1]; at = d['starts']
    check(s == 200 and d['state'] == 'done' and len(at) == 5 and at[0] == 0 and all(1.9 < b - a < 2.2 for a, b in zip(at, at[1:])) and len(x) == round((.6 + at[4] + 5.5 + 1.6) * d['inRate']), 'five loudspeakers overlap in one recording', d)
    def bass(signals):                                                     # the start of a sweep is all below 80 Hz
        start(signals=signals, levelDb=-20, seconds=5.5); d = wait(); x = recording()[1]; f = lambda a, b: math.sqrt(sum(v * v for v in x[int((.6 + a) * 48000):int((.6 + b) * 48000)])) ; return d['state'], f(.9, 1.2), f(2.6, 3.0)
    a = bass(['L']); e.rq('POST', '/api/speakers', {'speakers': [{'role': 'Sub', 'level': -60}]}); b = bass(['L'])
    check(a[0] == 'done' and b[1] < .5 * a[1] and abs(b[2] / a[2] - 1) < .1, 'through the whole: without the subwoofers only the bass is missing', (a, b))
    e.quit(); e = old
    start(seconds=20); e.rq('POST', '/api/measure/cancel', {})
    check(get()['state'] == 'failed' and recording()[0] == 404, 'cancelling stops at once', get())
    s, _ = start(seconds=1); d = wait()
    check(s == 200 and d['state'] == 'done', 'and the next one works', d)
    check(e.rq('POST', '/api/measure/start', {'mic': 'test'}, {'Origin': 'https://evil.example'})[0] == 403, 'a website cannot switch the microphone on')
    start(seconds=20)
    check(e.quit(), 'the app quits during a measurement')


def test_measurements_are_files():
    """Measurements have a name, can be changed, copied and come back after a restart."""
    e = Engine('library')
    def pack(info, floats=(.5, -.25, 1.0), claim=None): return b'VSCM1\n' + json.dumps({'info': info, 'shots': [{'key': '0,0:0', 'ir': claim or len(floats) - 1, 'noise': 1}]}).encode() + b'\n' + array.array('f', floats).tobytes()
    def put(name, data, **kw): return e.rq('POST', '/api/measurements/file?name=' + urllib.parse.quote(name) + kw.get('q', ''), data, {'Content-Type': 'application/octet-stream', **kw.get('h', {})})
    def lib(): return json.loads(e.rq('GET', '/api/measurements')[1])
    def file(name): s, b, _ = e.rq('GET', '/api/measurements/file?name=' + urllib.parse.quote(name)); return b if s == 200 else s
    def names(): return [i['name'] for i in lib()['items']]
    folder = e.dir + '/measurements/'
    check(lib() == {'items': [], 'curves': [], 'rooms': {}}, 'empty at first', lib())
    one = pack({'device': 'Büro', 'tune': {'split': 300}})
    s, b, _ = put('Schreibtisch, Büro', one)
    check(s == 200 and json.loads(b)['name'] == 'Schreibtisch Büro' and os.path.exists(folder + 'Schreibtisch Büro.vscm'), 'stored under its name', (s, b))
    check(file('Schreibtisch Büro') == one and lib()['items'][0]['info']['device'] == 'Büro', 'and read again')
    check(put('Schreibtisch Büro', one)[0] == 409 and put('Schreibtisch Büro', one, q='&replace=1')[0] == 200, 'replaced only when asked')
    for bad, why in ((b'RIFF', 'something else'), (one[:-4], 'cut off'), (one + b'1234', 'too long'), (pack({}, claim=-3), 'nonsense'), (b'VSCM1\n{"info":{},"shots":3}\n', 'without recordings'), (b'VSCM1\n' + b'[' * 200000 + b'\n', 'nested too deeply')):
        check(put('Bad', bad)[0] == 400, 'refused: ' + why)
    check(names() == ['Schreibtisch Büro'], 'nothing of that is stored', names())
    check(put('Web', one, h={'Origin': 'https://evil.example'})[0] == 403 and put('Web', one, h={'Content-Type': 'text/plain'})[0] == 415, 'a website cannot store anything')
    for name in ('../../state', '~/x', '/etc/x', '..'): put(name, one)
    check(not os.path.exists(e.dir + '/state.vscm') and all(os.path.dirname(os.path.realpath(p)) == os.path.realpath(folder[:-1]) for p in glob.glob(e.home + '/**/*.vscm', recursive=True)), 'no name leads out of the folder', names())
    for n in names()[:]:
        if n != 'Schreibtisch Büro': e.rq('POST', '/api/measurements/delete', {'name': n})
    s = e.rq('POST', '/api/measurements/info', {'name': 'Schreibtisch Büro', 'info': {'device': 'Büro', 'tune': {'split': 250}}})[0]
    check(s == 200 and lib()['items'][0]['info']['tune'] == {'split': 250} and file('Schreibtisch Büro').endswith(array.array('f', (.5, -.25, 1.0)).tobytes()), 'settings change, the recordings stay')
    check(e.rq('POST', '/api/measurements/info', {'name': 'Gone', 'info': {}})[0] == 404, 'a measurement that is gone is reported')
    put('Second', one)
    check(e.rq('POST', '/api/measurements/rename', {'name': 'Second', 'to': 'Schreibtisch Büro'})[0] == 409 and len(names()) == 2, 'renaming never overwrites')
    check(e.rq('POST', '/api/measurements/rename', {'name': 'Second', 'to': 'second'})[0] == 200 and names() == ['Schreibtisch Büro', 'second'] and file('second') == one, 'renaming to lower case keeps it', names())
    check(e.rq('POST', '/api/measurements/delete', {'name': 'second'})[0] == 200 and names() == ['Schreibtisch Büro'], 'deleted', names())
    room = {'room': {'length': 520}, 'place': None, 'trials': [{'bass': [[-1.5, 2]]}]}
    for output in ('Büro#3', 'other'): e.rq('POST', '/api/measurements/room', {'output': output, 'room': room})
    e.rq('POST', '/api/measurements/room', {'output': 'other', 'room': None})
    check(e.rq('POST', '/api/measurements/room', {'room': room})[0] == 400 and e.rq('POST', '/api/measurements/room', {'output': 'x', 'room': room}, {'Origin': 'https://evil.example'})[0] == 403, 'a room belongs to an output, and no website stores one')
    e.rq('POST', '/api/measurements/curves', {'curves': [{'id': 'a', 'name': 'Evening', 'target': {'slope': -1, 'bass': 2}}]})
    with open(folder + 'From another Mac.vscm', 'wb') as f: f.write(one)
    with open(folder + 'Broken.vscm', 'wb') as f: f.write(b'nothing')
    e.quit(); e.launch()
    check(names() == ['From another Mac', 'Schreibtisch Büro'] and lib()['curves'][0]['name'] == 'Evening' and lib()['rooms'] == {'Büro#3': room}, 'there after a restart, also a file put into the folder', lib())
    big = pack({}, [0.0] * 6_000_000)                      # 24 MB
    check(put('Big', big)[0] == 200 and len(file('Big')) == len(big), '25 positions fit')
    check(e.quit(), 'and quits')


def test_multichannel():
    """More than two loudspeakers. The whole chain runs here, with a made-up signal."""
    lst = ROOT + '/outputs-upmix'
    with open(lst, 'w') as f: f.write('\n'.join(['mac', 'big|12', 'six|6', 'one|1']))
    e = Engine('upmix', {'settings.json': json.dumps({'autoProfiles': True})}, outputs=lst, env={'VSC_TEST_SIGNAL': '1'})
    def get(): return json.loads(e.rq('GET', '/api/speakers')[1])
    def post(b, path=''): s, d, _ = e.rq('POST', '/api/speakers' + path, b); return s, json.loads(d)
    def out(u): e.rq('POST', '/api/output-device', {'uid': u})
    def to(d): return {l['role']: l['wires'][0] if len(l['wires']) == 1 else l['wires'] for l in d['speakers'] if l['wires']}
    def meters(ok=lambda m: True, t=8, of='outputs'):                        # the loudest of the last moments, dB. Waits until it is ok: a busy Mac is late
        time.sleep(.5); end = time.time() + t
        while True:
            m = [round(20 * math.log10(max(1e-6, x))) for x in json.loads(e.rq('GET', '/api/meters')[1])[of]]
            if ok(m) or time.time() > end: return m
            time.sleep(.05)
    def go(mode): e.rq('POST', '/api/listening', {'mode': mode})
    out('mac'); check(post({'sub': True})[0] == 400 and post({'role': 'L'}, '/noise')[0] == 409, 'headphones have no loudspeakers')
    go('multichannel'); d = get()
    check(d['mode'] == 'multichannel' and d['upmix'] is True and d['layout'] == '5' and d['outputs'] == 2 and d['shared'] and round(d['delayMs'], 1) == 10.7, 'multichannel starts with the upmix', d)
    go('loudspeakers'); check(get()['upmix'] is False and get()['layout'] == '2' and post({'sub': True})[0] == 400, 'two loudspeakers have none, and no subwoofer without a third channel', get())
    # The noise goes where Routing leads left and right, also to the one pair that was chosen.
    alone = lambda on: lambda m: m[on] > -50 and max(m[:on] + m[on + 1:]) < -60
    def noise(role, on):
        for _ in range(3):                                                   # the meters fall slowly, so it is alone for 0.4 s only, and a busy Mac can miss that. A wrong output is wrong each time
            time.sleep(1.3); s, _ = post({'role': role}, '/noise'); m = meters(alone(on), 1)
            if s != 200 or alone(on)(m): break
        check(s == 200 and alone(on)(m), f'2.0: a noise from {role} on output {on + 1} alone', (s, m))
    noise('L', 0); noise('R', 1); r = json.loads(e.rq('GET', '/api/routing')[1]); kept = json.loads(json.dumps(r)); r['matrix'][0][:2], r['matrix'][1][:2] = [False, True], [True, False]; e.rq('POST', '/api/routing', r)
    check(to(get()) == {'L': 2, 'R': 1}, 'the drawing shows the wires of Routing', to(get())); noise('L', 1)
    r['matrix'][0] = [False] * len(r['matrix'][0]); e.rq('POST', '/api/routing', r); check(post({'role': 'L'}, '/noise')[0] == 409 and post({'role': 'C'}, '/noise')[0] == 409, 'what is not connected makes none')
    e.rq('POST', '/api/routing', kept)
    e.rq('POST', '/api/listening', {'mode': 'loudspeakers', 'device': 'big', 'channel': 3}); check(to(get()) == {'L': 3, 'R': 4}, 'a pair of a bigger output', to(get())); noise('R', 1)
    e.rq('POST', '/api/listening', {'mode': 'loudspeakers', 'device': 'mac', 'channel': 0}); check(to(get()) == {'L': 1, 'R': 2}, 'and back', to(get()))
    plain = meters(lambda m: m[0] > -20); alike = lambda m: max(abs(a - b) for a, b in zip(plain[:2], m[:2])) <= 1
    go('multichannel')
    for much in (1, 0):
        s, d = post({'surround': much}); same = meters(alike)
        check(s == 200 and d['shared'] and alike(same), f'on two channels all of it plays there, as loud as before, surround {much}', (plain, same))
    check(to(d) == {'L': 1, 'R': 2, 'C': [1, 2], 'Ls': 1, 'Rs': 2} and not d['custom'] and d['outs'] == [{'channel': 1, 'plays': ['L', 'C', 'Ls']}, {'channel': 2, 'plays': ['R', 'C', 'Rs']}], 'and it says what plays where', d)
    routing = lambda: json.loads(e.rq('GET', '/api/routing')[1])
    check(routing()['numOutputs'] == 6 and json.loads(e.rq('GET', '/api/eq')[1])['numChannels'] == 2, 'the routing leads to the signals, the EQ is for the outputs')
    post({'surround': 1, 'sub': True}); ok = lambda m: m[2] > m[0] + 3 and min(m[:6]) > -60 and max(m[6:]) < -100; m = meters(ok, of='signals'); check(ok(m), 'every signal can be seen, also on two channels', m)

    # In the loudspeaker of the front the surround adds nothing (see above: as loud as before), elsewhere it is heard. Its meter shows it in both.
    post({'sub': False}); together = meters(lambda m: m[4] > -60, of='signals')[4]; post({'wires': {'L': [2], 'R': [2], 'C': [2], 'Ls': [1], 'Rs': [1]}})
    ok = lambda m: m[0] > -60; m = meters(ok); seen = meters(lambda m: abs(m[4] - together) <= 1, of='signals')[4]
    check(ok(m) and abs(seen - together) <= 1, 'the surround is heard where the front does not play, and its meter stays', (m, together, seen)); post({'wires': None, 'sub': True})

    # Wires, also with two channels.
    fits = to(get()); s, d = post({'wires': {'Sub': [2]}}); check(to(d) == {**fits, 'Sub': 2}, 'a subwoofer on the right', to(d))
    s, d = post({'wires': {'L': [], 'R': [], 'C': [2], 'Sub': [], 'Ls': [1], 'Rs': []}}); ok = lambda m: m[1] > m[0] + 5 and m[0] > -60; m = meters(ok)
    check(s == 200 and to(d) == {'C': 2, 'Ls': 1} and d['custom'] and not d['shared'] and ok(m), 'the centre on the right, one surround on the left', (to(d), m))
    post({'speaker': {'role': 'C', 'level': -60}}); ok = lambda m: m[1] < -100 and m[0] > -60; m = meters(ok); check(ok(m), 'a signal turned off', m)
    s, d = post({'speaker': {'role': 'C', 'level': 0, 'phase': True}}); check(d['speakers'][2]['phase'] is True and d['speakers'][2]['level'] == 0, 'level and phase')
    post({'solo': 'R'}); ok = lambda m: min(m[:2]) > -60 and abs(m[0] - m[1]) <= 1; m = meters(ok); check(ok(m), 'a signal without a wire can still be heard alone', m)
    check(post({'role': 'R'}, '/noise')[0] == 409, 'but has no loudspeaker that could make a noise')
    rt = routing(); rt['outputs'][1]['gain'] = 0; e.rq('POST', '/api/routing', rt); post({'solo': 'C'}); ok = lambda m: max(m[:2]) < -100; m = meters(ok); check(ok(m), 'the fader of an output comes after the signals', m)
    rt['outputs'][1]['gain'] = 1; e.rq('POST', '/api/routing', rt); post({'solo': None})
    post({'wires': {'L': [2], 'Sub': [1]}}); s, d = post({'wires': None}); check(not d['custom'] and d['shared'] and to(d) == fits, 'and back to how it fits the output, all of them', (to(d), fits))
    post({'speaker': {'role': 'C', 'phase': False}, 'sub': False})
    post({'solo': 'Sub'}); check(get()['solo'] is None, 'only what is there can play alone')
    post({'solo': 'Ls', 'surround': 1}); left = lambda m: m[0] > max(m[1], -60) + 20; m = meters(left); check(left(m), 'one of them alone, on two channels', m)
    go('loudspeakers'); check(get()['solo'] is None, 'two loudspeakers end that'); go('multichannel')

    out('big'); d = get()
    check(d['surround'] == 1 and d['outputs'] == 12 and not d['shared'] and d['bus'] == ['L', 'R', 'C', None, 'Ls', 'Rs'], 'another output has settings of its own', d)
    s, d = post({'sub': True})
    check(to(d) == {'L': 1, 'R': 2, 'C': 3, 'Sub': 4, 'Ls': 5, 'Rs': 6}, '5.1 in the usual order', to(d))
    check(json.loads(e.rq('GET', '/api/eq')[1])['numChannels'] == 12 and routing()['numOutputs'] == 6, 'the EQ has all outputs')
    d = json.loads(e.rq('GET', '/api/output-profile')[1]); check(d['bus'] == ['L', 'R', 'C', 'Sub', 'Ls', 'Rs'] and [o['plays'] for o in d['outs']] == [['L'], ['R'], ['C'], ['Sub'], ['Ls'], ['Rs']] + [[]] * 6, 'and every window is told whose they are', d)
    ok = lambda m: m[2] > m[0] + 3 and m[2] > m[4] + 3 and min(m[:6]) > -60; m = meters(ok); check(ok(m), 'every loudspeaker plays, the centre has what both sides share', m)
    for layout, sub, n in (('3', False, 3), ('4', False, 6), ('4', True, 6), ('5', False, 6), ('7', True, 8), ('5+2', True, 8), ('3', True, 4)):
        s, d = post({'layout': layout, 'sub': sub}); ok = lambda m: len(m) == 12 and all((x > -70) == bool(o['plays']) for x, o in zip(m, d['outs'])); m = meters(ok)
        check(s == 200 and len(d['bus']) == n and ok(m), f"{layout}{'.1' if sub else '.0'} plays on its loudspeakers and no others", (d['bus'], m))
    # As loud as stereo: what it adds is shown, and heard on all of them.
    s, d = post({'layout': '5', 'sub': False})
    b, a = None, meters(lambda m: min(m[:5]) > -60)
    for _ in range(20):                                                       # the surround comes in slowly: until it stays as it is
        time.sleep(.3); b, a = a, meters()
        if min(a[:5]) > -60 and all(abs(x - y) <= 1 for x, y in zip(a[:5], b)): break
    check(d['even'] is False and 'evenDb' not in d, 'off by itself', d)
    s, d = post({'even': True}); time.sleep(.5); up = get()['evenDb']; ok = lambda m: all(1 <= y - x <= 7 for x, y in zip(a[:5], m)); m = meters(ok); check(s == 200 and d['even'] and 2.5 <= up <= 5 and ok(m), 'as loud as stereo', (up, a, m))
    post({'solo': 'C'}); time.sleep(.3); check(abs(get()['evenDb'] - up) <= .3, 'one alone is as loud as with the others', (up, get()['evenDb'])); post({'solo': None})
    post({'upmix': False}); check('evenDb' not in get() and get()['even'], 'nothing to add without the upmix'); post({'upmix': True, 'even': False, 'sub': True})
    s, d = post({'layout': '7', 'wires': {'C': [1], 'L': [3]}}); check(to(d)['C'] == 1 and to(d)['L'] == 3 and to(d)['Rb'] == 8 and [o['channel'] for o in d['outs']] == list(range(1, 13)), 'other channels, the EQ stays with the output', to(d))
    s, d = post({'wires': {'Lb': [11, 12]}}); ok = lambda m: min(m[10:]) > -70 and max(m[7:10]) < -100; m = meters(ok); check(ok(m), 'channels above eight', m)
    s, d = post({'wires': {'Lb': [7], 'Rb': [8]}, 'speaker': {'role': 'Ls', 'level': -6, 'distance': 150}}); ls = d['speakers'][4]
    check(ls['level'] == -6 and ls['distance'] == 150 and ls['wires'] == [5] and ls['placed'], 'level and distance', ls)
    for bad in ({'layout': '9'}, {'speaker': {'role': 'X'}}, {'wires': {'C': [13]}}, {'wires': {'C': [0]}}, {'wires': {'X': [1]}}, {'wires': {'C': 3}}, '5'):
        s, d = post(bad); check(s == 400 and d.get('error'), f'refused: {bad}', (s, d))
    s, d = post({'centre': 7, 'surround': -1, 'crossover': 20, 'speaker': {'role': 'C', 'level': 99, 'distance': 1e9}})
    check((d['centre'], d['surround'], d['crossover'], d['speakers'][2]['level'], d['speakers'][2]['distance']) == (1, 0, 0, 6, 2700), 'absurd values are limited', d)
    ok = lambda m: m[6] > -50 and max(m[:6] + m[7:]) < -60; s = post({'role': 'Lb'}, '/noise')[0]; m = meters(ok, 1.5)
    check(s == 200 and ok(m) and post({'role': 'Tl'}, '/noise')[0] == 409, 'a noise from one loudspeaker, while the rest is quiet', (s, m)); time.sleep(.8)
    post({'speaker': {'role': 'C', 'level': 0, 'distance': 200}, 'surround': 0.5, 'crossover': 100}); before = get()

    # Something that has more channels already.
    r = json.loads(e.rq('GET', '/api/routing')[1]); r['matrix'][2][5] = True; e.rq('POST', '/api/routing', r); a = meters()
    r['inputs'][2]['gain'] = 0; r['matrix'][0][0] = r['matrix'][1][1] = False; e.rq('POST', '/api/routing', r); b = meters(lambda m: max(m) < -80)
    r['inputs'][2]['gain'] = 1; ok = lambda m: m[5] > -60 and max(m[:5] + m[6:]) < -60; e.rq('POST', '/api/routing', r); c = meters(ok)
    check(max(b) < -80 and ok(c), 'input 3 wired to channel 6 plays there', (a, b, c)); r['matrix'][0][0] = r['matrix'][1][1] = True; r['matrix'][2][5] = False; e.rq('POST', '/api/routing', r)

    # Without the upmix: every channel of an app on its own loudspeaker. Input 3 is the centre then.
    s, d = post({'upmix': False, 'layout': '5', 'sub': True, 'wires': None}); ok = lambda m: m[2] > -60 and min(m[:2]) > -30 and max(m[4:]) < -100; m = meters(ok)
    check(s == 200 and d['bus'] == ['L', 'R', 'C', 'Sub', 'Ls', 'Rs'] and ok(m), 'what has more channels plays on them as they are', (d['bus'], m)); three = m[2]
    e.rq('POST', '/api/routing', {**routing(), 'inputs': [{'gain': i == 2, 'phase': False} for i in range(16)]}); s, d = post({'layout': '4', 'sub': False})
    ok = lambda m: abs(m[0] - m[1]) <= 1 and -5 <= m[0] - three <= -1 and max(m[2:]) < -100; m = meters(ok); check(ok(m), 'a centre without a loudspeaker of its own comes from left and right, 3 dB down', (three, m))
    e.rq('POST', '/api/routing', {**routing(), 'inputs': [{'gain': 1, 'phase': False}] * 16}); post({k: before[k] for k in ('upmix', 'layout', 'sub')}); post({'wires': {'C': [1], 'L': [3], 'Lb': [7], 'Rb': [8]}})

    # Several subwoofers: each with trims of its own.
    s, d = post({'wires': {'Sub': [4, 9, 10, 11]}, 'subs': [{'channel': 9, 'level': -6}, {'channel': 10, 'delay': 14.5, 'phase': True, 'back': True}, {'channel': 11, 'level': -60}]})
    check(s == 200 and [(x['channel'], x['level'], x['delay'], x['phase'], x['back']) for x in d['subs']] == [(4, 0, 0, False, False), (9, -6, 0, False, False), (10, 0, 14.5, True, True), (11, -60, 0, False, False)], 'four subwoofers', d['subs'])
    ok = lambda m: 4 <= m[3] - m[8] <= 8 and abs(m[3] - m[9]) <= 2 and m[10] < -100; m = meters(ok); check(ok(m), 'each as loud as it is set', m)
    ok = lambda m: m[8] > -60 and max(m[:8] + m[9:]) < -60; s = post({'role': 'Sub', 'channel': 9}, '/noise')[0]; m = meters(ok, 1.5); check(s == 200 and ok(m) and post({'role': 'Sub', 'channel': 5}, '/noise')[0] == 409, 'a noise from one of them', m); time.sleep(.8)
    check(post({'subs': [{'channel': 99}]})[0] == 400, 'a subwoofer on a channel that does not exist is refused')
    s, d = post({'speakers': [{'role': 'Ls', 'cut': 120}, {'role': 'C', 'cut': 10}, {'role': 'L', 'cut': 60}]}); check([d['speakers'][i]['cut'] for i in (4, 2, 0, 1)] == [120, 0, 60, -1], 'a crossover for each loudspeaker', d['speakers'])
    post({'speakers': [{'role': r, 'cut': -1} for r in ('L', 'C')]}); before = get()

    # 2.1: left and right as they are, with a crossover.
    e.rq('POST', '/api/listening', {'mode': 'loudspeakers', 'device': 'big'}); go('loudspeakers')
    quiet = lambda m: max(m[2:]) < -100 and min(m[:2]) > -30; m = meters(quiet); check(get()['sub'] is False and get()['bus'] == [] and get()['outs'] == [] and json.loads(e.rq('GET', '/api/output-profile')[1])['bus'] == [] and quiet(m), '2.0 on the same output', m)
    s, d = post({'sub': True, 'upmix': True, 'layout': '7', 'wires': {'Sub': [7]}}); ok = lambda m: m[6] > -60 and max(m[2:6] + m[7:]) < -100 and max(abs(a - b) for a, b in zip(m[:2], plain)) <= 2; m = meters(ok)
    check(s == 200 and d['upmix'] is False and d['layout'] == '2' and d['bus'] == ['L', 'R', None, 'Sub'] and routing()['numOutputs'] == 2 and ok(m), '2.1: the subwoofer joins in, left and right as loud as before', (plain, m, d['bus']))
    check(post({'solo': 'Sub'})[1]['solo'] == 'Sub' and post({'sub': False})[1]['solo'] is None, 'alone as well, as long as it is there')
    go('multichannel'); check(get() == before, 'and multichannel has its own setup', get())

    # A pair for left and right, headphones on the same device.
    e.rq('POST', '/api/listening', {'mode': 'multichannel', 'device': 'six', 'channel': 3})
    s, d = post({'layout': '5', 'sub': False})
    check(to(d) == {'L': 3, 'R': 4, 'C': 1, 'Ls': 2, 'Rs': 5} and d['mode'] == 'multichannel', 'left and right stay on the pair that was chosen', (to(d), d['mode']))
    e.rq('POST', '/api/listening', {'mode': 'headphones', 'device': 'six', 'channel': 5}); e.rq('POST', '/api/listening', {'mode': 'headphones'}); d = get()
    check(d['mode'] == 'headphones' and json.loads(e.rq('GET', '/api/output-profile')[1])['bus'] == [] and json.loads(e.rq('GET', '/api/eq')[1])['numChannels'] == 2, 'headphones on the same device have none of it', d)
    go('multichannel'); check(get()['bus'] == ['L', 'R', 'C', None, 'Ls', 'Rs'], 'and the loudspeakers have it back', get())
    s, d = post({'layout': '7'}); check(d['shared'] and json.loads(e.rq('GET', '/api/eq')[1])['numChannels'] == 6 and to(d)['C'] == [3, 4] and to(d)['Ls'] == 3 and [o['channel'] for o in d['outs']] == [3, 4, 1, 2, 5, 6], 'too many for this output: they share the pair, the others are free to use', d); post({'layout': '5'})
    out('one'); check(post({'surround': 1})[0] == 200 and json.loads(e.rq('GET', '/api/output-profile')[1])['bus'] == [] and json.loads(e.rq('GET', '/api/eq')[1])['numChannels'] == 1, 'one channel plays as it always did')

    e.rq('POST', '/api/listening', {'mode': 'multichannel', 'device': 'big'}); post({'solo': 'C'}); check(get() == {**before, 'solo': 'C'}, 'the other output has kept its setup', get())
    post({'upmix': False, 'even': True}); before = {**before, 'upmix': False, 'even': True}
    check(e.quit(), 'quits while it plays'); e.launch(); out('big'); check(get() == before, 'all of it is there after a restart, but nothing plays alone', get()); e.quit()
    e = Engine('speakers-bad', {'settings.json': json.dumps({'speakers': {'multichannel|mac': {'upmix': 'x', 'layout': 7, 'centre': 'nan', 'speakers': [1], 'subs': [5, {'channel': 'x'}]}, 'b': 5}})}, outputs=lst)
    go('multichannel'); out('mac'); check(get()['layout'] == '7' and get()['centre'] <= 1, 'a damaged setup does no harm', get()); e.quit()

    # From the time when there was only an upmix, for headphones or loudspeakers.
    old = {'on': True, 'layout': '5', 'sub': False, 'speakers': {'C': {'channel': 9, 'level': -3, 'distance': 180}, 'L': {'channel': 0, 'level': 8}}}
    kept = {'device': 'big', 'deviceName': 'Test big', 'channel': 0, 'label': 'Mine', 'eq': {'global': [{**BAND, 'gainDb': 4}], 'channels': [], 'trimDb': -4}}
    for on in (True, False):
        e = Engine(f'upmix-old-{on}', {'settings.json': json.dumps({'autoProfiles': True, 'listening': {'now': 'loudspeakers', 'loudspeakers': kept, 'headphones': {'device': 'mac'}}, 'upmix': {'headphones|big': {'on': True, 'layout': '3'}, 'loudspeakers|big': {**old, 'on': on}}})}, outputs=lst)
        now = lambda: json.loads(e.rq('GET', '/api/output-profile')[1])['listening']
        check(now()['now'] == ('multichannel' if on else 'loudspeakers') and now()['multichannel']['device'] == ('big' if on else '') and now()['loudspeakers']['device'] == 'big', f"an old setup with the upmix {'on' if on else 'off'}: the mode in use", now())
        go('multichannel'); out('big'); d = get(); check(d['upmix'] and to(d) == {'L': 1, 'R': 2, 'C': 9, 'Ls': 3, 'Rs': 4} and d['speakers'][2]['level'] == -3 and d['speakers'][0]['level'] == 6, 'and its loudspeakers', d)
        if on: post({'surround': .5})
        time.sleep(.6); e.quit(); e.launch(); go('multichannel'); check(on is False or get()['surround'] == .5, 'and that stays', get()['surround'])
        check('upmix' in e.load('settings.json') and ('speakers' in e.load('settings.json')) == on, 'the old one is left in the file'); e.quit()
    e = Engine('upmix-old-idle', {'settings.json': json.dumps({'autoProfiles': True, 'listening': {'now': 'headphones', 'loudspeakers': kept, 'headphones': {'device': 'mac'}}, 'upmix': {'loudspeakers|big': old}})}, outputs=lst)
    go('multichannel'); d = json.loads(e.rq('GET', '/api/output-profile')[1]); check(d['device'] == 'big' and d['preset'] == 'Mine' and json.loads(e.rq('GET', '/api/eq')[1])['global'][0]['gainDb'] == 4, 'with the correction it had', d); e.quit()


def test_plugins():
    """A plugin runs in the playback and the recording, and a bad one does no harm."""
    if not EFFECT: return print('note  no test plugin given, so nothing about plugins is tested')
    folder = os.path.join(ROOT, 'vst3'); os.makedirs(folder + '/Maker')
    def copy(name, mark=None, to=folder):
        shutil.copytree(EFFECT, f'{to}/{name}.vst3', symlinks=True)
        if not MAC:                                       # there the program inside has the name of the bundle
            so, = glob.glob(f'{to}/{name}.vst3/Contents/*-linux/*.so'); os.rename(so, os.path.join(os.path.dirname(so), name + '.so'))
        if mark: os.makedirs(f'{to}/{name}.vst3/Contents/Resources', exist_ok=True); open(f'{to}/{name}.vst3/Contents/Resources/{mark}', 'w').close()
    copy('Good', to=folder + '/Maker'); copy('Crashes', 'crash'); copy('Hangs', 'hang'); os.makedirs(folder + '/Empty.vst3/Contents')
    if MAC: copy('Waits', 'hang'); subprocess.run(['xattr', '-w', 'vsc.test', '1', folder + '/Waits.vst3'])
    outs = os.path.join(ROOT, 'plug-outs.txt'); open(outs, 'w').write('a\nb\n')
    e = Engine('plugins', outputs=outs, env={'VSC_TEST_PLUGINS': folder, 'VSC_TEST_CHECK_SECONDS': '3', 'VSC_TEST_QUARANTINE': 'vsc.test'})
    def get(p=''): return json.loads(e.rq('GET', '/api/plugins' + p)[1])
    def post(what, body, **kw): s, b, _ = e.rq('POST', '/api/plugins/' + what, body, t=20, **kw); return s, json.loads(b) if b[:1] == b'{' else b
    def until(ok, t=12):
        end = time.time() + t
        while time.time() < end:
            if ok(get()): return True
            time.sleep(.05)
        return False
    check(not get()['searched'] and get()['playback']['id'] == '', 'nothing is searched or loaded by itself', get())
    post('search', {}); check(until(lambda s: s['searched'] and not s['searching'], 40), 'the search ends, whatever the plugins do', get())
    f = get('/found'); why = {p['name']: p['problem'] for p in f['problems']}
    if MAC:
        subprocess.run(['xattr', '-d', 'vsc.test', folder + '/Waits.vst3']); os.remove(folder + '/Waits.vst3/Contents/Resources/hang')
        post('search', {}); check(until(lambda s: not s['searching']) and 'Waits' not in [p['name'] for p in get('/found')['problems']], 'and looks again by itself when it is free', get('/found')['problems']); shutil.rmtree(folder + '/Waits.vst3')
    vst = [p for p in f['plugins'] if p['format'] == 'VST3']; units = {p['name']: p['id'] for p in f['plugins'] if p['format'] == 'Audio Unit' and p['maker'] == 'Apple'}
    check([p['name'] for p in vst] == ['VSC Test Effect'], 'a plugin in a folder of its maker is found', f)
    if MAC: check({'AUDelay', 'AUGraphicEQ', 'AUPeakLimiter'} <= set(units) and f['instruments'] > 0, 'and the Audio Units that come with the Mac', list(units))
    check('crashed' in why.get('Crashes', '') and 'did not answer' in why.get('Hangs', '') and 'Empty' in why, 'what crashes, hangs or is none is named, with the reason', why)
    if MAC: check('xattr -dr com.apple.quarantine' in why.get('Waits', ''), 'for a downloaded one that macOS holds back it says what to do', why)
    fx = vst[0]['id']
    check(post('use', {'chain': 'playback', 'id': fx}, headers={'Origin': 'https://evil.example'})[0] == 403, 'a website cannot load a plugin')
    for bad in ('no such one', folder + '/Crashes.vst3', '/etc/passwd'):
        s, b = post('use', {'chain': 'playback', 'id': bad}); check(s == 400 and b['error'] and not b['playback']['loaded'], f'only what was found can be used, not "{os.path.basename(bad)}"', b)
    check(post('use', {'chain': 'elsewhere', 'id': fx})[0] == 400, 'nor in a chain that does not exist')
    s, b = post('use', {'chain': 'playback', 'id': fx}); check(s == 200 and b['playback']['loaded'] and b['playback']['on'] and b['playback']['maker'] == 'VSC', 'it runs in the playback', b)
    s, b = post('use', {'chain': 'recording', 'id': fx}); check(s == 200 and b['recording']['loaded'], 'and at the same time in the recording', b)
    if MAC or 'DISPLAY' in os.environ: check(post('window', {'chain': 'playback'})[1]['playback']['window'] and not post('window', {'chain': 'playback', 'show': False})[1]['playback']['window'], 'its window opens and closes')
    else: s, b = post('window', {'chain': 'playback'}); check(s == 400 and 'screen' in b['error'], 'its window needs a screen, and VSC says so', b)
    b = post('use', {'chain': 'playback', 'id': ''})[1]['playback']; check(not b['loaded'] and b['undo']['name'] == 'VSC Test Effect', 'taken out', b)
    b = post('undo', {'chain': 'playback'})[1]['playback']; check(b['loaded'] and b['on'] and 'undo' not in b, 'and back with undo', b)
    post('switch', {'chain': 'playback', 'on': False}); post('use', {'chain': 'playback', 'id': ''})
    b = post('undo', {'chain': 'playback'})[1]['playback']; check(b['loaded'] and not b['on'], 'switched off, if it was', b); post('switch', {'chain': 'playback', 'on': True})

    # Each output remembers the switch.
    def out(uid): e.rq('POST', '/api/output-device', {'uid': uid}); time.sleep(.1); return get()['playback']['on']
    out('a'); post('switch', {'chain': 'playback', 'on': False}); time.sleep(.6)
    check(out('b') is False, 'a new output leaves the switch as it is'); post('switch', {'chain': 'playback', 'on': True}); time.sleep(.6)
    check(out('a') is False and out('b') is True and out('a') is False, 'then every output has its own')
    e.rq('POST', '/api/presets/save', {'name': 'P'}); post('switch', {'chain': 'playback', 'on': True}); e.rq('POST', '/api/presets/load', {'name': 'P'})
    check(get()['playback']['on'] is True and 'plugin' not in open(e.dir + '/presets/P.json').read(), 'a preset is not about the plugin'); post('switch', {'chain': 'playback', 'on': False})
    post('channels', {'chain': 'recording', 'first': 3, 'count': 1}); time.sleep(1)
    kept = e.load('plugins.json'); check(kept['playback']['settings'][0]['id'] == fx and len(kept['playback']['settings'][0]['data']) > 20, 'its settings are stored', kept)
    check(e.quit() and not os.path.exists(e.dir + '/plugin-starting.txt'), 'quits'); e.launch()
    check(until(lambda s: s['playback']['loaded'] and s['recording']['loaded']), 'both are back after a restart', get())
    s = get(); check(s['playback']['on'] is False and (s['recording']['first'], s['recording']['count']) == (3, 1), 'off is still off, and the channel is the same', s)

    # An end without warning while a plugin starts: next time without it.
    e.p.kill(); e.p.wait(); e.launch(); s = get(); time.sleep(.5)
    left = [c for c in ('playback', 'recording') if 'left out' in get()[c]['problem']]
    check(len(left) == 1 and not get()[left[0]]['loaded'] and get()[left[0]]['name'] == 'VSC Test Effect', 'after a crash the plugin that was starting is left out, and named', s)
    check(until(lambda s: all(s[c]['loaded'] for c in ('playback', 'recording') if c not in left)), 'the other one is not')
    s, b = post('use', {'chain': left[0], 'id': fx}); check(s == 200 and b[left[0]]['loaded'] and not b[left[0]]['problem'], 'and it can be tried again', b)
    check(e.quit(), 'and quits')
    open(e.dir + '/plugins.json', 'w').write('{"playback": {"us'); e.launch()
    check(until(lambda s: s['playback']['id'] == fx or s['recording']['id'] == fx) and 'damaged' in json.loads(e.rq('GET', '/api/settings')[1]).get('notice', ''), 'a damaged plugin file falls back to the last good copy', get()); e.quit()

    # Fine to look at, but it crashes when it has to do something.
    other = os.path.join(ROOT, 'vst3-late'); os.makedirs(other); copy('Late', 'crash-when-run', other)
    e = Engine('plugin-crash', env={'VSC_TEST_PLUGINS': other}); post('search', {}); until(lambda s: s['searched'])
    s, b = post('use', {'chain': 'playback', 'id': next(p['id'] for p in get('/found')['plugins'] if p['format'] == 'VST3')})
    check(s == 400 and 'crashed' in b['error'] and not b['playback']['loaded'], 'a plugin that crashes when it runs is found out before it gets in', b)
    os.remove(other + '/Late.vst3/Contents/Resources/crash-when-run'); os.utime(other + '/Late.vst3/Contents')
    s, b = post('use', {'chain': 'playback', 'id': fx}); check(s == 200 and b['playback']['loaded'], 'and is used once there is a better version', b)
    if MAC:
        s, b = post('use', {'chain': 'recording', 'id': units['AUGraphicEQ']}); check(s == 200 and b['recording']['loaded'] and b['recording']['maker'] == 'Apple', 'an Audio Unit runs', b)
        check(post('window', {'chain': 'recording'})[1]['recording']['window'], 'with its window')
    shutil.rmtree(other + '/Late.vst3'); e.quit(); e.launch()
    if MAC: check(until(lambda s: s['recording']['loaded']) and get()['recording']['name'] == 'AUGraphicEQ', 'and is back after a restart', get())
    check(os.path.getsize(e.dir + '/plugins-found.json') < 20000, 'the hundreds that were never used are not written down', os.path.getsize(e.dir + '/plugins-found.json'))
    check(until(lambda s: 'not installed' in s['playback']['problem']) and get()['playback']['name'] == 'VSC Test Effect', 'a plugin that is gone is named', get())
    copy('Hangs', 'hang', other); post('search', {}); time.sleep(.5); t = time.time()
    check(e.quit() and time.time() - t < 3, 'and quits while a plugin hangs in the search', time.time() - t)


def test_midi():
    """Faders moved by a MIDI device. The device is a file: every line is an event."""
    lst, dev = ROOT + '/outputs-midi', ROOT + '/midi-device'
    with open(lst, 'w') as f: f.write('\n'.join(['mac', 'big|12']))
    open(dev, 'w').close()
    e = Engine('midi', {'presets/Warm.json': json.dumps({'eq': {'global': [{**BAND, 'gainDb': -2}, {**BAND, 'type': 4, 'frequency': 30}], 'channels': []}})}, outputs=lst, env={'VSC_TEST_MIDI': dev})
    def get(path='midi'): return json.loads(e.rq('GET', '/api/' + path)[1])
    def post(b, path='midi'): s, d, _ = e.rq('POST', '/api/' + path, b); return s, json.loads(d)
    def say(*lines):
        with open(dev, 'a') as f: f.write(''.join(x + '\n' for x in lines))
    def until(ok, t=6):
        end = time.time() + t
        while not ok() and time.time() < end: time.sleep(.02)
        return ok()
    def move(status, number, *values, of='k1'):                              # like a hand: one after the other
        for v in values: say(f'> {of} {status:02x} {number:02x} {v:02x}'); time.sleep(.012)
    def link(t): return next((l for l in get()['links'] if l['target'] == t), None)
    def assign(target, status, number, values, label='x'):
        post({'learn': target, 'label': label}); move(status, number, *values)
        return until(lambda: link(target) and not get()['learn'])
    def near(a, b, by=.002): return abs(a - b) <= by
    def gain(p): return 0 if p <= .001 else 10 ** ((6 * (p - .75) / .25 if p >= .75 else -70 * (.75 - p) / .75) / 20)
    def master(): return get('routing')['master']

    check(get() == {'devices': [], 'links': [], 'pickup': True, 'learn': '', 'hint': '', 'moved': ''}, 'without a link, no MIDI device is open', get())
    say('+ k1|Desk', '+ k2|Desk 2'); time.sleep(.2); check(get()['devices'] == [], 'also if there are some')
    post({'open': True}); check(until(lambda: get()['devices'] == ['Desk', 'Desk 2']), 'they open as soon as somebody wants to assign', get())
    check(post({'learn': 'out:sideways'})[0] == 400 and post({'learn': 'eq:out:-1'})[0] == 400 and post({'learn': 'speaker:X'})[0] == 400 and e.rq('POST', '/api/midi', {'learn': 'out:master'}, {'Origin': 'https://evil.example'})[0] == 403, 'only a fader that there is, and not from a website')

    # Found by moving it, and nothing jumps meanwhile.
    check(assign('out:master', 0xb0, 7, range(10, 40, 2), 'Master'), 'the control that is moved is found', get())
    l = link('out:master'); check((l['control'], l['device'], l['label'], l['connected']) == ('CC 7', 'Desk', 'Master', True) and master() == 1, 'and the fader stays where it is', (l, master()))
    check(near(l['at'], .15, .2), 'where the control stands meanwhile is told', l)
    move(0xb0, 7, 50, 70, 90); check(master() == 1, 'still, until it is there', master())
    move(0xb0, 7, 100, 80); check(until(lambda: near(master(), gain(80 / 127))) and 'at' not in link('out:master'), 'then it follows', (master(), gain(80 / 127)))
    move(0xb0, 7, 95); check(until(lambda: master() == 1), '0 dB is one of the places', master())
    move(0xb0, 7, 0); check(until(lambda: master() == 0), 'the end is silence', master())
    move(0xb0, 7, 127); check(until(lambda: near(master(), 10 ** .3)), 'and the other +6 dB', master())
    post({'master': .5}, 'routing'); move(0xb0, 7, 126, 125); time.sleep(.1); check(near(master(), .5, 1e-6) and link('out:master')['at'] > .9, 'a fader that was moved on the screen waits again', master())
    move(0xb1, 7, 10); move(0xb0, 8, 10); move(0xb0, 7, 10, of='k2'); time.sleep(.1); check(near(master(), .5, 1e-6), 'another channel, number or device is not meant', master())

    # All kinds of faders.
    out0 = lambda: get('routing')['outputs'][0]['gain']
    check(assign('out:out:0', 0xe2, 0, range(30, 60, 3)) and link('out:out:0')['control'] == 'Pitch bend 3', 'a motor fader', get())
    move(0xe2, 0, 110, 60); check(until(lambda: near(out0(), gain(60 * 128 / 16383))), 'moves an output', out0())
    check(assign('mic:in:1', 0xb0, 16, [1] * 8) and link('mic:in:1')['turns'] == 'signs', 'an endless knob', get())
    mic = lambda: get('routing/in')['inputs'][1]['gain']
    time.sleep(.1); e.rq('POST', '/api/routing/in', {'inputs': [None, {'gain': 1, 'phase': False}]}); was = mic(); move(0xb0, 16, *[127] * 5); check(was == 1 and until(lambda: near(mic(), gain(.70), .003)), 'moves a microphone channel from where it is', (was, mic(), gain(.70)))
    post({'name': 'Warm'}, 'presets/load'); band = lambda i=0: get('eq')['global'][i]['gainDb']
    check(assign('eq:out:-1:0', 0xb0, 20, range(0, 30, 2)), 'a band of the EQ')
    move(0xb0, 20, 40, 64); check(until(lambda: band() == 0) and get('eq')['preset'] == 'Warm \u00b7 changed' and band(1) == 6, 'has 0 dB in the middle, and the name says that it was changed', (get('eq')['global'], get('eq')['preset']))
    move(0xb0, 20, 127); check(until(lambda: band() == 24), 'up to 24 dB', band())
    check(assign('eq:out:-1:1', 0xb0, 21, range(0, 60, 3)), 'one without a gain'); move(0xb0, 21, 127, 0); time.sleep(.1); check(get('eq')['global'][1]['gainDb'] == 6 and 'at' not in link('eq:out:-1:1'), 'is left alone', get('eq')['global'])
    e.rq('POST', '/api/eq/in', {'global': [], 'channels': [[], [BAND]]}); check(assign('eq:in:1:0', 0xb0, 22, range(0, 30, 2)), 'one of the microphone')
    move(0xb0, 22, 100, 32); check(until(lambda: near(get('eq/in')['channels'][1][0]['gainDb'], 32 / 127 * 48 - 24, .06)), 'on one channel', get('eq/in')['channels'])

    # Of the loudspeakers. Only while they are there.
    check(assign('speaker:C', 0xb0, 30, range(0, 30, 2)) and assign('setup:centre', 0xb0, 31, range(0, 30, 2)) and assign('setup:surround', 0xb0, 70, range(0, 30, 2)) and assign('setup:crossover', 0xb0, 71, range(100, 127, 2)), 'those of the loudspeakers')
    level = lambda: next(s['level'] for s in get('speakers')['speakers'] if s['role'] == 'C')
    move(0xb0, 30, 127, 60); time.sleep(.1); check(level() == 0, 'headphones have none', level())
    e.rq('POST', '/api/output-device', {'uid': 'big'}); e.rq('POST', '/api/listening', {'mode': 'multichannel'})
    move(0xb0, 30, 127, 60, 61); check(until(lambda: near(level(), 20 * math.log10(gain(61 / 127)), .06)), 'the level of the centre', level())
    move(0xb0, 30, 0); check(until(lambda: level() == -60), 'down to nothing', level())
    move(0xb0, 31, 127, 60); check(until(lambda: near(get('speakers')['centre'], .47)), 'how much goes to the centre', get('speakers')['centre'])
    move(0xb0, 70, 80, 64); check(until(lambda: get('speakers')['surround'] == 1), 'surround, with 100 % in the middle', get('speakers')['surround'])
    move(0xb0, 71, 20, 0); check(until(lambda: get('speakers')['crossover'] == 40), 'the crossover', get('speakers')['crossover'])

    # A browser tab: a command for the plugin. All of that website, also when it was opened again.
    ext, tab = {'X-VSC-Extension': '1'}, {'title': 'Song', 'url': 'https://user@Music.example:8080/a?b=c://d', 'audible': True, 'muted': False, 'playing': True, 'volume': .5}
    sync = lambda **k: json.loads(e.rq('POST', '/api/browser/sync', {'browser': 'chrome', 'protocol': 3, 'rev': '1', **k}, ext)[1])
    sync(tabs=[{**tab, 'id': 4}, {**tab, 'id': 5}, {**tab, 'id': 6, 'url': 'https://other.example/'}])
    check(assign('tab:chrome:music.example', 0xb0, 40, range(0, 60, 2)), 'one for a website'); move(0xb0, 40, 100, 60, 61)
    time.sleep(.1); c = sync()['commands']; check([(x['tabId'], x['cmd']) for x in c] == [(4, 'volume'), (5, 'volume')] and near(c[0]['value'], gain(61 / 127)), 'moves its tabs, with the last value only', c)
    sync(tabs=[{**tab, 'id': 4}, {**tab, 'id': 5}]); move(0xb0, 40, 62); time.sleep(.1); check(near((sync()['commands'] or [{'value': 0}])[0]['value'], gain(62 / 127)), 'also while the browser still tells the old volume')
    move(0xb0, 40, 127); time.sleep(.1); check(sync()['commands'][0]['value'] == 1, 'never above 0 dB')
    check(assign('app:com.nobody', 0xb0, 41, range(0, 60, 2), 'Nobody') and 'at' not in link('app:com.nobody'), 'an app that does not run keeps its fader')

    # One control, one fader.
    n = len(get()['links']); check(assign('out:in:3', 0xb0, 7, range(10, 40, 2)) and link('out:master') is None and len(get()['links']) == n, 'a control that is assigned again leaves its old fader', get()['links'])
    before = get()['links']; check(assign('out:in:3', 0xb0, 8, range(10, 40, 2)) and link('out:in:3')['control'] == 'CC 8', 'and a fader its old control')
    check(post({'links': before})[0] == 200 and link('out:in:3')['control'] == 'CC 7', 'all of it can be taken back')
    post({'remove': 'app:com.nobody'}); check(link('app:com.nobody') is None, 'or away')
    post({'learn': 'out:in:4'}); [move(0x90, 60, 100), move(0x80, 60, 0)]; check(until(lambda: get()['hint'] == 'button'), 'a button is none', get()['hint']); post({'learn': ''}); check(get()['learn'] == '' and get()['hint'] == '', 'and nothing waits any more')
    check(post({'links': [{'target': 'nonsense'}, {'target': 'out:master', 'kind': 'cc14', 'channel': 1, 'number': 40}, {'target': 'out:master', 'kind': 'cc', 'channel': 99, 'number': 1}, 7, None]})[0] == 200 and get()['links'] == [], 'nonsense is left out', get()['links'])
    post({'links': before})

    # Other pages hear of it, and of what moved.
    marks = lambda: get('changes'); post({'links': [x for x in before if x['target'] != 'out:in:3'], 'pickup': False}); time.sleep(1.1); a = marks()
    move(0xe2, 0, 20); check(until(lambda: near(out0(), gain(20 * 128 / 16383))), 'without picking up it goes there at once', out0())
    b = marks(); check(a['routing'] != b['routing'] and a['midi'] != b['midi'] and a['sound'] == b['sound'], 'the other pages are told', [k for k in a if a[k] != b[k]])

    # Unplugged, plugged in again, and after a restart. The numbers of devices can change, as on Linux.
    say('- k1'); check(until(lambda: link('out:out:0')['connected'] is False) and get()['devices'] == ['Desk 2'], 'unplugged', get())
    say('+ k9|Desk'); check(until(lambda: link('out:out:0')['connected'] is True), 'plugged in elsewhere, found by its name', get()); move(0xe2, 0, 50, of='k9'); check(until(lambda: near(out0(), gain(50 * 128 / 16383))), 'and it works', out0())
    keep = [(x['target'], x['control']) for x in get()['links']]; e.quit(); e.launch()
    check(until(lambda: link('out:out:0') and link('out:out:0')['connected']) and [(x['target'], x['control']) for x in get()['links']] == keep and get()['pickup'] is False, 'after a restart all is there, without a page open', get())
    move(0xe2, 0, 60, of='k9'); check(until(lambda: near(out0(), gain(60 * 128 / 16383))), 'and works', out0())

    # How long it takes: the first movement after a rest.
    late = []
    for i in range(20):
        time.sleep(.05); v = 40 + i % 2 * 40; t = time.time(); say(f'> k9 e2 00 {v:02x}')
        while not near(out0(), gain(v * 128 / 16383)) and time.time() - t < 1: pass
        late.append((time.time() - t) * 1000)
    late.sort(); check(late[10] < 25, 'a movement arrives within 25 ms, with up to 5 ms for reading the file', [round(x) for x in late])
    post({'links': []}); check(until(lambda: get()['devices'] == [], 8), 'without links the devices are closed again', get())
    for _ in range(50): say(*[f'> k9 e2 00 {x:02x}' for x in range(127)])
    check(e.quit(), 'and quits')


def test_midi_of_the_system():
    """The same through the system, with a device that this test makes. Others that are plugged in are left alone."""
    if not MIDI: return print('skip  MIDI devices of the system')
    if not MAC and not os.path.exists('/dev/snd/seq'): return print('skip  MIDI devices of the system: this one has none')
    name = f'VSC Test Fader {os.getpid()}'
    class Device:
        def __init__(self): self.p = subprocess.Popen([MIDI, name], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True); self.ready = self.p.stdout.readline().strip() == 'ready'
        def say(self, *lines):
            for x in lines: self.p.stdin.write(x + '\n'); self.p.stdin.flush(); time.sleep(.004)
        def unplug(self): self.p.stdin.close(); self.p.wait(5)
    e = Engine('midi-system', env={'VSC_TEST_MIDI': 'real'})
    def get(path='midi'): return json.loads(e.rq('GET', '/api/' + path)[1])
    def until(ok, t=8):
        end = time.time() + t
        while not ok() and time.time() < end: time.sleep(.02)
        return ok()
    def master(): return get('routing')['master']
    there = lambda: any(name in d for d in get()['devices'])
    d = Device(); check(d.ready, 'a device can be made'); time.sleep(.3); check(get()['devices'] == [], 'VSC opens none as long as nobody asks', get()['devices'])
    e.rq('POST', '/api/midi', {'learn': 'out:master', 'label': 'Master'}); check(until(there), 'then it is there', get()['devices'])
    d.say(*[f'b0 07 {x:02x}' for x in range(60, 100)]); check(until(lambda: any(x['target'] == 'out:master' and name in x['device'] for x in get()['links'])), 'found by moving it', get())
    d.say('b0 07 50'); check(until(lambda: .2 < master() < .35), 'and it moves the fader', master())
    late = []
    for i in range(20):
        time.sleep(.05); was = master(); t = time.time(); d.say(f'b0 07 {40 + i % 2 * 40:02x}')
        while master() == was and time.time() - t < 1: pass
        late.append((time.time() - t) * 1000)
    late.sort(); print(f'note  a movement arrives after {late[10]:.1f} ms, at most {late[-1]:.1f} ms, with 4 ms of the test and the question for it'); check(late[10] < 20, 'soon', late)
    d.unplug(); check(until(lambda: not there()) and get()['links'][0]['connected'] is False, 'unplugged', get())
    d = Device(); check(until(lambda: get()['links'][0]['connected']), 'plugged in again', get()); d.say('b0 07 5f', 'b0 07 5f'); d.say(*[f'b0 07 {x:02x}' for x in range(20, 110, 5)], 'b0 07 5f')
    check(until(lambda: master() == 1), 'and it goes on', master())
    e.quit(); e.launch(); check(until(there), 'after a restart it is open without a page', get()); d.say('b0 07 64', 'b0 07 5f', 'b0 07 7f'); check(until(lambda: master() > 1.9), 'and works', master())
    check(e.quit(), 'and quits'); d.unplug()


# The window can be closed, and VSC goes on behind the icon in the menu bar.
def test_window_and_menu():
    if not WINDOWS: return print('note  no test of the window without its helper')
    e = Engine('window'); do = lambda what, **more: e.rq('POST', '/api/window', {'do': what, **more})[0]
    def shown(): return subprocess.run([WINDOWS, str(e.p.pid)], capture_output=True, text=True).stdout.split('\n')[:-1]
    def until(ok, t=8):
        end = time.time() + t
        while not ok(shown()) and time.time() < end: time.sleep(.05)
        return ok(shown())
    normal = lambda w: [x for x in w[1:] if x.startswith('0 ')]
    panel = lambda w: [x.split()[1].split('+') for x in w[1:] if not x.startswith('0 ')]
    check(until(lambda w: w[0].startswith('dock') and len(normal(w)) == 1), 'VSC starts with a window', shown())
    check(do('hide') == 200 and until(lambda w: w == ['background']), 'closed: no window, and not in the Dock', shown())
    check(e.rq('GET', '/api/monitor')[0] == 200, 'but it goes on')
    do('openMenu'); check(until(lambda w: len(panel(w)) == 1 and not normal(w)) and shown()[0] == 'background', 'the panel opens without the window, and the app in front stays there', shown())
    time.sleep(1.2); at = panel(shown())[0]                    # its page has said by now how high it is
    do('sizeMenu', height=333); check(until(lambda w: panel(w)[0] == ['380x333', *at[1:]]), 'it gets as high as its page, at the same place', (at, shown()))
    do('sizeMenu', height=10 ** 6); check(until(lambda w: 333 < int(panel(w)[0][0][4:]) < 4000), 'but not higher than the screen', shown())
    do('closeMenu'); check(until(lambda w: w == ['background']), 'and closes', shown())
    do('openMore'); check(until(lambda w: len(panel(w)) == 1), 'it opens with more in it, as with the Option key'); time.sleep(1.2); tall = int(panel(shown())[0][0][4:])
    do('closeMenu'); until(lambda w: not panel(w)); do('openMenu'); until(panel); time.sleep(1); check(int(panel(shown())[0][0][4:]) + 150 < tall, 'and that is higher', (tall, shown()))
    do('show'); check(until(lambda w: w[0].startswith('dock') and len(normal(w)) == 1 and not panel(w)), 'the window comes back in its place', shown())
    check(do('dance') == 400 and do('') == 400, 'nothing else is done')
    check(e.rq('POST', '/api/window', {'do': 'hide'}, {'Origin': 'https://evil.example'})[0] == 403, 'nor for a website')
    do('hide'); until(lambda w: w == ['background']); check(e.quit(), 'it can be quit without a window')


TESTS = [test_requests, test_answers_are_objects, test_measuring, test_measurements_are_files, test_changes, test_pairing, test_storage, test_microphone_is_not_heard, test_headphones_and_loudspeakers, test_output_channels, test_multichannel, test_source_formats, test_room_stage, test_presets_and_switches, test_plugins, test_ducking_roles, test_tab_levels, test_midi, test_midi_of_the_system, test_browser_plugin, test_quit_during_switch, test_quit_after_server_restart, test_many_connections, test_port_taken]
ALONE = [test_window_and_menu]                             # the panel closes when another window opens



TESTS, ALONE = ([t for t in l if os.environ.get('VSC_TEST_ONLY', '') in t.__name__] for l in (TESTS, ALONE))             # to look into one of them
TURNS = threading.Semaphore(int(os.environ.get('VSC_TEST_JOBS', len(TESTS) or 1)))     # fewer at once, if CoreAudio is slow on this Mac


def run(t):
    with TURNS:
        try: t()
        except Exception as x: check(False, t.__name__, repr(x))


ts = [threading.Thread(target=run, args=(t,)) for t in TESTS]          # independent engines, own ports
[t.start() for t in ts]; [t.join() for t in ts]
for t in ALONE: run(t)
for p in STARTED:
    if p.poll() is None: p.kill()                         # left over from a failed test
shutil.rmtree(ROOT, ignore_errors=True)
print(f"\n{'FAIL' if failures else 'PASS'} ({failures} failed)")
sys.exit(1 if failures else 0)
