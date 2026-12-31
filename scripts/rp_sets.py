#!/usr/bin/env python3
"""Keep site/rp_sets.json, the RP tab's list, to one set of counting rules.

The list was rebuilt by hand three times and each rebuild applied the rules a
little differently, so wins went missing and came back. The rules now live in
the file itself, the page prints them from there, and every change goes
through this script, which refuses one that breaks them.

    python scripts/rp_sets.py check
    python scripts/rp_sets.py apply updates.json
    python scripts/rp_sets.py confirm CONTACT_ID "how FieldEdge sent them"
    python scripts/rp_sets.py hold CONTACT_ID
    python scripts/rp_sets.py leave-out CONTACT_ID "why it does not count"

apply takes {"checked": "YYYY-MM-DD", "records": [...]}. A record whose
contactId is already on the list is merged into that contact's latest set, and
a new one is added whole. "again": true adds a second set for a contact already
listed, for one that came back. Nothing on the list can be dropped this way: HubSpot's Setter and
source fields are edited after the fact, and a set that counted once keeps
counting. confirm moves a company off the waiting list once there is proof.
hold and leave-out correct a mistake: they take a FieldEdge company off the
count because the proof was wrong, and refuse one that names Ryan as setter,
since his name on the contact or the deal always counts (Josh, 31 Dec 2026).

From Q4 2026 a deal posted to Slack with FieldEdge as its source counts, unless another
setter or another source is named (Josh, 31 Dec 2026).

The script does not read HubSpot. A refresh still needs a read of contacts
AND deals whose Setter is Ryan Peterson, plus the FieldEdge and FieldPulse
referrals, because reps often fill the Setter in on the deal alone.
"""

import json
import sys
from datetime import date
from pathlib import Path

PATH = Path(__file__).resolve().parent.parent / "site" / "rp_sets.json"

COUNTED_BY = {"setter", "deal setter", "FieldEdge sent", "FieldPulse"}
# Meeting outcomes are read from this quarter on; earlier sets carry none.
MEETINGS_FROM = "2026-10-01"
WON = {"won", "later won"}


def quarter(day):
    return f"{day[:4]} Q{(int(day[5:7]) - 1) // 3 + 1}"


def won_amount(demo):
    """What the won deal is worth: a deal lost and won again later carries
    the later deal's amount apart from the lost one's."""
    if demo["outcome"] == "later won":
        return demo.get("laterWonAmount") or 0
    return demo["amount"] or 0


def totals(sets):
    out = {}
    for s in sets:
        q = out.setdefault(quarter(s.get("countIn") or s["setOn"]),
                           {"sets": 0, "held": 0, "won": 0, "wonAmount": 0})
        q["sets"] += 1
        if s["demo"]:
            q["held"] += 1
            if s["demo"]["outcome"] in WON:
                q["won"] += 1
                q["wonAmount"] += won_amount(s["demo"])
    return dict(sorted(out.items(), reverse=True))


def problems(book, today=None):
    """(errors, warnings) for the list as it stands."""
    today = today or date.today().isoformat()
    errors, warnings = [], []
    # A contact can be set twice, on two dates; the same date twice is a copy.
    keys = [(s["contactId"], s["setOn"]) for s in book["sets"]]
    for i, on in sorted({k for k in keys if keys.count(k) > 1}):
        errors.append(f"contact {i} is on the list twice for {on}")
    held_back = {s["contactId"]: s["company"] for s in book["waiting"] + book["leftOut"]}
    for s in book["sets"]:
        name, demo, meeting = s["company"], s["demo"], s.get("meeting")
        if s["contactId"] in held_back:
            errors.append(f"{name} is counted and also held back")
        if s.get("countedBy") not in COUNTED_BY:
            errors.append(f"{name} has no rule that counts it")
        if s.get("countedBy") == "FieldEdge sent" and not s.get("sentBy"):
            errors.append(f"{name} is counted as sent by FieldEdge with no record of how")
        if demo and demo["outcome"] == "won" and demo["amount"] is None:
            errors.append(f"{name} is won with no amount")
        if s["setOn"] >= MEETINGS_FROM:
            if not meeting:
                errors.append(f"{name} has no meeting outcome")
            elif (meeting["outcome"] == "completed") != bool(demo):
                errors.append(f"{name}: the meeting outcome and the demo disagree")
            elif meeting["outcome"] == "upcoming" and meeting["on"] < today:
                warnings.append(f"{name} was booked for {meeting['on']} and its result has not been read")
    if book["totals"] != totals(book["sets"]):
        errors.append("the stored totals do not match the list, so it was edited outside scripts/rp_sets.py")
    return errors, warnings


def merge(old, new):
    out = dict(old)
    for k, v in new.items():
        out[k] = merge(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else v
    return out


def save(book, today=None):
    book["sets"].sort(key=lambda s: s["setOn"], reverse=True)
    book["totals"] = totals(book["sets"])
    errors, warnings = problems(book, today)
    for w in warnings:
        print("warning:", w)
    if errors:
        print("Not saved:")
        for e in errors:
            print(" -", e)
        return 1
    PATH.write_text(json.dumps(book, ensure_ascii=False, indent=1) + "\n", encoding="utf-8", newline="\n")
    for q, t in list(book["totals"].items())[:5]:
        print(f"{q}: {t['sets']} sets, {t['held']} held, {t['won']} won, ${t['wonAmount']:,}")
    return 0


def main(args):
    book = json.loads(PATH.read_text(encoding="utf-8"))
    if args[:1] == ["check"]:
        errors, warnings = problems(book)
        for w in warnings:
            print("warning:", w)
        for e in errors:
            print("error:", e)
        print(f"{len(book['sets'])} sets, {len(errors)} errors, {len(warnings)} warnings")
        return 1 if errors else 0
    if args[:1] == ["apply"] and len(args) == 2:
        update = json.loads(Path(args[1]).read_text(encoding="utf-8"))
        before = len(book["sets"])
        for r in update["records"]:
            again = r.pop("again", False)
            rows = [s for s in book["sets"] if s["contactId"] == r["contactId"]]
            if rows and not again:
                latest = max(rows, key=lambda s: s["setOn"])
                book["sets"][book["sets"].index(latest)] = merge(latest, r)
            else:
                book["sets"].append(r)
                book["leftOut"] = [s for s in book["leftOut"] if s["contactId"] != r["contactId"]]
        print(f"{len(book['sets']) - before} added, {before} already listed")
        book["checked"] = update["checked"]
        return save(book)
    if args[:1] == ["confirm"] and len(args) == 3 and args[2].strip():
        found = [s for s in book["waiting"] if s["contactId"] == int(args[1])]
        if not found:
            print("That contact is not on the waiting list.")
            return 1
        book["waiting"].remove(found[0])
        book["sets"].append({**found[0], "countedBy": "FieldEdge sent", "sentBy": args[2].strip()})
        return save(book)
    if (args[:1] == ["hold"] and len(args) == 2) or (args[:1] == ["leave-out"] and len(args) == 3 and args[2].strip()):
        found = [s for s in book["sets"] if s["contactId"] == int(args[1])]
        if len(found) != 1:
            print(f"That contact has {len(found)} sets on the list, so there is not one to move.")
            return 1
        if found[0]["countedBy"] != "FieldEdge sent":
            print("Ryan is the setter, or FieldPulse sent them, so it counts.")
            return 1
        book["sets"].remove(found[0])
        if args[0] == "hold":
            book["waiting"].append({k: v for k, v in found[0].items() if k != "sentBy"} | {"countedBy": None})
        else:
            book["leftOut"].append({k: found[0][k] for k in ("contactId", "company", "source", "setOn")}
                                   | {"why": args[2].strip()})
        return save(book)
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
