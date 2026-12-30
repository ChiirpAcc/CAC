"""Build site/event_cost_lines.json, the proof behind each event's cost.

Reads the month-end event cost workbook (CHIIRP Event Costs.xlsx, built by
the runbook in EVENT_COSTS_MONTHLY.md: Event Hub budgets and attendees, and
Ramp card charges matched to events) and writes one entry per event: the fee
as the Event Hub records it, every matched card charge with its owner, date,
merchant, label and why it was matched, and the charges reviewed and not
counted. The site shows it on each event page under "Proof of cost".

    py -3 scripts/build_event_cost_lines.py "C:/Users/josha/OneDrive/Desktop/CHIIRP Event Costs.xlsx"

Events before the Event Hub (Aug 2025 to Aug 2026) come from a second
workbook, CHIIRP Event Costs 2025-26 (QuickBooks).xlsx, read when it sits
beside the first: every 6100-07 bill as the fee, and every card charge on any
card (Ramp, Divvy, the company Chase card) from QuickBooks' travel accounts,
with the merchant city from the Ramp export, matched by the same rules.
"""
import json
import re
import sys
from datetime import date, datetime
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "site" / "event_cost_lines.json"

# The workbook names events as the Event Hub does; the site names them as the
# Event Costs tab does.
LABELS = {
    "Grosso University Extreme Leadership Workshop": "Grosso University 2026",
    "Home Service Hoorah": "Home Service Hoorah 2026",
    "Nexstar Super Meeting": "Nexstar Super Meeting 2026",
    "The Dirty Dozen Retreat": "Dirty Dozen Retreat 2026",
    "CCN ELEVATE 2026": "CCN Elevate 2026",
    "Service Titan Pantheon": "Pantheon 2026",
    "CertainPath Connect/Partner Jam": "CertainPath Partner Jam 2026",
    "Qualified Remodeler Top 500": "Qualified Remodeler Top 500 2026",
    "HSF Freedom 2026": "Home Service Freedom 2026",
    "Build it to Sell it": "Build it to Sell it 2026",
    "Table of Titans (Tony Hoty Mastermind)": "Table of Titans 2027",
    "EGIA EPIC 2027": "EGIA Epic 2027",
    "Accelerate LIVE 2027 - The Wealthy Contractor": "Wealthy Contractor ACC 2027",
}

# Attendees as the Event Hub lists them on 13 Oct 2026 (Josh), for events the
# workbook's Ramp Travel Summary does not cover yet (upcoming). The workbook
# wins wherever it names attendees.
HUB_ATTENDEES = {
    "CertainPath Connect/Partner Jam": ["Ryan Peterson", "Justin Judd"],
    "Qualified Remodeler Top 500": ["Justin Judd", "Ryan Fenn", "Ky Decker", "Ryan Peterson"],
    "HSF Freedom 2026": ["Colton Lingmann", "Blake Fenn", "Taylor Roberts", "Ryan Fenn"],
    "Table of Titans (Tony Hoty Mastermind)": ["Justin Judd (not registered)", "Ryan Fenn (not registered)"],
}
# Judgement calls about attendees made after the cost run.
HUB_NOTES = {
    "Qualified Remodeler Top 500": "SOLA's invoice 1634-M also carries $10,000 of sponsorship media, counted as part of the fee: $30,000 in all (Josh, 21 Dec 2026).",
    "Home Service Hoorah": "Ryan Fenn's charges are not counted: he was not part of the Hoorah team (Josh, 13 Oct 2026), "
                           "though the cost run had matched $3,451.73 of his to it.",
}
# Cardholders whose matched charges are taken off an event after the cost
# run; they are listed as reviewed and not counted.
HUB_EXCLUDE = {"Home Service Hoorah": {"Ryan Fenn": "not part of the Hoorah team (Josh, 13 Oct 2026)"}}
# Event charges booked outside the travel and tradeshow accounts, so neither
# workbook lists them. Added here so a rebuild keeps them.
HAND_LINES = {
    "RynoX 2026": [("2025-12-31", "Alicia Schmaling", "Vista Print", 1023.29,
                    "the QuickBooks memo names the event: RYNOx January 2026 sponsor swag")],
}

# Charges reviewed and not counted that a judgement call counts after all,
# keyed by the event's label: (date, cardholder, amount, why).
HUB_INCLUDE = {
    "Raising GOATS 2026": [("2026-03-18", "Ryan Fenn", 453.40,
        "Ryan Fenn flew to it (Salt Lake City airport parking 25 Mar, a Scottsdale hotel). Of his two Delta fares "
        "before it, the 18 Mar one is a round trip to Phoenix at the usual price and the nearest the event; the "
        "8 Mar one ($896.40) is left out (22 Oct 2026).")],
}


LABEL_OF = {"Lodging": "Lodging", "Airlines": "Flights", "Restaurants": "Meals", "Taxi and Rideshare": "Ground transport",
            "Car Rental": "Ground transport", "Parking": "Parking"}


def iso(v):
    if isinstance(v, (datetime, date)):
        return v.strftime("%Y-%m-%d")
    return str(v) if v not in (None, "") else None


def num(v):
    try:
        return round(float(v), 2)
    except (TypeError, ValueError):
        return None


def rows(ws):
    it = ws.iter_rows(values_only=True)
    head = [str(h).strip() if h is not None else "" for h in next(it)]
    for r in it:
        if not r or r[0] in (None, "") or str(r[0]).startswith(("GRAND TOTAL", "Source:", "Sources:")):
            continue
        yield dict(zip(head, r))


def older(path):
    """Events before the Event Hub, from the QuickBooks workbook."""
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    out = {}
    for r in rows(wb["Events"]):
        out[r["Event"]] = {
            "label": r["Event"], "hubName": None, "start": iso(r.get("Start date")), "end": iso(r.get("End date")),
            "location": r.get("Location"), "venue": None, "basis": "quickbooks",
            "fee": {"amount": num(r.get("Fee in QuickBooks ($)")), "paymentStatus": None, "what": None,
                    "source": "QuickBooks, 6100-07 Tradeshows & Events"},
            "feeLines": [], "hubTravel": None, "flags": None,
            "attendees": [a.strip() for a in str(r.get("Attendees") or "").split(",") if a.strip()],
            "notes": r.get("Notes"), "lines": [], "notCounted": [],
        }
    for r in rows(wb["Fee Lines"]):
        e = out.get(r["Event"])
        if e:
            e["feeLines"].append({"date": iso(r.get("Date")), "vendor": r.get("Vendor"), "what": r.get("What"),
                                  "number": r.get("Number"), "type": r.get("Type"), "amount": num(r.get("Amount ($)")),
                                  "expensed": r.get("Expensed in"), "confidence": r.get("Confidence"), "note": r.get("Note")})
    for r in rows(wb["Card Detail"]):
        e = out.get(r["Event"])
        if e:
            e["lines"].append({"date": iso(r.get("Date")), "owner": r.get("Cardholder"), "merchant": r.get("Merchant"),
                               "rampCategory": None, "city": r.get("Merchant city"), "amount": num(r.get("Amount ($)")),
                               "label": r.get("Category"), "confidence": r.get("Confidence"), "why": r.get("Why it was matched"),
                               "card": r.get("Card"), "source": f"QuickBooks, {r.get('Card')} card"})
    for r in rows(wb["Needs Review"]):
        e = out.get(r["Nearest event"]) if r.get("Nearest event") else None
        if e:
            e["notCounted"].append({"date": iso(r.get("Date")), "owner": r.get("Cardholder"), "merchant": r.get("Merchant"),
                                    "city": r.get("Merchant city"), "amount": num(r.get("Amount ($)")),
                                    "why": r.get("Why it is not counted")})
    return out


def main(path):
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    events = {}
    for r in rows(wb["Event Costs"]):
        name = str(r["Event"]).strip()
        if name not in LABELS:
            continue
        events[name] = {
            "label": LABELS[name], "hubName": name, "start": iso(r.get("Start date")), "end": iso(r.get("End date")),
            "location": r.get("Location"), "venue": r.get("Venue"),
            "fee": {"amount": num(r.get("Sponsorship / Booth ($)")), "paymentStatus": r.get("Payment status"),
                    "what": r.get("Cost notes (from app)"), "source": "Event Hub, Budget & payment"},
            "hubTravel": {"flights": num(r.get("Flights ($)")), "hotels": num(r.get("Hotels ($)")),
                          "rentalCars": num(r.get("Rental cars ($)"))},
            "flags": r.get("Notes / flags"), "attendees": [], "notes": None, "lines": [], "notCounted": [], "pending": [],
        }
    for r in rows(wb["Ramp Travel Summary"]):
        e = events.get(str(r["Event"]).strip())
        if e:
            e["attendees"] = [a.strip() for a in str(r.get("Attendees (Event Hub)") or "").split(",") if a.strip()]
            e["notes"] = r.get("Notes")
    for r in rows(wb["Ramp Detail"]):
        e = events.get(str(r["Event"]).strip())
        if not e:
            continue
        e["lines"].append({"date": iso(r.get("Date")), "owner": r.get("Cardholder"), "merchant": r.get("Merchant"),
                           "rampCategory": r.get("Ramp category"), "city": r.get("Merchant city"),
                           "amount": num(r.get("Amount ($)")), "label": r.get("Category"),
                           "confidence": r.get("Confidence"), "why": r.get("Why it was matched / note"),
                           "source": "Ramp card"})
    # Reviewed and not counted: the review tab names the event in its reason.
    # A charge made ahead of an event that has not happened yet (a hotel
    # deposit, a prepaid room) is that event's, pending: it is listed on the
    # event as a pending charge rather than left out (Josh, 14 Oct 2026). The
    # review tab names the event by its Event Hub name or its first two words.
    short = lambda n: " ".join(n.replace("/", " ").split()[:2])
    for r in rows(wb["Ramp Needs Review"]):
        why = str(r.get("Why it is not counted") or "")
        for name, e in events.items():
            if name in why or (re.search(r"upcoming", why, re.I) and short(name) in why):
                item = {"date": iso(r.get("Date")), "owner": r.get("Cardholder"), "merchant": r.get("Merchant"),
                        "city": r.get("Merchant city"), "amount": num(r.get("Amount ($)")), "why": why}
                if re.search(r"upcoming", why, re.I):
                    e["pending"].append(dict(item, label=LABEL_OF.get(r.get("Ramp category"), "Other"),
                                             why=re.sub(r",?\s*not in scope\.?$", "", why).strip()))
                else:
                    e["notCounted"].append(item)
                break
    qb = Path(path).with_name("CHIIRP Event Costs 2025-26 (QuickBooks).xlsx")
    if qb.exists():
        for label, e in older(qb).items():
            if not any(x["label"] == label for x in events.values()):
                events[f"qb:{label}"] = e
    for name, e in events.items():
        if not e["attendees"] and name in HUB_ATTENDEES:
            e["attendees"] = HUB_ATTENDEES[name]
        for who, why in HUB_EXCLUDE.get(name, {}).items():
            out_ = [l for l in e["lines"] if l["owner"] == who]
            e["lines"] = [l for l in e["lines"] if l["owner"] != who]
            e["attendees"] = [x for x in e["attendees"] if x != who]
            e["notCounted"] += [{"date": l["date"], "owner": who, "merchant": l["merchant"], "city": l["city"],
                                 "amount": l["amount"], "why": why} for l in out_]
        for day, who, amount, why in HUB_INCLUDE.get(e["label"], []):
            hit = [l for l in e["notCounted"] if l["date"] == day and l["owner"] == who and abs((l["amount"] or 0) - amount) < 0.01]
            for l in hit:
                e["notCounted"].remove(l)
                e["lines"].append({"date": day, "owner": who, "merchant": l["merchant"], "rampCategory": None,
                                   "city": l.get("city"), "amount": amount, "label": "Flights", "confidence": "Medium",
                                   "why": why, "card": None, "source": "reviewed by hand"})
        if name in HUB_NOTES:
            e["notes"] = " ".join(x for x in (e["notes"], HUB_NOTES[name]) if x)
    for e in events.values():
        e.setdefault("basis", "event hub")
        for day, who, merchant, amount, why in HAND_LINES.get(e["label"], []):
            e["lines"].append({"date": day, "owner": who, "merchant": merchant, "rampCategory": None,
                               "city": None, "amount": amount, "label": "Other", "confidence": "High",
                               "why": why, "card": None, "source": "added by hand from QuickBooks"})
        e["lines"].sort(key=lambda x: (str(x["owner"]), str(x["date"])))
        # An event still ahead has only pending charges: whatever matched it so
        # far is listed as pending, not as its cost.
        e.setdefault("pending", [])
        e["upcoming"] = bool(e["start"] and e["start"] > date.today().isoformat())
        if e["upcoming"] and e["lines"]:
            e["pending"] += e["lines"]
            e["lines"] = []
        e["pending"].sort(key=lambda x: (str(x["owner"]), str(x["date"])))
        e["pendingTotal"] = round(sum(x["amount"] or 0 for x in e["pending"]), 2)
        e["travelTotal"] = round(sum(x["amount"] or 0 for x in e["lines"]), 2)
    out = {"source": Path(path).name, "olderSource": qb.name if qb.exists() else None, "built": date.today().isoformat(),
           "note": "Event Hub fees and Ramp card charges matched to each event by the month-end cost run; events before "
                   "the Event Hub from QuickBooks bills and card charges.",
           "events": sorted(events.values(), key=lambda e: e["start"] or "")}
    OUT.write_text(json.dumps(out, indent=1, ensure_ascii=False), encoding="utf-8", newline="\n")
    print(f"{OUT}: {len(out['events'])} events, {sum(len(e['lines']) for e in out['events'])} charges, "
          f"{sum(len(e['notCounted']) for e in out['events'])} reviewed and not counted")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else r"C:\Users\josha\OneDrive\Desktop\CHIIRP Event Costs.xlsx")
