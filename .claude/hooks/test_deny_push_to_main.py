"""Tests for deny-push-to-main.py: feeds it PreToolUse payloads and checks the exit code.

Run: python3 .claude/hooks/test_deny_push_to_main.py   (exit 0 = all pass)
It never runs a real push: it builds throwaway repos in a temp dir, and the "remote" is
made with `git clone --bare`."""
import json, os, shutil, subprocess, sys, tempfile

HOOK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "deny-push-to-main.py")

d = tempfile.mkdtemp()
N = os.path.join(d, "on-main")  # a second clone, left on branch main
R = os.path.join(d, "repo")
sh = lambda *a, cwd=R: subprocess.run(a, cwd=cwd, check=True, capture_output=True)
os.makedirs(R)
sh("git", "init", "-q", "-b", "main")
sh("git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "i")
sh("git", "clone", "-q", "--bare", R, os.path.join(d, "remote.git"), cwd=d)
sh("git", "remote", "add", "origin", "../remote.git")
sh("git", "fetch", "-q", "origin")
sh("git", "switch", "-q", "-c", "tracks-main", "--track", "origin/main")
sh("git", "config", "push.default", "upstream")  # so tracks-main@{push} = origin/main
sh("git", "switch", "-q", "-c", "feature")
sh("git", "clone", "-q", os.path.join(d, "remote.git"), N, cwd=d)

def run(cmd, cwd):
    p = subprocess.run([sys.executable, HOOK], input=json.dumps(
        {"tool_name": "Bash", "tool_input": {"command": cmd}, "cwd": cwd}), capture_output=True, text=True)
    return p.returncode, p.stderr.strip()

BLOCK = [
    "git push origin main", "git push origin HEAD:main", "git push --force origin +main",
    "git push origin refs/heads/main", "git push origin :main", "git push -d origin main",
    "git push --all origin", "git push --mirror origin", "git push -o ci.skip origin main",
    "git status && git push origin main", "FOO=1 git push origin main", "/usr/bin/git push origin main",
    "git switch main && git push", "git switch main && git push origin 2>&1",
    "git checkout main; git push -u origin HEAD", "bash -c 'git push origin main'",
    'sh -lc "git push origin main"', "(git push origin main)", "{ git push origin main; }",
    "time git push origin main", "timeout 60 git push origin main", "nohup git push origin main",
    "eval git push origin main", "x=$(git push origin main)", f"cd {N} && git push",
    f"cd {N} && git push origin 2>&1 | tail -5", f"git --git-dir={N}/.git push",
    f"git -C {N} push origin HEAD", "git switch tracks-main && git push", "git switch - && git push",
    "cd $REPO && git push", "git add x\ngit push origin main", "git add x &&\ngit push origin main",
    "(git status)\ngit push origin main", "git push origin \\\n  main",
    # shell expansions we can't evaluate
    "B=main; git push origin $B", "git push origin $(echo main)", "git push origin `echo main`",
    'git push -u origin "$BR"',
    # refspecs and config that push every branch
    "git push origin ':'", "git push origin 'refs/heads/*:refs/heads/*'",
    "git -c push.default=matching push",
    "git -c remote.origin.push=refs/heads/main:refs/heads/main push origin",
    # other ways to hide or redirect a push
    "echo main | xargs git push origin", "git switch main && git -C . push",
    "git p\\ush origin main", "git pu''sh origin main",
]
ALLOW = [
    "git push origin feature", "git push -u origin HEAD", "git push", "git push origin 2>&1",
    "git push origin > /tmp/x", "git push -u origin feature &>/dev/null",
    "git switch -c issue-5-x && git push -u origin HEAD", "git push origin main-fix",
    "git pull origin main", "echo push", "git push origin HEAD:refs/heads/issue-1",
    f"cd {N} && git switch -c new-b && git push -u origin HEAD",
    "git push --force-with-lease origin feature", "gh pr create --base main --title push",
    "git commit -m 'Fix push\n\ngit push origin main is now blocked' && git push -u origin HEAD",
    'git push -u origin "$(git branch --show-current)"',  # resolved to the current branch
    "git push origin HEAD:refs/heads/feature",
]
ON_MAIN = [
    "git push", "git push origin 2>&1", "git push origin > f", "git push --force-with-lease origin",
    'git push -u origin "$(git branch --show-current)"', "git push origin $(git rev-parse --abbrev-ref HEAD)",
    'BR=$(git branch --show-current); git push -u origin "$BR"',
]

bad = 0
for want, cases, cwd in ((2, BLOCK, R), (0, ALLOW, R), (2, ON_MAIN, N)):
    for c in cases:
        rc, err = run(c, cwd)
        ok = rc == want
        bad += not ok
        print(f"{'ok   ' if ok else 'WRONG'} {rc} [{'feature' if cwd == R else 'main'}] {c!r}")
        if not ok and err:
            print("      ", err)
shutil.rmtree(d)
print(f"\n{bad} wrong out of {len(BLOCK) + len(ALLOW) + len(ON_MAIN)}")
sys.exit(1 if bad else 0)
