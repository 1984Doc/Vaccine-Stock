"""
Vax-Stock - shared vaccine inventory for the office (server)

Same pattern as RoomFlow: a small Flask app on the office network, config in
config.toml, a shared token in the X-VaxStock-Token header, an optional
allowed_networks list, and a systemd service. Every office PC talks to it,
either through the Receive & Inventory page this server shows at "/" or through
the Oscar userscript.

Stores inventory only: vaccines, product codes (GTINs), lots with expiry dates
and doses on hand, and a timestamped log of stock movements (received / used /
wasted / counted) that drives the run-out estimate. It never connects to Oscar
or its database, and no patient information is sent or stored.
"""

import calendar
import ipaddress
import logging
import re
import shutil
import sqlite3
import threading
import time
from datetime import date, datetime, timedelta, timezone

try:
    import tomllib  # Python 3.11+
except ModuleNotFoundError:  # Python 3.8-3.10: same library, installed from pip
    import tomli as tomllib
from pathlib import Path

from flask import Flask, abort, jsonify, request, send_file

BASE = Path(__file__).resolve().parent
with open(BASE / "config.toml", "rb") as f:
    CFG = tomllib.load(f)

SERVER = CFG.get("server", {})
INV = CFG.get("inventory", {})
BACKUP = CFG.get("backup", {})

API_TOKEN = SERVER["api_token"]
ALLOWED_NETS = [ipaddress.ip_network(n) for n in SERVER.get("allowed_networks", [])]
DB_PATH = BASE / SERVER.get("sqlite_path", "vaxstock.sqlite3")
EXPIRY_WARN_DAYS = int(INV.get("expiry_warn_days", 60))
USAGE_WINDOW_DAYS = int(INV.get("usage_window_days", 90))
MIN_USAGE_SPAN_DAYS = int(INV.get("min_usage_span_days", 7))

app = Flask(__name__)
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
log = logging.getLogger("vaxstock")
_lock = threading.Lock()


class ApiError(Exception):
    def __init__(self, status, message, **extra):
        super().__init__(message)
        self.status, self.message, self.extra = status, message, extra


@app.errorhandler(ApiError)
def _api_error(e):
    return jsonify({"ok": False, "error": e.message, **e.extra}), e.status


@app.errorhandler(400)
@app.errorhandler(401)
@app.errorhandler(403)
@app.errorhandler(404)
def _http_error(e):
    return jsonify({"ok": False, "error": e.description}), e.code


# --------------------------------------------------------------------------
# Local inventory store (SQLite) - this server's own small file, not Oscar's DB
# --------------------------------------------------------------------------
SCHEMA = """
CREATE TABLE IF NOT EXISTS vaccines (
    id              INTEGER PRIMARY KEY,
    name            TEXT NOT NULL UNIQUE,
    prevention_type TEXT NOT NULL DEFAULT '',
    route           TEXT NOT NULL DEFAULT '',
    manufacturer    TEXT NOT NULL DEFAULT '',
    default_site    TEXT NOT NULL DEFAULT '',
    dose            TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS gtins (
    gtin            TEXT PRIMARY KEY,
    vaccine_id      INTEGER NOT NULL REFERENCES vaccines(id),
    doses_per_scan  INTEGER NOT NULL DEFAULT 1,
    description     TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS lots (
    id              INTEGER PRIMARY KEY,
    vaccine_id      INTEGER NOT NULL REFERENCES vaccines(id),
    lot             TEXT NOT NULL,
    expiry          TEXT NOT NULL,
    qty             INTEGER NOT NULL DEFAULT 0,
    UNIQUE (vaccine_id, lot, expiry)
);
CREATE TABLE IF NOT EXISTS movements (
    id              INTEGER PRIMARY KEY,
    lot_id          INTEGER NOT NULL REFERENCES lots(id),
    delta           INTEGER NOT NULL,
    kind            TEXT NOT NULL,          -- receive | use | waste | return | adjust | count
    note            TEXT NOT NULL DEFAULT '',
    ts              TEXT NOT NULL           -- UTC ISO-8601
);
CREATE INDEX IF NOT EXISTS ix_mov_ts ON movements(ts);
CREATE INDEX IF NOT EXISTS ix_lots_lot ON lots(lot);
"""


def db():
    conn = sqlite3.connect(DB_PATH, timeout=5)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_db():
    with _lock, db() as c:
        c.executescript(SCHEMA)
        # Upgrade databases created before "usual site" existed.
        cols = [r["name"] for r in c.execute("PRAGMA table_info(vaccines)")]
        if "default_site" not in cols:
            c.execute("ALTER TABLE vaccines ADD COLUMN default_site TEXT NOT NULL DEFAULT ''")
        if "dose" not in cols:   # upgrade databases created before per-product dose existed
            c.execute("ALTER TABLE vaccines ADD COLUMN dose TEXT NOT NULL DEFAULT ''")


def now_utc():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def clean_str(v, n):
    if v is None:
        return ""
    return str(v).strip()[:n]


def log_movement(c, lot_id, delta, kind, note=""):
    c.execute(
        "INSERT INTO movements (lot_id, delta, kind, note, ts) VALUES (?,?,?,?,?)",
        (lot_id, delta, kind, clean_str(note, 200), now_utc()),
    )


# --------------------------------------------------------------------------
# GS1 barcode parsing (vaccine DataMatrix / GS1-128)
# --------------------------------------------------------------------------
GS = "\x1d"
FIXED_LEN = {  # Application Identifiers with a fixed data length
    "00": 18, "01": 14, "02": 14, "03": 14, "04": 16,
    "11": 6, "12": 6, "13": 6, "15": 6, "16": 6, "17": 6, "20": 2,
}


def _ai_at(s, i):
    """Return (ai, fixed_length_or_None) for the AI starting at s[i]."""
    two = s[i:i + 2]
    if two in FIXED_LEN:
        return two, FIXED_LEN[two]
    if two in ("10", "21", "22", "30", "37") or ("90" <= two <= "99"):
        return two, None
    if two in ("24", "25", "40", "42", "71"):
        return s[i:i + 3], None
    if two == "41":
        return s[i:i + 3], 13
    if "31" <= two <= "36":
        return s[i:i + 4], 6
    if two == "70":
        four = s[i:i + 4]
        return four, {"7001": 13, "7003": 10, "7006": 6}.get(four)
    if two in ("80", "81", "82"):
        return s[i:i + 4], None
    return None, None


def gtin_check_ok(gtin):
    if not re.fullmatch(r"\d{14}", gtin or ""):
        return False
    d = [int(ch) for ch in gtin]
    total = sum(x * (3 if k % 2 == 0 else 1) for k, x in enumerate(d[:13]))
    return (10 - total % 10) % 10 == d[13]


def gs1_date(yymmdd):
    """GS1 YYMMDD -> ISO date. DD=00 means the last day of that month."""
    if not re.fullmatch(r"\d{6}", yymmdd or ""):
        return None
    yy, mm, dd = int(yymmdd[:2]), int(yymmdd[2:4]), int(yymmdd[4:6])
    if not 1 <= mm <= 12:
        return None
    year = 2000 + yy
    if dd == 0:
        dd = calendar.monthrange(year, mm)[1]
    try:
        return date(year, mm, dd).isoformat()
    except ValueError:
        return None


def parse_gs1(raw):
    """
    Parse a GS1 element string. Accepts the separator as ASCII 29 or '|', an optional
    AIM prefix (]d2, ]C1, ]Q3, ]e0), or the human-readable (01)...(17)...(10)... form.
    """
    out = {"gtin": None, "expiry": None, "lot": None, "serial": None, "ais": {}, "warnings": []}
    s = (raw or "").strip()
    s = re.sub(r"^\][A-Za-z]\d", "", s)
    s = s.replace("|", GS).replace("<GS>", GS).lstrip(GS)
    if not s:
        out["warnings"].append("Empty scan")
        return out

    ais = {}
    if s.startswith("("):
        for ai, val in re.findall(r"\((\d{2,4})\)([^(]*)", s):
            ais[ai] = val.strip().strip(GS)
    else:
        i = 0
        while i < len(s):
            if s[i] == GS:
                i += 1
                continue
            ai, length = _ai_at(s, i)
            if not ai:
                out["warnings"].append(f"Unrecognised data at position {i}: {s[i:i + 10]!r}")
                break
            i += len(ai)
            if length:
                val = s[i:i + length]
                i += length
            else:
                end = s.find(GS, i)
                val = s[i:] if end == -1 else s[i:end]
                # No separator and a lot/serial ran to the end of the scan (the scanner's GS
                # separator isn't coming through). Recover the fields glued onto its tail:
                #   serial 21 + 17YYMMDD + 10LOT   (common on single-dose syringes)
                #   lot/serial + 17YYMMDD
                if end == -1 and ai in ("10", "21"):
                    split = None
                    if ai == "21" and "10" not in ais:
                        for k in range(1, min(len(val) - 9, 20) + 1):
                            lot_part = val[k + 10:]
                            if (val[k:k + 2] == "17" and val[k + 8:k + 10] == "10" and gs1_date(val[k + 2:k + 8])
                                    and 1 <= len(lot_part) <= 20):
                                split = (val[:k], val[k + 2:k + 8], lot_part)
                                break
                    if split:
                        val = split[0]
                        ais["17"], ais["10"] = split[1], split[2]
                    elif len(val) > 8 and "17" not in ais:
                        tail = val[-8:]
                        if tail.startswith("17") and gs1_date(tail[2:]):
                            ais["17"] = tail[2:]
                            val = val[:-8]
                i = len(s) if end == -1 else end + 1
            ais[ai] = val

    out["ais"] = ais
    out["gtin"], out["lot"], out["serial"] = ais.get("01"), ais.get("10"), ais.get("21")
    if "17" in ais:
        out["expiry"] = gs1_date(ais["17"])
        if not out["expiry"]:
            out["warnings"].append(f"Could not read expiry {ais['17']!r}")
    if out["gtin"] and not gtin_check_ok(out["gtin"]):
        out["warnings"].append("GTIN check digit is wrong - rescan")
    if not out["gtin"]:
        out["warnings"].append("No product code (01) in scan")
    if not out["lot"]:
        out["warnings"].append("No lot number (10) in scan")
    if not out["expiry"]:
        out["warnings"].append("No expiry date (17) in scan")
    return out


# --------------------------------------------------------------------------
# Inventory logic
# --------------------------------------------------------------------------
def lot_flags(expiry_iso):
    days = (date.fromisoformat(expiry_iso) - date.today()).days
    return {"days_to_expiry": days, "expired": days < 0,
            "expiring_soon": 0 <= days <= EXPIRY_WARN_DAYS}


def gtin_info(c, gtin):
    if not gtin:
        return None
    row = c.execute(
        """SELECT g.gtin, g.doses_per_scan, g.description, v.id AS vaccine_id, v.name,
                  v.prevention_type, v.route, v.manufacturer, v.default_site, v.dose
           FROM gtins g JOIN vaccines v ON v.id = g.vaccine_id WHERE g.gtin = ?""",
        (gtin,)).fetchone()
    return dict(row) if row else None


def vaccine_name(c, vid):
    r = c.execute("SELECT name FROM vaccines WHERE id=?", (vid,)).fetchone()
    return r["name"] if r else "?"


def usage_estimate(c, vaccine_id, on_hand):
    """
    Rate of use from the timestamped 'use' movements, averaged over the time this
    vaccine has been tracked (floored at min_usage_span_days, capped at
    usage_window_days). Zeroing out keeps this history; deleting the vaccine erases it.
    """
    now = datetime.now(timezone.utc)
    first = c.execute(
        "SELECT MIN(m.ts) AS t FROM movements m JOIN lots l ON l.id=m.lot_id WHERE l.vaccine_id=?",
        (vaccine_id,)).fetchone()["t"]
    tracked = (now - datetime.fromisoformat(first)).total_seconds() / 86400 if first else 0
    span = min(max(tracked, MIN_USAGE_SPAN_DAYS), USAGE_WINDOW_DAYS)
    used = c.execute(
        """SELECT COALESCE(-SUM(CASE WHEN m.ts >= ? THEN m.delta END), 0) AS span_used,
                  COALESCE(-SUM(CASE WHEN m.ts >= ? THEN m.delta END), 0) AS d30,
                  MAX(m.ts) AS last_use
           FROM movements m JOIN lots l ON l.id = m.lot_id
           WHERE l.vaccine_id = ? AND m.kind = 'use'""",
        ((now - timedelta(days=span)).isoformat(), (now - timedelta(days=30)).isoformat(),
         vaccine_id)).fetchone()
    rate = used["span_used"] / span if span else 0
    days_left = round(on_hand / rate) if rate > 0 else None
    return {
        "tracked_days": round(tracked),
        "estimate_span_days": round(span),
        "used_last_30": used["d30"],
        "used_in_span": used["span_used"],
        "last_use": used["last_use"],
        "rate_per_day": round(rate, 3),
        "rate_per_week": round(rate * 7, 1),
        "days_left": days_left,
        "runout_date": (date.today() + timedelta(days=days_left)).isoformat() if days_left is not None else None,
        "estimate_reliable": tracked >= 14 and used["span_used"] >= 3,
    }


def stock_report(c, include_empty=False):
    vaccines = []
    for v in c.execute("SELECT * FROM vaccines ORDER BY name COLLATE NOCASE").fetchall():
        lots = [{"id": l["id"], "lot": l["lot"], "expiry": l["expiry"], "qty": l["qty"], **lot_flags(l["expiry"])}
                for l in c.execute(
                    "SELECT * FROM lots WHERE vaccine_id=? AND (qty<>0 OR ?) ORDER BY expiry, lot",
                    (v["id"], 1 if include_empty else 0))]
        on_hand = sum(l["qty"] for l in lots if not l["expired"] and l["qty"] > 0)
        vaccines.append({
            "id": v["id"], "name": v["name"], "prevention_type": v["prevention_type"],
            "route": v["route"], "manufacturer": v["manufacturer"], "default_site": v["default_site"],
            "dose": v["dose"],
            "on_hand": on_hand,
            "expired_on_hand": sum(l["qty"] for l in lots if l["expired"] and l["qty"] > 0),
            **usage_estimate(c, v["id"], on_hand),
            "flag_expiring": any(l["expiring_soon"] and l["qty"] > 0 for l in lots),
            "flag_expired": any(l["expired"] and l["qty"] > 0 for l in lots),
            "lots": lots,
        })
    return {"ok": True, "generated": now_utc(), "expiry_warn_days": EXPIRY_WARN_DAYS,
            "usage_window_days": USAGE_WINDOW_DAYS, "vaccines": vaccines}


def resolve_vaccine(c, data, parsed):
    gtin = (parsed or {}).get("gtin") or data.get("gtin")
    info = gtin_info(c, gtin)
    if info:
        return info["vaccine_id"], info
    if data.get("vaccine_id"):
        r = c.execute("SELECT id FROM vaccines WHERE id=?", (int(data["vaccine_id"]),)).fetchone()
        if not r:
            raise ApiError(404, "Unknown vaccine_id")
        return r["id"], None
    if gtin:
        raise ApiError(404, "Product code not linked to a vaccine yet", gtin=gtin, unknown_gtin=True)
    raise ApiError(400, "Need a scan, a linked gtin, or vaccine_id")


def find_lot(c, data, parsed=None):
    if data.get("lot_id"):
        r = c.execute("SELECT * FROM lots WHERE id=?", (int(data["lot_id"]),)).fetchone()
        if not r:
            raise ApiError(404, "Unknown lot_id")
        return r
    lot = clean_str((parsed or {}).get("lot") or data.get("lot"), 40)
    if not lot:
        raise ApiError(400, "Lot number missing")
    info = gtin_info(c, (parsed or {}).get("gtin") or data.get("gtin"))
    vid = info["vaccine_id"] if info else data.get("vaccine_id")
    if vid:
        rows = c.execute("SELECT * FROM lots WHERE vaccine_id=? AND lot=? COLLATE NOCASE ORDER BY expiry",
                         (int(vid), lot)).fetchall()
    else:
        rows = c.execute("SELECT * FROM lots WHERE lot=? COLLATE NOCASE ORDER BY expiry", (lot,)).fetchall()
    if not rows:
        raise ApiError(404, f"Lot {lot} is not in inventory - dose not subtracted", lot=lot)
    if len({r["vaccine_id"] for r in rows}) > 1:
        raise ApiError(409, f"Lot {lot} matches more than one vaccine - pick the vaccine", lot=lot)
    with_stock = [r for r in rows if r["qty"] > 0]
    return (with_stock or rows)[0]


# --------------------------------------------------------------------------
# Access control (same as RoomFlow)
# --------------------------------------------------------------------------
@app.before_request
def guard():
    if request.path == "/health":
        return
    if ALLOWED_NETS:
        raw = request.headers.get("X-Real-IP") if SERVER.get("behind_proxy") else None
        ip = ipaddress.ip_address(raw or request.remote_addr)
        if not any(ip in n for n in ALLOWED_NETS):
            log.warning("REJECTED (address not allowed) %s %s from %s", request.method, request.path, ip)
            abort(403, "This computer's address is not in allowed_networks")
    if request.path in ("/", "/receive"):
        return  # the page itself holds no data; it asks for the token and sends it with every call
    if request.headers.get("X-VaxStock-Token") != API_TOKEN:
        log.warning("REJECTED (wrong token) %s %s from %s", request.method, request.path, request.remote_addr)
        abort(401, "Missing or wrong token")


# --------------------------------------------------------------------------
# Pages and API
# --------------------------------------------------------------------------
@app.get("/health")
def health():
    return {"ok": True}


@app.get("/")
@app.get("/receive")
def receive_page():
    resp = send_file(BASE / "receive.html")
    resp.headers["Cache-Control"] = "no-store"
    return resp


def body():
    return request.get_json(silent=True) or {}


@app.get("/api/stock")
def api_stock():
    with _lock, db() as c:
        return jsonify(stock_report(c, include_empty=request.args.get("all") == "1"))


@app.post("/api/parse")
def api_parse():
    """
    Body: {raw, autolink?, prevention?}
    With autolink (sent by the Oscar form), an unknown product code is linked
    automatically when its lot number is already in stock under exactly one
    vaccine, e.g. the first syringe scanned from a box that was received. If the
    form's prevention type is given, that vaccine must have the same type (or none).
    """
    data = body()
    parsed = parse_gs1(data.get("raw", ""))
    auto = None
    with _lock, db() as c:
        product = gtin_info(c, parsed["gtin"])
        if (not product and data.get("autolink") and parsed["lot"] and parsed["gtin"]
                and gtin_check_ok(parsed["gtin"])):
            rows = c.execute(
                """SELECT DISTINCT v.id, v.name, v.prevention_type FROM lots l JOIN vaccines v ON v.id=l.vaccine_id
                   WHERE l.lot=? COLLATE NOCASE""", (parsed["lot"],)).fetchall()
            want = (data.get("prevention") or "").strip().lower()
            if want:
                rows = [r for r in rows if not r["prevention_type"] or r["prevention_type"].strip().lower() == want]
            if len(rows) == 1:
                v = rows[0]
                c.execute("INSERT INTO gtins (gtin, vaccine_id, doses_per_scan, description) VALUES (?,?,1,?)",
                          (parsed["gtin"], v["id"], "single dose (auto-linked by lot)"))
                if want and not v["prevention_type"]:
                    c.execute("UPDATE vaccines SET prevention_type=? WHERE id=?", (data["prevention"].strip(), v["id"]))
                product = gtin_info(c, parsed["gtin"])
                auto = {"matched_lot": parsed["lot"], "vaccine": v["name"]}
    if auto:
        log.info("AUTO-LINK product code %s -> %s (lot %s already in stock)", parsed["gtin"], auto["vaccine"], parsed["lot"])
    return jsonify({"ok": True, "parsed": parsed, "product": product, "auto_linked": auto})


@app.post("/api/receive")
def api_receive():
    """Body: {raw, count?} | {raw, doses} | {vaccine_id, lot, expiry, doses}"""
    data = body()
    parsed = parse_gs1(data["raw"]) if data.get("raw") else None
    with _lock, db() as c:
        vid, info = resolve_vaccine(c, data, parsed)
        lot = clean_str((parsed or {}).get("lot") or data.get("lot"), 40)
        if not lot:
            raise ApiError(400, "Lot number missing")
        try:
            expiry = date.fromisoformat(str((parsed or {}).get("expiry") or data.get("expiry"))).isoformat()
        except ValueError:
            raise ApiError(400, "Expiry missing or not YYYY-MM-DD")
        if data.get("doses") not in (None, ""):
            doses = int(data["doses"])
        else:
            doses = (info["doses_per_scan"] if info else 1) * int(data.get("count") or 1)
        if doses <= 0:
            raise ApiError(400, "Doses must be positive")
        c.execute("INSERT INTO lots (vaccine_id, lot, expiry, qty) VALUES (?,?,?,0) "
                  "ON CONFLICT(vaccine_id, lot, expiry) DO NOTHING", (vid, lot, expiry))
        lot_id = c.execute("SELECT id FROM lots WHERE vaccine_id=? AND lot=? AND expiry=?",
                           (vid, lot, expiry)).fetchone()["id"]
        c.execute("UPDATE lots SET qty = qty + ? WHERE id = ?", (doses, lot_id))
        log_movement(c, lot_id, doses, "receive", data.get("note"))
        qty = c.execute("SELECT qty FROM lots WHERE id=?", (lot_id,)).fetchone()["qty"]
        name = vaccine_name(c, vid)
    log.info("RECEIVE %s | lot=%s exp=%s | +%d -> %d on hand", name, lot, expiry, doses, qty)
    return jsonify({"ok": True, "vaccine": name, "lot_id": lot_id, "lot": lot, "expiry": expiry,
                    "added": doses, "qty": qty, "parsed": parsed})


@app.post("/api/use")
def api_use():
    """Body: {raw} | {lot, gtin?|vaccine_id?} | {lot_id}, qty? (default 1)"""
    data = body()
    parsed = parse_gs1(data["raw"]) if data.get("raw") else None
    qty = int(data.get("qty") or 1)
    if qty <= 0:
        raise ApiError(400, "qty must be positive")
    with _lock, db() as c:
        row = find_lot(c, data, parsed)
        name = vaccine_name(c, row["vaccine_id"])
        if row["qty"] - qty < 0:
            log.warning("USE REFUSED %s | lot=%s exp=%s | has %d on hand", name, row["lot"], row["expiry"], row["qty"])
            raise ApiError(409, f"Lot {row['lot']} shows {row['qty']} on hand - dose not subtracted. "
                                "Receive the stock or correct the count first.",
                           lot_id=row["id"], qty=row["qty"])
        c.execute("UPDATE lots SET qty = qty - ? WHERE id = ?", (qty, row["id"]))
        log_movement(c, row["id"], -qty, "use", data.get("note"))
        older = c.execute(
            "SELECT lot, expiry, qty FROM lots WHERE vaccine_id=? AND id<>? AND qty>0 AND expiry<? "
            "AND expiry>=? ORDER BY expiry LIMIT 1",
            (row["vaccine_id"], row["id"], row["expiry"], date.today().isoformat())).fetchone()
    remaining = row["qty"] - qty
    log.info("USE %s | lot=%s exp=%s | -%d -> %d on hand", name, row["lot"], row["expiry"], qty, remaining)
    return jsonify({"ok": True, "vaccine": name, "lot_id": row["id"], "lot": row["lot"],
                    "expiry": row["expiry"], "used": qty, "qty": remaining, **lot_flags(row["expiry"]),
                    "older_lot": dict(older) if older else None})


@app.post("/api/adjust")
def api_adjust():
    """Body: {lot|lot_id, kind: waste|return|adjust|count, delta (signed for adjust) | qty (count), note?}"""
    data = body()
    kind = data.get("kind", "adjust")
    if kind not in ("adjust", "waste", "return", "count"):
        raise ApiError(400, "kind must be adjust, waste, return or count")
    with _lock, db() as c:
        row = find_lot(c, data)
        if kind == "count":
            new_qty = int(data["qty"])
            if new_qty < 0:
                raise ApiError(400, "Count cannot be negative")
            delta = new_qty - row["qty"]
        else:
            delta = int(data.get("delta", 0))
            if kind in ("waste", "return"):
                delta = -abs(delta)
            if row["qty"] + delta < 0:
                raise ApiError(409, f"That would take lot {row['lot']} below zero")
        if delta:
            c.execute("UPDATE lots SET qty = qty + ? WHERE id = ?", (delta, row["id"]))
            log_movement(c, row["id"], delta, kind, data.get("note"))
        name = vaccine_name(c, row["vaccine_id"])
    if delta:
        log.info("%s %s | lot=%s exp=%s | %+d -> %d on hand", kind.upper(), name, row["lot"], row["expiry"],
                 delta, row["qty"] + delta)
    return jsonify({"ok": True, "lot_id": row["id"], "qty": row["qty"] + delta, "delta": delta})


@app.post("/api/purge")
def api_purge():
    """
    Body: {vaccine_id, mode, confirm}. confirm must be the vaccine's exact name.
      mode "zero": every lot set to 0 (logged as a count). Vaccine, product codes and
                   usage history stay, so the run-out estimate keeps working.
      mode "all":  delete the vaccine, its lots, history and product codes.
    """
    data = body()
    mode = data.get("mode", "zero")
    if mode not in ("zero", "all"):
        raise ApiError(400, "mode must be zero or all")
    with _lock, db() as c:
        v = c.execute("SELECT * FROM vaccines WHERE id=?", (int(data.get("vaccine_id") or 0),)).fetchone()
        if not v:
            raise ApiError(404, "Unknown vaccine_id")
        if clean_str(data.get("confirm"), 100) != v["name"]:
            raise ApiError(400, "Confirmation name does not match - nothing was changed")
        if mode == "zero":
            lots = c.execute("SELECT id, qty FROM lots WHERE vaccine_id=? AND qty<>0", (v["id"],)).fetchall()
            for l in lots:
                c.execute("UPDATE lots SET qty=0 WHERE id=?", (l["id"],))
                log_movement(c, l["id"], -l["qty"], "count", data.get("note") or "zeroed out")
            doses, nlots, links = sum(l["qty"] for l in lots), len(lots), 0
        else:
            lot_ids = [r["id"] for r in c.execute("SELECT id FROM lots WHERE vaccine_id=?", (v["id"],))]
            doses = c.execute("SELECT COALESCE(SUM(qty),0) AS n FROM lots WHERE vaccine_id=?",
                              (v["id"],)).fetchone()["n"]
            c.executemany("DELETE FROM movements WHERE lot_id=?", [(i,) for i in lot_ids])
            c.execute("DELETE FROM lots WHERE vaccine_id=?", (v["id"],))
            links = c.execute("DELETE FROM gtins WHERE vaccine_id=?", (v["id"],)).rowcount
            c.execute("DELETE FROM vaccines WHERE id=?", (v["id"],))
            nlots = len(lot_ids)
    log.warning("%s %s | %d lots, %d doses, %d product codes",
                "ZERO OUT" if mode == "zero" else "DELETE VACCINE", v["name"], nlots, doses, links)
    return jsonify({"ok": True, "vaccine": v["name"], "mode": mode, "lots_removed": nlots,
                    "doses_removed": doses, "links_removed": links})


@app.get("/api/vaccines")
def api_vaccines():
    with _lock, db() as c:
        return jsonify({"ok": True, "vaccines": [dict(r) for r in c.execute(
            "SELECT * FROM vaccines ORDER BY name COLLATE NOCASE")]})


@app.post("/api/vaccines")
def api_vaccine_save():
    """Body: {id?, name, prevention_type, route, manufacturer, default_site, dose} - create, or update when id is given."""
    data = body()
    name = clean_str(data.get("name"), 80)
    if not name:
        raise ApiError(400, "Vaccine name required")
    f = [clean_str(data.get(k), 80) for k in ("prevention_type", "route", "manufacturer", "default_site", "dose")]
    with _lock, db() as c:
        if data.get("id"):
            vid = int(data["id"])
            if c.execute("SELECT 1 FROM vaccines WHERE name=? COLLATE NOCASE AND id<>?", (name, vid)).fetchone():
                raise ApiError(409, f"A vaccine called {name} already exists")
            if not c.execute("SELECT 1 FROM vaccines WHERE id=?", (vid,)).fetchone():
                raise ApiError(404, "Unknown vaccine id")
            c.execute("UPDATE vaccines SET name=?, prevention_type=?, route=?, manufacturer=?, default_site=?, dose=? "
                      "WHERE id=?", (name, *f, vid))
        else:
            if c.execute("SELECT 1 FROM vaccines WHERE name=? COLLATE NOCASE", (name,)).fetchone():
                raise ApiError(409, f"A vaccine called {name} already exists")
            vid = c.execute("INSERT INTO vaccines (name, prevention_type, route, manufacturer, default_site, dose) "
                            "VALUES (?,?,?,?,?,?)", (name, *f)).lastrowid
        row = dict(c.execute("SELECT * FROM vaccines WHERE id=?", (vid,)).fetchone())
    log.info("VACCINE %s %s", "UPDATED" if data.get("id") else "ADDED", name)
    return jsonify({"ok": True, **row})


@app.get("/api/gtins")
def api_gtins():
    with _lock, db() as c:
        return jsonify({"ok": True, "gtins": [dict(r) for r in c.execute(
            """SELECT g.*, v.name FROM gtins g JOIN vaccines v ON v.id=g.vaccine_id
               ORDER BY v.name COLLATE NOCASE, g.doses_per_scan""")]})


@app.post("/api/gtins")
def api_gtin_save():
    """Body: {gtin, vaccine_id, doses_per_scan, description}"""
    data = body()
    gtin = clean_str(data.get("gtin"), 14)
    if not re.fullmatch(r"\d{14}", gtin):
        raise ApiError(400, "Product code must be 14 digits")
    doses = int(data.get("doses_per_scan") or 1)
    if doses <= 0:
        raise ApiError(400, "Doses per scan must be positive")
    with _lock, db() as c:
        vid = int(data.get("vaccine_id") or 0)
        if not c.execute("SELECT 1 FROM vaccines WHERE id=?", (vid,)).fetchone():
            raise ApiError(404, "Unknown vaccine_id")
        c.execute(
            "INSERT INTO gtins (gtin, vaccine_id, doses_per_scan, description) VALUES (?,?,?,?) "
            "ON CONFLICT(gtin) DO UPDATE SET vaccine_id=excluded.vaccine_id, "
            "doses_per_scan=excluded.doses_per_scan, description=excluded.description",
            (gtin, vid, doses, clean_str(data.get("description"), 60)))
        info = gtin_info(c, gtin)
    log.info("PRODUCT CODE %s -> %s x%d", gtin, info["name"], doses)
    return jsonify({"ok": True, **info})


@app.get("/api/movements")
def api_movements():
    limit = max(1, min(int(request.args.get("limit", 50)), 500))
    with _lock, db() as c:
        return jsonify({"ok": True, "movements": [dict(r) for r in c.execute(
            """SELECT m.id, m.ts, m.kind, m.delta, m.note, l.lot, l.expiry, v.name
               FROM movements m JOIN lots l ON l.id=m.lot_id JOIN vaccines v ON v.id=l.vaccine_id
               ORDER BY m.id DESC LIMIT ?""", (limit,))]})


# --------------------------------------------------------------------------
# Nightly backup (safe copy via SQLite's backup API, keeps the newest N)
# --------------------------------------------------------------------------
def backup_now():
    folder = BASE / BACKUP.get("folder", "backups")
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"vaxstock-{datetime.now().strftime('%Y-%m-%d_%H%M%S')}.sqlite3"
    with _lock:
        src = sqlite3.connect(DB_PATH)
        dst = sqlite3.connect(target)
        with dst:
            src.backup(dst)
        dst.close()
        src.close()
    keep = int(BACKUP.get("keep", 30))
    old = sorted(folder.glob("vaxstock-*.sqlite3"))[:-keep] if keep > 0 else []
    for p in old:
        p.unlink(missing_ok=True)
    copy_to = BACKUP.get("copy_to")
    if copy_to:
        try:
            Path(copy_to).mkdir(parents=True, exist_ok=True)
            shutil.copy2(target, Path(copy_to) / target.name)
        except OSError as e:
            log.warning("BACKUP copy_to failed: %s", e)
    log.info("BACKUP written %s (kept newest %d)", target.name, keep)
    return target


def expiry_report():
    """Write every lot in stock that is expired or expires within expiry_warn_days to the log."""
    limit = (date.today() + timedelta(days=EXPIRY_WARN_DAYS)).isoformat()
    with _lock, db() as c:
        rows = c.execute(
            """SELECT v.name, l.lot, l.expiry, l.qty FROM lots l JOIN vaccines v ON v.id=l.vaccine_id
               WHERE l.qty > 0 AND l.expiry <= ? ORDER BY l.expiry""", (limit,)).fetchall()
    if not rows:
        log.info("EXPIRY CHECK | nothing expires within %d days", EXPIRY_WARN_DAYS)
    for r in rows:
        days = (date.fromisoformat(r["expiry"]) - date.today()).days
        log.warning("EXPIRY %s | %s | lot=%s exp=%s | %d on hand",
                    "EXPIRED" if days < 0 else f"in {days} d", r["name"], r["lot"], r["expiry"], r["qty"])


def daily_loop():
    hour = int(BACKUP.get("hour", 2))
    while True:
        now = datetime.now()
        nxt = now.replace(hour=hour, minute=0, second=0, microsecond=0)
        if nxt <= now:
            nxt += timedelta(days=1)
        time.sleep((nxt - now).total_seconds())
        for job in ([backup_now] if BACKUP.get("enabled", True) else []) + [expiry_report]:
            try:
                job()
            except Exception as e:  # never let a nightly job stop the server
                log.warning("NIGHTLY %s failed: %s", job.__name__, e)


init_db()

if __name__ == "__main__":
    from waitress import serve
    expiry_report()
    threading.Thread(target=daily_loop, daemon=True).start()
    serve(app, host=SERVER.get("bind", "0.0.0.0"), port=int(SERVER.get("port", 8766)))
