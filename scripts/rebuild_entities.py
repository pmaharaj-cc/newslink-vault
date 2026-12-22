#!/usr/bin/env python3
"""Rebuild data/entities.json from Articles/*.md. Python 3 stdlib only.

Matches the buckets worker.js writes and reads. People values are
{roles, statuses, articles}. Orgs, Places, Topics, and Authors are
{articles}. Status objects are {status, article, title, date}.

Article references are Articles/<filename>.md. Lists keep first-seen
order, the same push-if-missing rule as worker.js, while notes are
walked by filename (date, then slug). A person who wrote a note is not
also stored as a person in that note. Wikilink display text is the
name, because worker.js safe() drops characters such as "/" from the path.
HTML escapes in older notes (&amp;) are decoded so the name matches the
worker key (T&T, not T&amp;T).

The write is UTF-8 with no BOM and no \\u escaping, same as JSON.stringify.
Running the script again overwrites the file with the same bytes.
"""

import html
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ARTICLES = ROOT / "Articles"
OUT = ROOT / "data" / "entities.json"

KINDS = ("People", "Orgs", "Places", "Topics", "Authors")

WIKILINK = re.compile(r"\[\[(People|Orgs|Places|Topics|Authors)/([^\]]+)\]\]")
ROLE = re.compile(r"_\((.+?)\)_")
WARN_STATUS = re.compile("\u26a0\ufe0f?\\s*_([^_]+)_")
BOLD_STATUS = re.compile(r"\*\*([^*]+)\*\*")
TITLE = re.compile(r'^title:\s*"(.*)"\s*$', re.M)
DATE = re.compile(r"^date_reported:\s*(\d{4}-\d{2}-\d{2})\s*$", re.M)
BYLINE = re.compile(r"^\*\*By:\*\*.*$", re.M)


def clean(value):
    return html.unescape(value).strip()


def link_name(inner):
    if "|" in inner:
        return clean(inner.split("|", 1)[1])
    return clean(inner)


def split_frontmatter(text):
    if text.startswith("---"):
        parts = text.split("---", 2)
        if len(parts) >= 3:
            return parts[1], parts[2]
    return "", text


def section_text(body, heading):
    match = re.search(rf"^## {re.escape(heading)}\s*$", body, re.M)
    if not match:
        return ""
    rest = body[match.end():]
    nxt = re.search(r"^## ", rest, re.M)
    chunk = rest[:nxt.start()] if nxt else rest
    # The worker writes each entity list as one block of wikilinks.
    lines = []
    started = False
    for line in chunk.splitlines():
        stripped = line.strip()
        if not stripped or stripped == "---":
            if started:
                break
            continue
        if "[[" not in stripped:
            if started:
                break
            continue
        started = True
        lines.append(stripped)
    return "\n".join(lines)


def names_in(text, folder):
    names = []
    for match in WIKILINK.finditer(text or ""):
        if match.group(1) != folder:
            continue
        name = link_name(match.group(2))
        if name:
            names.append(name)
    return names


def people_in(text):
    matches = [m for m in WIKILINK.finditer(text or "") if m.group(1) == "People"]
    people = []
    for index, match in enumerate(matches):
        name = link_name(match.group(2))
        if not name:
            continue
        end = matches[index + 1].start() if index + 1 < len(matches) else len(text)
        gap = text[match.end():end]
        role_match = ROLE.search(gap)
        role = clean(role_match.group(1)) if role_match else ""
        status = ""
        warn = WARN_STATUS.search(gap)
        if warn:
            status = clean(warn.group(1))
        else:
            bold = BOLD_STATUS.search(gap)
            if bold:
                status = clean(bold.group(1))
        people.append((name, role, status))
    return people


def parse_note(path):
    text = path.read_text(encoding="utf-8-sig")
    frontmatter, body = split_frontmatter(text)
    title_match = TITLE.search(frontmatter)
    title = clean(title_match.group(1)) if title_match else ""
    if not title:
        title = "Untitled"
    date_match = DATE.search(frontmatter)
    date = date_match.group(1) if date_match else path.name[:10]
    byline = BYLINE.search(body)
    authors = names_in(byline.group(0), "Authors") if byline else []
    return {
        "ref": f"Articles/{path.name}",
        "title": title,
        "date": date,
        "authors": authors,
        "orgs": names_in(section_text(body, "Organizations"), "Orgs"),
        "places": names_in(section_text(body, "Places"), "Places"),
        "topics": names_in(section_text(body, "Topics"), "Topics"),
        "people": people_in(section_text(body, "People")),
    }


def ensure(entities, kind, name):
    bucket = entities[kind]
    if name not in bucket:
        if kind == "People":
            bucket[name] = {"roles": [], "statuses": [], "articles": []}
        else:
            bucket[name] = {"articles": []}
    return bucket[name]


def add_article(entry, ref):
    if ref not in entry["articles"]:
        entry["articles"].append(ref)


def rebuild():
    entities = {kind: {} for kind in KINDS}
    notes = sorted(ARTICLES.glob("*.md"), key=lambda path: path.name)
    for path in notes:
        note = parse_note(path)
        ref = note["ref"]
        author_set = {author.lower() for author in note["authors"]}
        for author in note["authors"]:
            add_article(ensure(entities, "Authors", author), ref)
        for org in note["orgs"]:
            add_article(ensure(entities, "Orgs", org), ref)
        for place in note["places"]:
            add_article(ensure(entities, "Places", place), ref)
        for topic in note["topics"]:
            add_article(ensure(entities, "Topics", topic), ref)
        for name, role, status in note["people"]:
            if name.lower() in author_set:
                continue
            person = ensure(entities, "People", name)
            if role and role not in person["roles"]:
                person["roles"].append(role)
            add_article(person, ref)
            if not status:
                continue
            duplicate = any(
                item["article"] == ref and item["status"] == status
                for item in person["statuses"]
            )
            if duplicate:
                continue
            person["statuses"].append({
                "status": status,
                "article": ref,
                "title": note["title"],
                "date": note["date"],
            })
    return entities


def dump(entities):
    return json.dumps(entities, indent=2, ensure_ascii=False)


def main():
    payload = dump(rebuild())
    OUT.parent.mkdir(parents=True, exist_ok=True)
    with OUT.open("w", encoding="utf-8", newline="\n") as handle:
        handle.write(payload)
    counts = {kind: len(bucket) for kind, bucket in json.loads(payload).items()}
    print("wrote", OUT.relative_to(ROOT).as_posix())
    for kind in KINDS:
        print(f"{kind} {counts[kind]}")


if __name__ == "__main__":
    main()
