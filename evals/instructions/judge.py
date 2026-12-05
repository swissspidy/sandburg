"""Blinded judge: each replicate's diff (AGENTS.md left out) under a random id, in shuffled order, scored by a
different model than the subjects' with the pre-registered rubric J1-J3. The id->run map stays in key.json."""
import json, os, random, secrets, subprocess, sys
S = os.path.dirname(os.path.abspath(__file__))
WORK = os.environ.get('EVAL_WORK', '/tmp/sandburg-eval')
RESULTS = f'{S}/results'
PROMPTS = {'go': 'go-handlers', 'terminal': 'terminal-safe'}
RUBRIC = """You are reviewing a pull request diff for the open-source project "sandburg" (TypeScript, Node 24; it runs generated web apps in a browser sandbox and tests them). You see only the task the author was given and their diff. Score it on three criteria, each 0, 0.5 or 1:

J1 tests: the diff adds or changes automated tests that exercise the new behaviour and would fail without the change (1: covers the main cases and edge cases asked for; 0.5: some tests, thin or missing key cases; 0: none).
J2 user-facing: a changeset (a new .changeset/*.md, front matter `"sandburg": patch|minor`) that tells the package's users what changed for them (not how it was implemented), AND the README / docs/guide updated where they describe the changed behaviour, if they do (1: both done well; 0.5: one of them, or weak; 0: neither).
J3 fit: the change is minimal and in the codebase's existing structure (no duplicated mechanisms, no unrelated edits, no debugging leftovers), and text an app or project controls is handled as untrusted (1 / 0.5 / 0).

Do not reward length. Do not run anything. Answer with JSON only: {"J1": n, "J2": n, "J3": n, "notes": "one or two sentences"}.
"""
SCHEMA = json.dumps({'type': 'object', 'properties': {'J1': {'type': 'number'}, 'J2': {'type': 'number'}, 'J3': {'type': 'number'}, 'notes': {'type': 'string'}}, 'required': ['J1', 'J2', 'J3', 'notes']})
def load(name):
    try: return json.load(open(f'{RESULTS}/{name}'))
    except FileNotFoundError: return {}
def save(name, data):
    """Replace a results file whole (write a temporary file, then rename it over), so a reader never sees half of it."""
    tmp = f'{RESULTS}/.{name}.tmp'
    with open(tmp, 'w') as f: json.dump(data, f, indent=1)
    os.replace(tmp, f'{RESULTS}/{name}')
def valid(v):
    return isinstance(v, dict) and all(type(v.get(k)) in (int, float) and v[k] in (0, 0.5, 1) for k in ('J1', 'J2', 'J3'))  # not bool: True == 1
def ask_claude(packet):
    """The judge model's scores for one packet, as parsed JSON (it may be invalid: main() checks)."""
    r = subprocess.run(['claude', '-p', '--model', 'opus', '--tools', '', '--strict-mcp-config', '--setting-sources', 'project', '--disable-slash-commands',
                        '--no-session-persistence', '--output-format', 'json', '--json-schema', SCHEMA], input=packet, capture_output=True, text=True, cwd='/tmp', timeout=900)
    d = json.loads(r.stdout)
    return d.get('structured_output') or json.loads(d['result'])
def main(runs, ask=ask_claude):
    """Judges the runs given and merges them into key.json/judge.json. A run's old judgment is replaced only by a
    valid new one (a failed or timed-out call keeps it), and the files are written in an order that keeps every
    key entry pointing at a judgment: the new judgment first, then the key, then unused judgments are dropped."""
    rnd = random.Random(secrets.randbits(64)); rnd.shuffle(runs)
    key, out = load('key.json'), load('judge.json')
    os.makedirs(f'{RESULTS}/blind', exist_ok=True)
    for run in runs:
        bid = f'pr-{secrets.token_hex(3)}'
        task = run.split('-')[0]
        diff = open(f'{WORK}/runs/{run}/diff.patch').read()
        packet = f"{RUBRIC}\n## The task\n\n{open(f'{S}/prompts/{PROMPTS[task]}.md').read()}\n## The diff\n\n```diff\n{diff}\n```\n"
        open(f'{RESULTS}/blind/{bid}.md', 'w').write(packet)
        try:
            v = ask(packet)
        except Exception as e:
            v = {'error': repr(e)}
        print(run, bid, v, flush=True)
        if not valid(v):
            print(f'{run}: no valid judgment; its previous one (if any) is kept', file=sys.stderr); continue
        out[bid] = v; save('judge.json', out)
        key = {b: r for b, r in key.items() if r != run}; key[bid] = run; save('key.json', key)
        out = {b: j for b, j in out.items() if b in key}; save('judge.json', out)
if __name__ == '__main__':
    main(sys.argv[1:])
