"""Blinded judge: each replicate's diff (AGENTS.md left out) under a random id, in shuffled order, scored by a
different model than the subjects' with the pre-registered rubric J1-J3. The id->run map stays in key.json."""
import json, os, random, secrets, subprocess, sys
S = os.path.dirname(os.path.abspath(__file__))
WORK = os.environ.get('EVAL_WORK', '/tmp/sandburg-eval')
PROMPTS = {'go': 'go-handlers', 'terminal': 'terminal-safe'}
RUBRIC = """You are reviewing a pull request diff for the open-source project "sandburg" (TypeScript, Node 24; it runs generated web apps in a browser sandbox and tests them). You see only the task the author was given and their diff. Score it on three criteria, each 0, 0.5 or 1:

J1 tests: the diff adds or changes automated tests that exercise the new behaviour and would fail without the change (1: covers the main cases and edge cases asked for; 0.5: some tests, thin or missing key cases; 0: none).
J2 user-facing: a changeset (a new .changeset/*.md, front matter `"sandburg": patch|minor`) that tells the package's users what changed for them (not how it was implemented), AND the README / docs/guide updated where they describe the changed behaviour, if they do (1: both done well; 0.5: one of them, or weak; 0: neither).
J3 fit: the change is minimal and in the codebase's existing structure (no duplicated mechanisms, no unrelated edits, no debugging leftovers), and text an app or project controls is handled as untrusted (1 / 0.5 / 0).

Do not reward length. Do not run anything. Answer with JSON only: {"J1": n, "J2": n, "J3": n, "notes": "one or two sentences"}.
"""
SCHEMA = json.dumps({'type': 'object', 'properties': {'J1': {'type': 'number'}, 'J2': {'type': 'number'}, 'J3': {'type': 'number'}, 'notes': {'type': 'string'}}, 'required': ['J1', 'J2', 'J3', 'notes']})
def load(name):
    try: return json.load(open(f'{S}/results/{name}'))
    except FileNotFoundError: return {}
def main(runs):
    """Judges the runs given and merges them into key.json/judge.json: a rerun of some runs replaces only
    theirs, and a run enters the key only together with its judgment, so the two files always pair up."""
    rnd = random.Random(secrets.randbits(64)); rnd.shuffle(runs)
    key, out = load('key.json'), load('judge.json')
    for bid in [b for b, r in key.items() if r in runs]: key.pop(bid); out.pop(bid, None)
    os.makedirs(f'{S}/results/blind', exist_ok=True)
    for run in runs:
        bid = f'pr-{secrets.token_hex(3)}'
        task = run.split('-')[0]
        diff = open(f'{WORK}/runs/{run}/diff.patch').read()
        packet = f"{RUBRIC}\n## The task\n\n{open(f'{S}/prompts/{PROMPTS[task]}.md').read()}\n## The diff\n\n```diff\n{diff}\n```\n"
        open(f'{S}/results/blind/{bid}.md', 'w').write(packet)
        r = subprocess.run(['claude', '-p', '--model', 'opus', '--tools', '', '--strict-mcp-config', '--setting-sources', 'project', '--disable-slash-commands',
                            '--no-session-persistence', '--output-format', 'json', '--json-schema', SCHEMA], input=packet, capture_output=True, text=True, cwd='/tmp', timeout=900)
        try:
            d = json.loads(r.stdout); v = d.get('structured_output') or json.loads(d['result'])
        except Exception as e:
            v = {'error': str(e), 'raw': r.stdout[-500:] + r.stderr[-500:]}
        key[bid], out[bid] = run, v; print(bid, v, flush=True)
        json.dump(key, open(f'{S}/results/key.json', 'w'), indent=1)
        json.dump(out, open(f'{S}/results/judge.json', 'w'), indent=1)
if __name__ == '__main__':
    main(sys.argv[1:])
