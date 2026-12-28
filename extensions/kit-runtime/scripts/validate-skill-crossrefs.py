#!/usr/bin/env python3
"""Validate installed AgentKit skill references from the live skill tree.

The script discovers skills and aliases from current ``SKILL.md`` files. It
does not carry a production skill inventory or expected workflow chain. It
checks ``/skill:<name>`` and ``/ak-<name>`` commands, the frontmatter lists
``requires``, ``related``, ``follows`` and ``precedes``, and file paths into
another skill (``../<name>/references/x.md`` or ``<name>/references/x.md``).

With ``--mentions`` it also scans the given roots for any ``ak-<name>`` token
(backticked, bare or a ``../ak-<name>/`` path, in or out of code fences) and
any ``/skill:<name>`` command that names a skill the tree does not ship. A
plain word such as ``plan`` cannot be told from prose, so only these forms are
checked. Tokens matching an ``allow`` pattern in
``--allow-file`` (a JSON object with an ``allow`` list of fnmatch patterns) are
not skills; a line holding ``crossref-guard: ignore`` is skipped.

Usage:
  python3 validate-skill-crossrefs.py <skills-dir>
  python3 validate-skill-crossrefs.py <skills-dir> --json
  python3 validate-skill-crossrefs.py <skills-dir> --mentions <root>... [--allow-file <json>]
  python3 validate-skill-crossrefs.py --self-test
"""

from __future__ import annotations

import fnmatch
import json
import re
import sys
import tempfile
from pathlib import Path

FRONTMATTER_RE = re.compile(r"^---\s*\n(.*?)\n---\s*\n", re.DOTALL)
CODE_FENCE_RE = re.compile(r"```[\s\S]*?```", re.MULTILINE)
# Body references use /skill:<name> or /ak-<slug>; the legacy /ak:<slug> alias still resolves.
BODY_REF_RE = re.compile(r"(?<![\w./-])/(?:skill:(?:ak-)?|ak[-:])([a-z0-9][a-z0-9-]*)")
COMMAND_RE = re.compile(r"(?<![\w./-])/skill:([a-z0-9][a-z0-9-]*)")
# A path into a skill's own folders, from inside another skill or by skill name.
PATH_RE = re.compile(
    r"(?<![\w./${}<>-])((?:\.\./)*[a-z0-9][a-z0-9-]*/(?:references|scripts|assets)/[\w./-]*\w|(?:\.\./)+[a-z0-9][a-z0-9-]*/SKILL\.md)"
)
NAME_RE = re.compile(r"^name:\s*[\"']?([^\"'\n]+)[\"']?\s*$", re.MULTILINE)
LIST_FIELD_RE = re.compile(r"^\s*(requires|related|follows|precedes):\s*\[(.*?)\]\s*$", re.MULTILINE)
SKIP_PARTS = frozenset({".git", ".venv", "node_modules", "__pycache__"})
# `ak-x.report/v2` is a schema id, not a mention.
MENTION_RE = re.compile(r"(?<![\w-])ak-[a-z][a-z0-9-]*[a-z0-9](?![a-z0-9]|\.[a-z-]+/v\d)")
MENTION_SUFFIXES = frozenset({".md", ".cjs", ".mjs", ".js", ".ts", ".py", ".sh", ".json", ".yaml", ".yml"})
# A name inside an address belongs to someone else. An address has a scheme, or starts with a host
# and goes on with a path. scripts/agentkit-conversion.mjs has the same pattern.
URL_RE = re.compile(
    r"(?:[a-z][a-z0-9+.-]*://"
    r"|(?<![\w.+/$}~-])(?://)?(?:[\w.-]+@)?(?:(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*[a-z0-9]|(?:\d{1,3}\.){3}\d{1,3}|localhost)(?::(?=\S*/)|/))"
    r"[^\s<>\"'`)\]]*",
    re.IGNORECASE | re.ASCII,
)
IGNORE_MARKER = "crossref-guard: ignore"


def _frontmatter(content: str) -> str:
    match = FRONTMATTER_RE.match(content)
    return match.group(1) if match else ""


def _frontmatter_name(content: str, fallback: str) -> str:
    match = NAME_RE.search(_frontmatter(content))
    return match.group(1).strip() if match else fallback


def _metadata_refs(content: str) -> set[str]:
    refs: set[str] = set()
    for match in LIST_FIELD_RE.finditer(_frontmatter(content)):
        for raw in match.group(2).split(","):
            value = raw.strip().strip("'\"")
            if value:
                refs.add(value.rsplit(":", 1)[-1].removeprefix("ak-"))
    return refs


def _body_refs(content: str) -> set[str]:
    body_match = FRONTMATTER_RE.match(content)
    body = content[body_match.end():] if body_match else content
    return set(BODY_REF_RE.findall(CODE_FENCE_RE.sub("", body)))


def _aliases(relative_dir: str, name: str) -> set[str]:
    leaf = relative_dir.rsplit("/", 1)[-1]
    return {
        relative_dir,
        leaf,
        leaf.removeprefix("ak-"),
        name,
        name.rsplit(":", 1)[-1],
        name.rsplit(":", 1)[-1].removeprefix("ak-"),
    }


def _broken_paths(skill_dir: Path, skills_dir: Path) -> list[dict[str, str]]:
    """Paths into a sibling skill, in one skill's Markdown, that lead nowhere."""
    broken: list[dict[str, str]] = []
    for document in sorted(skill_dir.rglob("*.md")):
        if any(part in SKIP_PARTS for part in document.parts):
            continue
        for raw in PATH_RE.findall(document.read_text(encoding="utf-8", errors="replace")):
            # SKILL.md paths start at the skill folder, references often at their own.
            bases = [document.parent, skill_dir] if raw.startswith("../") else [skills_dir, document.parent, skill_dir]
            if not any((base / raw).exists() for base in bases):
                broken.append({"from": document.relative_to(skills_dir).as_posix(), "ref": raw})
    return broken


def scan_skills(skills_dir: Path) -> dict[str, dict[str, object]]:
    """Return the discovered skill nodes keyed by repository-relative folder."""
    skills: dict[str, dict[str, object]] = {}
    for skill_file in sorted(skills_dir.rglob("SKILL.md")):
        relative = skill_file.relative_to(skills_dir)
        if skill_file.is_symlink() or any(part in SKIP_PARTS for part in relative.parts):
            continue
        key = relative.parent.as_posix()
        content = skill_file.read_text(encoding="utf-8", errors="replace")
        name = _frontmatter_name(content, relative.parent.name)
        skills[key] = {
            "name": name,
            "aliases": _aliases(key, name),
            "refs": _body_refs(content) | _metadata_refs(content),
            "broken_paths": _broken_paths(skill_file.parent, skills_dir),
        }
    return skills


def validate_references(skills: dict[str, dict[str, object]]) -> dict[str, object]:
    alias_owners: dict[str, set[str]] = {}
    for key, data in skills.items():
        for alias in data["aliases"]:  # type: ignore[union-attr]
            alias_owners.setdefault(str(alias), set()).add(key)

    ambiguous = {
        alias: sorted(owners)
        for alias, owners in alias_owners.items()
        if len(owners) > 1
    }
    edges: dict[str, list[str]] = {}
    broken: list[dict[str, str]] = []
    for key, data in skills.items():
        broken.extend(data["broken_paths"])  # type: ignore[arg-type]
        targets: set[str] = set()
        own_aliases = data["aliases"]
        for ref in data["refs"]:  # type: ignore[union-attr]
            normalized = str(ref).removeprefix("ak-")
            if normalized in own_aliases:
                continue
            owners = alias_owners.get(normalized, set()) | alias_owners.get(str(ref), set())
            if not owners:
                broken.append({"from": key, "ref": str(ref)})
                continue
            targets.update(owners - {key})
        if targets:
            edges[key] = sorted(targets)

    return {
        "skills": len(skills),
        "edges": edges,
        "broken": broken,
        "ambiguous_aliases": ambiguous,
    }


def scan_mentions(
    roots: list[Path], shipped: set[str], allow: list[str]
) -> list[dict[str, object]]:
    """Return every ak-<name> token and /skill: command under roots that is neither shipped nor allowed."""
    found: list[dict[str, object]] = []
    for root in roots:
        files = [root] if root.is_file() else sorted(root.rglob("*"))
        for path in files:
            if not path.is_file() or path.suffix not in MENTION_SUFFIXES:
                continue
            if any(part in SKIP_PARTS for part in path.parts):
                continue
            lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
            for number, line in enumerate(lines, 1):
                if IGNORE_MARKER in line:
                    continue
                line = URL_RE.sub(" ", line)
                for token in dict.fromkeys(MENTION_RE.findall(line) + COMMAND_RE.findall(line)):
                    if token in shipped or any(fnmatch.fnmatchcase(token, p) for p in allow):
                        continue
                    found.append({"file": path.as_posix(), "line": number, "name": token})
    return found


def print_report(result: dict[str, object]) -> None:
    print("Skill cross-reference audit")
    print(f"Skills discovered: {result['skills']}")
    print(f"Skills with outward references: {len(result['edges'])}")
    print(f"Broken references: {len(result['broken'])}")
    print(f"Ambiguous aliases: {len(result['ambiguous_aliases'])}")
    for item in result["broken"]:  # type: ignore[union-attr]
        print(f"  {item['from']} -> {item['ref']}")
    for alias, owners in result["ambiguous_aliases"].items():  # type: ignore[union-attr]
        print(f"  alias {alias}: {', '.join(owners)}")
    if "unshipped_mentions" in result:
        print(f"Mentions of non-shipped skills: {len(result['unshipped_mentions'])}")
        for item in result["unshipped_mentions"]:  # type: ignore[union-attr]
            print(f"  {item['file']}:{item['line']}: {item['name']}")


def self_test() -> None:
    with tempfile.TemporaryDirectory() as raw:
        root = Path(raw)
        fixtures = {
            "build": "---\nname: build\nmetadata:\n  workflow:\n    follows: [review]\n---\nRun /skill:review, read `../review/references/x.md`.\n",  # crossref-guard: ignore
            "review": "---\nname: review\n---\nReview output; see `build/SKILL.md`.\n```\n/skill:not-real\n```\n",  # crossref-guard: ignore
            "broken": "---\nname: broken\n    precedes: [gone]\n---\nRun /skill:missing, read ../review/references/no.md, `absent/references/x.md` and /tmp/x.\n",  # crossref-guard: ignore
            "ak-legacy": "---\nname: ak:legacy\nrelated: [build]\n---\nRun /ak:build.\n",  # crossref-guard: ignore
            "ak-prefixed": "---\nname: ak-prefixed\n---\nRun /ak-legacy or /skill:ak-legacy.\n",  # crossref-guard: ignore
        }
        for name, content in fixtures.items():
            folder = root / name
            folder.mkdir()
            (folder / "SKILL.md").write_text(content, encoding="utf-8")
        (root / "review" / "references").mkdir()
        (root / "review" / "references" / "x.md").write_text("See ../../build/SKILL.md.\n", encoding="utf-8")
        result = validate_references(scan_skills(root))
        assert result["skills"] == len(fixtures)
        assert result["edges"] == {"build": ["review"], "ak-legacy": ["build"], "ak-prefixed": ["ak-legacy"]}, result  # crossref-guard: ignore
        assert sorted((item["from"], item["ref"]) for item in result["broken"]) == [  # type: ignore[union-attr]
            ("broken", "gone"),
            ("broken", "missing"),
            ("broken/SKILL.md", "../review/references/no.md"),
            ("broken/SKILL.md", "absent/references/x.md"),
        ], result["broken"]
        assert result["ambiguous_aliases"] == {}

        docs = root / "docs"
        docs.mkdir()
        (docs / "guide.md").write_text(
            "Use `ak-legacy`, then `ak-gone` and ../ak-vanished/x.md, or /skill:build and /skill:absent.\n"  # crossref-guard: ignore
            "See https://github.com/example/ak-gone git@github.com:example/ak-gone.git and docs.example.co.uk/skills/ak-gone/x.md.\n"  # crossref-guard: ignore
            "Temp dir ak-tmp-1 and schema ak-legacy.report/v2 are fine.\n"  # crossref-guard: ignore
            "ak-skipped here crossref-guard: ignore\n",
            encoding="utf-8",
        )
        shipped = {str(key) for key in scan_skills(root)}
        mentions = scan_mentions([docs], shipped, ["ak-tmp-*"])  # crossref-guard: ignore
        assert [(m["line"], m["name"]) for m in mentions] == [(1, "ak-gone"), (1, "ak-vanished"), (1, "absent")], mentions  # crossref-guard: ignore
    print("[OK] source-derived cross-reference self-test")


def main() -> None:
    if "--self-test" in sys.argv:
        self_test()
        return
    argv = sys.argv[1:]
    allow: list[str] = []
    if "--allow-file" in argv:
        index = argv.index("--allow-file")
        allow = list(json.loads(Path(argv[index + 1]).read_text(encoding="utf-8")).get("allow", []))
        del argv[index:index + 2]
    mention_roots: list[Path] | None = None
    if "--mentions" in argv:
        index = argv.index("--mentions")
        mention_roots = [Path(arg) for arg in argv[index + 1:] if not arg.startswith("--")]
        argv = argv[:index] + [arg for arg in argv[index + 1:] if arg.startswith("--")]
    args = [arg for arg in argv if not arg.startswith("--")]
    if len(args) != 1:
        raise SystemExit(
            "Usage: validate-skill-crossrefs.py <skills-dir> [--json] "
            "[--mentions <root>... [--allow-file <json>]]"
        )
    skills_dir = Path(args[0])
    if not skills_dir.is_dir():
        raise SystemExit(f"Error: {skills_dir} is not a directory")
    skills = scan_skills(skills_dir)
    result = validate_references(skills)
    if mention_roots is not None:
        result["unshipped_mentions"] = scan_mentions(mention_roots, set(skills), allow)
    if "--json" in sys.argv:
        print(json.dumps(result, indent=2, sort_keys=True))
    else:
        print_report(result)
    if result["broken"] or result["ambiguous_aliases"] or result.get("unshipped_mentions"):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
