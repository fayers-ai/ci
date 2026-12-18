"""Fail on hardcoded definition names, with a per-file ratchet allowlist.

Names come from fai_core.discovery.discover() when fai_core is installed
(core scans its own package, entry points add overlays). Without fai_core,
each entry point of --group loads a class whose `name` is the name.
Enum members come from the Enum classes of --enum-module (fai_core.capability).
Tests give both with --names instead:
  {"names": ["pi"], "enums": {"Capability": ["HOOKS"]}}

Python files count string literals that equal a name, docstrings excluded.
Template files (--suffixes, default .md .j2 .jinja .jinja2) count `AGENT`
comparisons with a name in any branch, and fail on a `Enum.MEMBER` that the
enum lacks or an enum name that is close to a known one.
The allowlist maps a file to its allowed count. A higher count fails.
A lower count fails until the allowlist is lowered (--update does it).
--base-allowlist fails when the allowlist raises a count above the base's.
--base-ref makes a file that git detects as moved since that ref use its old path's base count.
"""

import argparse
import ast
import difflib
import enum
import fnmatch
import importlib
from importlib import metadata
import json
from pathlib import Path
import re
import subprocess
import sys

TEMPLATE_SUFFIXES = (".md", ".j2", ".jinja", ".jinja2")
DEFAULT_ENUM_MODULE = "fai_core.capability"
AGENT_VAR = r"\bAGENT(?:\s*\|\s*\w+(?:\([^)]*\))?)*"
COMMENT = re.compile(r"\{#.*?#\}", re.DOTALL)
DEFAULT_GROUP = "fai.definitions"
STR = r"""(?:'[^']*'|"[^"]*")"""
AGENT_COMPARISONS = [
    re.compile(rf"{AGENT_VAR}\s*(?:==|!=)\s*{STR}"),
    re.compile(rf"{STR}\s*(?:==|!=)\s*{AGENT_VAR}"),
    re.compile(rf"{AGENT_VAR}\s+(?:not\s+)?in\s*[\[(]"),
    re.compile(rf"{STR}\s+(?:not\s+)?in\s+{AGENT_VAR}"),
]
MEMBER = re.compile(r"\b([A-Z][A-Za-z0-9]*)\.([A-Z][A-Z0-9_]*)\b")


def discover(group, enum_module):
    """Read names with fai_core.discovery and enums from a module.

    Without fai_core, read the entry points of the group instead.
    Names of the fai tool kind (fai_core.kinds.FaiTool) are skipped. An older
    fai_core without that kind keeps every name.
    Returns (names, enums, problems). Every definition that fails to load
    or lacks a string `name` is a problem.
    """
    names = set()
    problems = []
    try:
        from fai_core.discovery import discover as core_discover
    except ImportError:
        core_discover = None
    try:
        from fai_core.kinds import FaiTool

        skipped_kinds = (FaiTool,)
    except ImportError:
        skipped_kinds = ()
    if core_discover:
        try:
            definitions = core_discover(entry_points=metadata.entry_points(group=group))
        except (ImportError, ValueError, TypeError) as error:
            problems.append(f"fai_core discovery failed: {error!r}")
        else:
            for definition in definitions:
                if skipped_kinds and issubclass(definition, skipped_kinds):
                    continue
                if isinstance(definition.name, str):
                    names.add(definition.name)
                else:
                    problems.append(f"definition {definition!r}: name is not a string")
    else:
        for ep in metadata.entry_points(group=group):
            try:
                name = ep.load().name
            except (ImportError, AttributeError) as error:
                problems.append(f"cannot load entry point {ep.name}: {error!r}")
                continue
            if isinstance(name, str):
                names.add(name)
            else:
                problems.append(f"entry point {ep.name}: name is not a string")
    enums = {}
    if enum_module:
        try:
            module = importlib.import_module(enum_module)
        except ImportError as error:
            problems.append(f"cannot import enum module {enum_module}: {error!r}")
        else:
            for key, value in vars(module).items():
                if isinstance(value, type) and issubclass(value, enum.Enum) and value.__module__ == module.__name__:
                    enums[key] = set(value.__members__)
    return names, enums, problems


def load_names(path):
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    return set(data.get("names", [])), {k: set(v) for k, v in data.get("enums", {}).items()}


def docstring_nodes(tree):
    skip = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            body = node.body
            if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant):
                skip.add(id(body[0].value))
    return skip


def count_python(text, names):
    tree = ast.parse(text)
    skip = docstring_nodes(tree)
    return sum(
        1
        for node in ast.walk(tree)
        if isinstance(node, ast.Constant)
        and isinstance(node.value, str)
        and node.value in names
        and id(node) not in skip
    )


def count_template(text, enums):
    """Return (comparison count, unknown members)."""
    text = COMMENT.sub("", text)
    count = sum(len(rx.findall(text)) for rx in AGENT_COMPARISONS)
    unknown = set()
    for kind, member in MEMBER.findall(text):
        if kind in enums:
            if member not in enums[kind]:
                unknown.add(f"unknown member {kind}.{member}")
        elif difflib.get_close_matches(kind, enums, n=1, cutoff=0.8):
            unknown.add(f"unknown enum {kind}.{member}")
    return count, sorted(unknown)


def tracked_files(root):
    result = subprocess.run(["git", "-C", str(root), "ls-files"], capture_output=True, text=True, check=False)
    if result.returncode == 0:
        return sorted(result.stdout.splitlines())
    return sorted(str(p.relative_to(root)) for p in Path(root).rglob("*") if p.is_file() and ".git" not in p.parts)


def scan(root, names, enums, excludes, suffixes=TEMPLATE_SUFFIXES):
    counts = {}
    problems = []
    for rel in tracked_files(root):
        if any(fnmatch.fnmatch(rel, pattern) for pattern in excludes):
            continue
        path = Path(root) / rel
        if not path.is_file():
            continue
        if rel.endswith(".py"):
            try:
                n = count_python(path.read_text(encoding="utf-8"), names)
            except (SyntaxError, UnicodeDecodeError) as error:
                problems.append(f"{rel}: cannot parse: {error}")
                continue
        elif rel.endswith(tuple(suffixes)):
            try:
                n, unknown = count_template(path.read_text(encoding="utf-8"), enums)
            except UnicodeDecodeError as error:
                problems.append(f"{rel}: cannot decode: {error}")
                continue
            problems.extend(f"{rel}: {issue}" for issue in unknown)
        else:
            continue
        if n:
            counts[rel] = n
    return counts, problems


def compare(counts, allowed):
    problems = []
    for rel in sorted(set(counts) | set(allowed)):
        have, want = counts.get(rel, 0), allowed.get(rel, 0)
        if have > want:
            problems.append(f"{rel}: {have} hardcoded name(s), allowed {want}. Remove the new names.")
        elif have < want:
            problems.append(f"{rel}: {have} hardcoded name(s), allowed {want}. Lower the allowlist to {have}.")
    return problems


def renames(root, base_ref):
    """Map each path renamed since base_ref to its old path, by git rename detection."""
    result = subprocess.run(
        ["git", "-C", str(root), "diff", "--name-status", "-z", "-M", f"{base_ref}...HEAD"],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        return {}
    parts = result.stdout.split("\0")
    moved = {}
    i = 0
    while i < len(parts) and parts[i]:
        if parts[i].startswith("R") and i + 2 < len(parts):
            moved[parts[i + 2]] = parts[i + 1]
            i += 3
        else:
            i += 2
    return moved


def raised(allowed, base, moved=None):
    moved = moved or {}
    return [
        f"{rel}: allowlist raises the count to {want}, above the base {base.get(moved.get(rel, rel), 0)}."
        for rel, want in sorted(allowed.items())
        if want > base.get(moved.get(rel, rel), 0)
    ]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", default=".", help="Folder to check.")
    parser.add_argument("--names", help="JSON file with names, instead of entry points.")
    parser.add_argument("--group", default=DEFAULT_GROUP, help="Entry point group of the definitions.")
    parser.add_argument("--allowlist", default=".github/name-check-allowlist.json")
    parser.add_argument("--exclude", action="append", default=[], help="Glob of files to skip.")
    parser.add_argument(
        "--enum-module", default=DEFAULT_ENUM_MODULE, help="Module whose Enum classes give the members."
    )
    parser.add_argument(
        "--suffixes", default=",".join(TEMPLATE_SUFFIXES), help="Comma-separated template file suffixes."
    )
    parser.add_argument("--base-allowlist", help="Allowlist of the base branch. Fail when a count is higher here.")
    parser.add_argument("--base-ref", help="Base git ref. A file moved since it keeps its base allowlist count.")
    parser.add_argument("--update", action="store_true", help="Lower the allowlist to the current counts.")
    parser.add_argument(
        "--force-raise", action="store_true", help="Let --update raise counts, for the first allowlist."
    )
    args = parser.parse_args(argv)

    if args.names:
        names, enums = load_names(args.names)
        problems = []
    else:
        names, enums, problems = discover(args.group, args.enum_module)
    if not names:
        for problem in problems:
            print(f"name-check: {problem}", file=sys.stderr)
        print(f"name-check: no definition names found in group {args.group}", file=sys.stderr)
        return 2

    root = Path(args.root)
    allow_path = Path(args.allowlist)
    if not allow_path.is_absolute():
        allow_path = root / allow_path
    suffixes = [item for item in args.suffixes.split(",") if item]
    counts, found = scan(root, names, enums, args.exclude, suffixes)
    problems += found
    allowed = json.loads(allow_path.read_text(encoding="utf-8")) if allow_path.exists() else {}

    if args.update:
        up = (
            []
            if args.force_raise
            else [
                f"{rel}: {n} hardcoded name(s), allowed {allowed.get(rel, 0)}. --update cannot raise a count."
                for rel, n in sorted(counts.items())
                if n > allowed.get(rel, 0)
            ]
        )
        problems += up
        if not up:
            allow_path.parent.mkdir(parents=True, exist_ok=True)
            allow_path.write_text(json.dumps(counts, indent=2, sort_keys=True) + "\n")
            print(f"name-check: wrote {allow_path}")
    else:
        problems += compare(counts, allowed)
    if args.base_allowlist and Path(args.base_allowlist).exists():
        base = json.loads(Path(args.base_allowlist).read_text(encoding="utf-8"))
        problems += raised(allowed, base, renames(root, args.base_ref) if args.base_ref else None)

    for problem in problems:
        print(f"name-check: {problem}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
