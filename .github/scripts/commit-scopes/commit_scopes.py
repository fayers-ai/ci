"""Fail a PR title whose conventional commit scope is retired in the caller's scopes file."""

import argparse
import json
from pathlib import Path
import re
import sys

_TITLE = re.compile(r"^[a-z]+\(([^()\s]+)\)!?:")


def scope_problem(title: str, scopes_file: Path) -> str | None:
    """Return the problem with the title scope, or None."""
    match = _TITLE.match(title)
    if not match:
        return None
    try:
        aliases = json.loads(scopes_file.read_text(encoding="utf-8"))["aliases"]
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if not isinstance(aliases, dict):
        return None
    scope = match.group(1)
    if scope in aliases:
        return f"PR title scope `{scope}` is retired. Use `{aliases[scope]}`."
    return None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--title", required=True)
    parser.add_argument("--scopes", type=Path, required=True)
    args = parser.parse_args()
    problem = scope_problem(args.title, args.scopes)
    if problem:
        print(problem, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
