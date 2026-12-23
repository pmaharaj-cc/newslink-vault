#!/usr/bin/env python3
"""Build web/data/articles.json from Articles/*.md frontmatter. Stdlib only.

Keys are vault paths (Articles/<file>.md). Values are
{title, date, source, url}. Empty or non-http urls are stored as "".
"""

import html
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ARTICLES = ROOT / "Articles"
OUT = ROOT / "web" / "data" / "articles.json"

KEYS = ("title", "date_reported", "source", "url")


def unquote(value):
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        value = value[1:-1]
    if value.lower() in {"null", "none", "~"}:
        return ""
    return html.unescape(value).strip()


def frontmatter(text):
    if not text.startswith("---"):
        return {}
    parts = text.split("---", 2)
    if len(parts) < 3:
        return {}
    fields = {}
    for line in parts[1].splitlines():
        if ":" not in line:
            continue
        key, raw = line.split(":", 1)
        key = key.strip()
        if key in KEYS:
            fields[key] = unquote(raw)
    return fields


def clean_url(value):
    url = (value or "").strip()
    if not (url.startswith("http://") or url.startswith("https://")):
        return ""
    if any(ch in url for ch in " \t\"'<>"):
        return ""
    return url


def main():
    index = {}
    for path in sorted(ARTICLES.glob("*.md")):
        meta = frontmatter(path.read_text(encoding="utf-8-sig"))
        index["Articles/" + path.name] = {
            "title": meta.get("title", ""),
            "date": meta.get("date_reported", ""),
            "source": meta.get("source", ""),
            "url": clean_url(meta.get("url", "")),
        }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(
        json.dumps(index, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    print("wrote %d articles to %s" % (len(index), OUT))


if __name__ == "__main__":
    main()
