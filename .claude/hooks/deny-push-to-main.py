#!/usr/bin/env python3
"""Claude Code PreToolUse hook: block `git push` that would update the main branch.

Reads the hook payload (JSON) on stdin. For Bash calls it walks the command the way the
shell would run it and, for every `git push`, works out which remote branches it targets.
If any is `main`, or it can't tell, it exits with code 2: Claude Code then refuses the tool
call and shows the reason to Claude.

What it understands:
- refspecs: `main`, `+main`, `HEAD:main`, `x:refs/heads/main`, `:main`, `-d origin main`,
  `--all`, `--mirror`, `--branches`
- a bare `git push` / `git push origin` / `HEAD` / `@`: resolved to the current branch and
  to where it would push (`<branch>@{push}`, which covers push.default=upstream)
- steps earlier in the same command: `cd`, `git switch`/`git checkout`, `git -C`,
  `--git-dir`, `--work-tree`
- shell syntax: `;` `&&` `||` `|` `&`, newlines, subshells `( )`, groups `{ }`, `$( )`,
  redirections (`2>&1`, `> file`, `&>`), env assignments, and wrappers such as `time`,
  `timeout`, `nohup`, `env`, `sudo`, `nice`, `command`, `exec`, `bash -c`, `sh -c`, `eval`

It is a best-effort guard against mistakes, not a security boundary: a script or alias can
still push. Protect `main` on GitHub (branch protection) for real enforcement.
"""
import json
import os
import re
import shlex
import subprocess
import sys

PROTECTED = {"main"}
UNKNOWN = object()  # branch or directory we can't determine statically

SEPARATORS = {";", "&&", "||", "|", "|&", "&", "(", ")", "{", "}", ";;"}
SHELLS = {"bash", "sh", "zsh", "dash", "ksh"}
GIT_GLOBAL_WITH_VALUE = {"-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"}
PUSH_OPTS_WITH_VALUE = {"--repo", "-o", "--push-option", "--receive-pack", "--exec"}
SWITCH_CREATE_OPTS = {"-c", "-C", "-b", "-B", "--create", "--force-create", "--orphan"}


class Blocked(Exception):
    pass


def tokenize(command):
    command = command.replace("\\\n", " ")
    # Newlines end a command, but only outside quotes, so they are punctuation, not whitespace.
    lex = shlex.shlex(command, posix=True, punctuation_chars="();<>|&\n")
    lex.whitespace = " \t\r"
    lex.whitespace_split = True
    try:
        return list(lex)
    except ValueError:  # unbalanced quotes: fall back to a rough split
        return re.findall(r"[;&|()<>]+|[^\s;&|()<>]+", command)


def segments(tokens):
    """Split tokens into simple commands, dropping redirections."""
    seg = []
    i = 0
    while i < len(tokens):
        t = tokens[i]
        # Operators can run together with newlines (`&&\n`, `)\n`), so match the whole token.
        if t in SEPARATORS or re.fullmatch(r"[;&|()\n]+", t):
            if seg:
                yield seg
            seg = []
        elif re.fullmatch(r"[<>&|]+", t) and ("<" in t or ">" in t):
            if seg and seg[-1].isdigit():  # the fd in `2>&1`
                seg.pop()
            i += 1  # skip the redirection target
        else:
            seg.append(t)
        i += 1
    if seg:
        yield seg


def strip_wrappers(seg):
    """Drop env assignments and wrapper commands in front of the real command."""
    i = 0
    while i < len(seg):
        t = seg[i]
        if re.match(r"^[A-Za-z_]\w*=", t):
            i += 1
        elif t in {"time", "nohup", "command", "exec", "builtin", "sudo", "env", "nice", "stdbuf"}:
            i += 1
            while i < len(seg) and (seg[i].startswith("-") or re.match(r"^[A-Za-z_]\w*=", seg[i])):
                if seg[i] in {"-n", "-u", "-g", "-o", "-i", "-e"} and i + 1 < len(seg):
                    i += 1  # option value, e.g. `nice -n 10`
                i += 1
        elif t == "timeout":
            i += 1
            while i < len(seg) and seg[i].startswith("-"):
                i += 2 if seg[i] in {"-s", "-k", "--signal", "--kill-after"} else 1
            i += 1  # the duration
        else:
            break
    return seg[i:]


def run_git(cwd, gopts, *args):
    if cwd is UNKNOWN:
        return None
    try:
        out = subprocess.run(["git", *gopts, *args], cwd=cwd, capture_output=True, text=True, timeout=5)
    except Exception:
        return None
    return out.stdout.strip() if out.returncode == 0 else None


class State:
    def __init__(self, cwd):
        self.cwd = cwd
        self.branch = {}  # (cwd, gopts) -> branch set by an earlier switch/checkout

    def key(self, gopts):
        repo = run_git(self.cwd, gopts, "rev-parse", "--absolute-git-dir")
        if repo:
            return repo
        return (self.cwd if self.cwd is UNKNOWN else os.path.realpath(self.cwd), tuple(gopts))

    def current_branch(self, gopts):
        k = self.key(gopts)
        if k in self.branch:
            return self.branch[k]
        b = run_git(self.cwd, gopts, "rev-parse", "--abbrev-ref", "HEAD")
        return b if b else UNKNOWN


def location_opts(args):
    """git global options up to the subcommand; returns (gopts, rest)."""
    gopts = []
    i = 0
    while i < len(args) and args[i].startswith("-"):
        a = args[i]
        if a in GIT_GLOBAL_WITH_VALUE and i + 1 < len(args):
            gopts += [a, args[i + 1]]
            i += 2
        else:
            if a.split("=", 1)[0] in GIT_GLOBAL_WITH_VALUE:
                gopts.append(a)
            i += 1
    return gopts, args[i:]


def handle_cd(state, args):
    args = [a for a in args if a not in {"-L", "-P", "--"}]
    if not args:
        state.cwd = os.path.expanduser("~")
    elif args[0] == "-" or "$" in args[0] or "`" in args[0] or state.cwd is UNKNOWN:
        state.cwd = UNKNOWN
    else:
        state.cwd = os.path.join(state.cwd, os.path.expanduser(args[0]))


def handle_switch(state, gopts, sub, args):
    k = state.key(gopts)
    for i, a in enumerate(args):
        if a in SWITCH_CREATE_OPTS and i + 1 < len(args):
            state.branch[k] = args[i + 1]
            return
        if a == "--detach":
            state.branch[k] = "HEAD"
            return
    if "--" in args:  # `git checkout -- file`: no branch change
        return
    positional = [a for a in args if a == "-" or not a.startswith("-")]
    if not positional:
        return
    target = positional[0]
    if target in {"-", "@{-1}"} or target.startswith("@{"):
        state.branch[k] = UNKNOWN
    elif sub == "switch":
        state.branch[k] = target
    elif run_git(state.cwd, gopts, "show-ref", "--verify", "--quiet", f"refs/heads/{target}") is not None \
            or run_git(state.cwd, gopts, "rev-parse", "--verify", "--quiet", f"refs/remotes/origin/{target}") is not None \
            or target in PROTECTED:
        state.branch[k] = target
    elif state.cwd is UNKNOWN or not os.path.exists(os.path.join(state.cwd, target)):
        state.branch[k] = UNKNOWN  # a commit, tag or something we can't resolve


CURRENT_BRANCH_EXPANSIONS = {
    "$(git branch --show-current)", "$(git rev-parse --abbrev-ref HEAD)",
    "`git branch --show-current`", "`git rev-parse --abbrev-ref HEAD`",
}


def dest_of(refspec, branch):
    if refspec in CURRENT_BRANCH_EXPANSIONS:
        refspec = "HEAD"
    if "$" in refspec or "`" in refspec:
        raise Blocked(f"can't tell which branch the shell expansion in `{refspec}` gives")
    spec = refspec.lstrip("+")
    src, sep, dst = spec.partition(":")
    target = dst if sep else src
    if (sep and not spec.strip(":")) or "*" in target:
        raise Blocked(f"refspec `{refspec}` pushes every matching branch, main included")
    if target in {"HEAD", "@"}:
        if branch is UNKNOWN:
            raise Blocked(f"can't tell which branch `{refspec}` refers to")
        target = branch
    return re.sub(r"^refs/heads/", "", target)


def handle_push(state, gopts, args):
    positional = []
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--":
            positional += args[i + 1:]
            break
        if a in {"--all", "--mirror", "--branches"}:
            raise Blocked(f"`git push {a}` pushes main too")
        if a in PUSH_OPTS_WITH_VALUE:
            i += 2
            continue
        if not a.startswith("-"):
            positional.append(a)
        i += 1

    if positional and ("$" in positional[0] or "`" in positional[0]):
        # `git push origin $(...)` unquoted: the tokenizer leaves a bare `$` behind.
        raise Blocked(f"can't tell what the shell expansion in `{positional[0]}` gives")
    branch = state.current_branch(gopts)
    refspecs = positional[1:]
    if not refspecs:
        # Without refspecs, config decides what is pushed (also `git -c ... push`).
        if (run_git(state.cwd, gopts, "config", "--get", "push.default") or "") == "matching":
            raise Blocked("push.default=matching pushes every matching branch, main included")
        configured = run_git(state.cwd, gopts, "config", "--get-regexp", r"^remote\..*\.push$")
        for line in (configured or "").splitlines():
            spec = line.split(None, 1)[-1]
            dst = spec.lstrip("+").partition(":")[2] or spec.lstrip("+")
            if "*" in dst or re.sub(r"^refs/heads/", "", dst) in PROTECTED:
                raise Blocked(f"the remote's configured push refspec `{spec}` targets main")
        if branch is UNKNOWN:
            raise Blocked("can't tell which branch a bare `git push` would push here")
        if branch in PROTECTED:
            raise Blocked(f"the current branch is {branch}, and a bare `git push` pushes it")
        upstream = run_git(state.cwd, gopts, "rev-parse", "--abbrev-ref", "--symbolic-full-name", f"{branch}@{{push}}")
        if upstream and upstream.split("/", 1)[-1] in PROTECTED:
            raise Blocked(f"branch {branch} pushes to {upstream}")
        return
    for spec in refspecs:
        dst = dest_of(spec, branch)
        if dst in PROTECTED:
            raise Blocked(f"refspec `{spec}` targets {dst}")


def check(command, state, depth=0):
    if depth > 5:
        raise Blocked("command nests too deeply to check")
    for seg in segments(tokenize(command)):
        seg = strip_wrappers(seg)
        if not seg:
            continue
        name = os.path.basename(seg[0])
        if name in SHELLS:
            for j, a in enumerate(seg[1:], start=1):
                if re.fullmatch(r"-[a-z]*c[a-z]*", a) and j + 1 < len(seg):
                    check(seg[j + 1], state, depth + 1)
                    break
        elif name == "xargs" and "push" in seg:
            raise Blocked("`xargs` adds arguments to the push that can't be checked")
        elif name == "eval":
            check(" ".join(seg[1:]), state, depth + 1)
        elif name == "cd" or name == "pushd":
            handle_cd(state, seg[1:])
        elif name == "git":
            gopts, rest = location_opts(seg[1:])
            if not rest:
                continue
            sub, args = rest[0], rest[1:]
            if sub in {"switch", "checkout"}:
                handle_switch(state, gopts, sub, args)
            elif sub == "push":
                handle_push(state, gopts, args)


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception:
        return 0
    if payload.get("tool_name") != "Bash":
        return 0
    command = (payload.get("tool_input") or {}).get("command", "")
    if "push" not in re.sub(r"[\\'\"]", "", command):
        return 0
    try:
        check(command, State(payload.get("cwd") or os.getcwd()))
        return 0
    except Blocked as e:
        reason = str(e)
    except Exception as e:  # fail closed: a crash must not let a push through
        reason = f"the push guard could not parse this command ({type(e).__name__})"
    print(
        f"Blocked: pushing to main is not allowed ({reason}). Push a feature branch by "
        "name, e.g. `git push -u origin <branch>`, and open a pull request "
        "(see 'Finishing a change' in CLAUDE.md).",
        file=sys.stderr,
    )
    return 2


if __name__ == "__main__":
    sys.exit(main())
