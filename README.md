# Vax-Stock: shared vaccine inventory for OSCAR EMR

Scan a box of vaccines in once and every office PC sees the stock: each vaccine's
lots, expiry dates, doses on hand, and an estimated run-out date based on how fast
doses are being given. Lots expiring within 60 days are flagged **!**.

- Runs on the office network, set up the same way as RoomFlow (Flask + Waitress,
  `config.toml`, a shared token, systemd service).
- No Oscar database access. No patient information is sent or stored.
- Reads the GS1 DataMatrix on Canadian vaccine boxes and syringes (product code, lot, expiry).

```
Receive page (any office PC)            Vax-Stock server                Oscar Preventions (userscript, next)
scan a box ──► +8 doses, lot, expiry ──► vaccines / lots / log  ◄──── save a vaccine ──► -1 dose
                                         run-out estimate        ────► stock pop-out with ! flags
```

## What's in this package

| File | Goes on | Purpose |
|---|---|---|
| `server/app.py` | server | the inventory server (Flask + Waitress) |
| `server/receive.html` | server | the Receive & Inventory page, shown at `http://SERVER:8766/` |
| `server/requirements.txt` | server | Python packages |
| `server/config.example.toml` | server | copy to `config.toml` and edit |
| `server/vaxstock.service` | server | runs it at boot and restarts it if it stops (systemd) |
| `userscript/oscar-vaxstock.user.js` | every office PC that gives vaccines | Tampermonkey script for Oscar Preventions |

---

## 1. Server setup (Ubuntu / Debian)

Any always-on Linux machine on the office network works, including the same machine
as RoomFlow. Python 3.8 or newer is required (`python3 --version`).

### Install

Put the `server/` files in one folder, e.g. `/home/youruser/vaxstock/server`, then:

```bash
cd /home/youruser/vaxstock/server
sudo apt install python3-venv           # if "python3 -m venv" says it's missing
python3 -m venv ../venv
../venv/bin/pip install -r requirements.txt
cp config.example.toml config.toml
nano config.toml
```

In `config.toml`:

- `api_token`: a long random string, generated with
  `python3 -c "import secrets; print(secrets.token_urlsafe(32))"`.
  Use a different one from RoomFlow's.
- `allowed_networks`: for an office-only server, set your office LAN, e.g.
  `["192.168.1.0/24"]`. Only PCs on that network can open the page or use the API.
- `port`: defaults to **8766**, so it can run beside RoomFlow (8765).

### Quick test (two terminals)

Terminal 1, from the `server` folder:
```bash
../venv/bin/python app.py       # prints "Serving on http://0.0.0.0:8766" and waits
```
Terminal 2:
```bash
curl http://localhost:8766/health          # → {"ok":true}
```
Press Ctrl+C in terminal 1 when done.

### Run it as a service (starts at boot, restarts if it stops)

Edit three lines in `vaxstock.service` to match your user and folder:
```ini
User=youruser
WorkingDirectory=/home/youruser/vaxstock/server
ExecStart=/home/youruser/vaxstock/venv/bin/python app.py
```
Then:
```bash
sudo cp vaxstock.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now vaxstock
systemctl status vaxstock                   # should say "active (running)"
```

### Day-to-day commands

```bash
systemctl status vaxstock                   # running?
journalctl -u vaxstock -f                   # live log (Ctrl+C to exit)
sudo systemctl restart vaxstock             # after editing config.toml or app.py
```

The log shows every stock change with its lot and expiry date. It doesn't record who made the change:
```
RECEIVE Shingrix | lot=AB123 exp=2027-12-31 | +8 -> 16 on hand
USE Shingrix | lot=AB123 exp=2027-12-31 | -1 -> 15 on hand
WASTE Shingrix | lot=AB123 exp=2027-12-31 | -1 -> 14 on hand
ZERO OUT Shingrix | 1 lots, 14 doses, 0 product codes
REJECTED (wrong token) ...            → token on that PC ≠ api_token in config.toml
REJECTED (address not allowed) ...    → that PC isn't in allowed_networks
```

At startup and every night (with the backup), it also lists every lot in stock that is
expired or expires within `expiry_warn_days`:
```
EXPIRY EXPIRED | Flu | lot=OLD9 exp=2026-11-10 | 2 on hand
EXPIRY in 20 d | Shingrix | lot=SOON1 exp=2026-12-03 | 3 on hand
```
To see the current list at any time: `journalctl -u vaxstock | grep EXPIRY | tail`, or
restart the service.

### Firewall

If `ufw` is on: `sudo ufw allow from 192.168.1.0/24 to any port 8766 proto tcp`
(use your office network).

### Backups

Every night at 02:00 the server writes a safe copy of the database to `server/backups/`
and keeps the newest 30. Set `copy_to` under `[backup]` to also copy each one to a NAS
or synced folder. To restore: stop the service, copy a backup over `vaxstock.sqlite3`,
start the service.

---

## 2. The Receive & Inventory page

Open `http://SERVER-IP:8766/` on any office PC (bookmark it). The first time on each PC,
paste the **token** (`api_token` from `config.toml`) into the top bar. That browser remembers it.

### Receiving stock

1. Click into the scan box and scan a box or a single syringe.
2. **Known product code:** the page shows the vaccine, lot, expiry and doses. Press
   **Enter** to add it. If you scanned several identical boxes, change "Packs scanned" first.
   Tick *"Add known products straight away"* to add each scan with no confirm step.
3. **New product code:** a linking form appears. Pick the vaccine (or **➕ New
   vaccine…**), enter **doses per scan** (e.g. 8 for a box of 8, 1 for a syringe), and press
   **Link and add to stock**. From then on that code is recognised.

How a scan finds its place: the product code says which vaccine it is and how many
doses one scan adds. The lot and expiry come from the same barcode. If that lot already
exists the doses are added to it, otherwise a new lot line is created. A box and a single
syringe of the same vaccine have different codes, and each is linked once.

No barcode? Use **Add stock by hand** (vaccine, lot, expiry, doses).

### Inventory

* Grouped by vaccine, oldest expiry first. **!** = expires within 60 days;
  **✖** = expired (not counted in "On hand").
* **Use rate** is doses per week, averaged over the time the vaccine has been tracked
  (at least 7 days, at most the last 90). **Runs out** = doses on hand ÷ that rate,
  shown as time left and a date. It turns orange at 30 days and red at 14, and is marked *(early)*
  until there are 2 weeks and 3 doses of history. It lags in flu season, so compare it with "Used (30 d)".
* Per lot: **Use 1**, **Waste…** (broken, dropped, discarded), **Set count…** (match
  what's physically in the fridge, once a month is a good habit).

### Vaccines & product codes

* **Add vaccine**: name, Oscar prevention type, route, manufacturer, **usual site**, **dose** (optional).
  Oscar type, route and usual site are drop-downs (your Oscar types; Oscar's own route and location lists),
  so they always match the Oscar form. Only name, manufacturer and dose are typed. To add an Oscar type, edit
  the `TYPES` list near the top of the script in receive.html. For route and site,
  "(slot default)" uses the userscript's default for that vaccine type.
  Optionally scan a box into the product code field and set doses per scan.
* Each vaccine's name, Oscar type, route, manufacturer, usual site and dose can be edited in the
  list and saved. **Dose** is per product (e.g. FluMist 0.2, Rotarix 1.5) and is filled into the Oscar
  form when that product is scanned; leave it blank to use the default for its type. The usual site is filled into the Oscar form automatically. If it's blank,
  the script uses its fallback site (Tampermonkey → *Vax-Stock: fallback injection site*).
* Each product code's **doses per scan** can be changed and saved.
* **Moving a barcode to another product:** each product code has a *Belongs to* drop-down. Pick the right product
  and press **Save** (it asks to confirm). Future scans of that barcode go to the new product; stock already
  received under the old product stays there, so correct it with **Set count…** if needed.
* **Zero out…** sets every lot to 0 so you can scan stock in fresh. The vaccine, its
  product codes and usage history stay, so the run-out estimate carries on.
* **Delete vaccine…** removes it from the list completely: lots, history and product codes.
* Both ask you to type the vaccine name exactly, and both are logged.

### Scanner setup

Vaccine codes are printed white-on-black, so set the Datalogic **2D Normal/Inverse
Symbol Control** to *Normal and Inverse*. Remap the GS separator character to `|`.

---

## 3. Oscar userscript (every PC where vaccines are charted)

1. Install **Tampermonkey**. In Chrome or Edge: `chrome://extensions` → Tampermonkey →
   **Details** → turn on **Allow User Scripts**.
2. Tampermonkey → **Create a new script**, paste `oscar-vaxstock.user.js`, and edit:
   ```js
   // @connect      192.168.1.50                       (your server's IP)
   const SERVER_URL = 'http://192.168.1.50:8766';
   const API_TOKEN  = 'same value as api_token in config.toml';
   ```
   Press Ctrl+S. If Tampermonkey asks to allow connecting to the server, choose **Always allow**.

### What it does

**Everyday use: click the vaccine, scan the syringe.**
1. On the patient's Preventions page, click the vaccine (e.g. *Flu*, *Pneu-C*). Oscar's form opens blank.
2. Scan the syringe. The lot fills in, and the product name and manufacturer come from the stock server.
3. **"Saving Prevnar 20 for Smith, Jane F 72 years in 3… [Cancel]"**: the form saves, one dose comes out of stock, the pop-up closes and the
   Preventions page refreshes.

**No dose:** if neither the product (Receive page) nor the type default has a dose (COVID-19, RSVAb, HB),
the form doesn't save itself; it highlights Dose and asks for it. Proceed won't continue without a dose, and a
manual Save asks "Save without a dose?".

**Wrong vaccine for the form** (e.g. a Prevnar scanned on the HPV form): never auto-saved, and pressing Save
asks "Wrong vaccine for this form? Save anyway?".

**Expired lots:** never auto-saved, and pressing Save asks "EXPIRED VACCINE, save anyway?" (Cancel leaves
the form open and unsaved).

Clicking or typing in the form, or **Cancel**, stops the auto-save. It never
auto-saves with an expired lot or the wrong vaccine for the form. `AUTO_SAVE_SECONDS` at the top of the
script sets the wait (`0` = off).

**First syringe from a box you've received:** a box and the syringes inside it have different product
codes but the same lot number. When a new syringe code is scanned and its lot is already in stock under
one vaccine of this form's type, the server links it to that vaccine by itself, with nothing to answer.

**Vaccines not in inventory** (usually a patient's own supply; staff always load clinic stock on the
Receive page, and the Oscar form never adds stock):
* **A barcode the server has never seen** opens a **Vaccine not in inventory** window: Name (required),
  Manufacturer, Lot (from the scan), Dose + unit, Site and Route (pre-filled from the slot's defaults).
  **Save** fills Oscar's form and saves it without touching inventory. Ticking *Remember this product for next
  time* saves the product (not stock) on the server, so the next scan of that barcode fills everything in.
  **Cancel** leaves the form unsaved.
* **A known product whose lot isn't in stock** shows "Not in vaccine inventory" with everything filled and a
  **Proceed** button, which saves without touching inventory.

**Also:**
* **Scanning on the Preventions page** opens the right vaccine form for any product the server knows (its Oscar
  type), whether or not it's in stock. A barcode with no lot in it still opens the right form with the product
  filled; staff type the lot. A barcode the server has never seen can't be placed: click the vaccine, then scan.
* The Preventions page shows a **💉 Vaccine stock** panel (doses, run-out, lots with **!**/**✖** expiry flags).
  Scanning a syringe there, without clicking a vaccine first, opens the matching form and does the same.
* **Clicking a vaccine without scanning leaves the form blank.** A **Vaccine** drop-down lists every product in
  the system by name, alphabetically. Choosing one fills name, manufacturer, route, dose and site, and **leaves the
  lot empty** to type or scan. On Save, if that lot is in stock for that product one dose is taken off; if not (a
  new batch not scanned in yet, a patient's own supply) it saves with "Not in vaccine inventory" and nothing is
  taken off. Nothing saves by itself without a scan. A product chosen here is taken as deliberate: no
  "wrong vaccine for this form" check (scans still get that check).
* The form shows the total in stock for that vaccine.
* Site used: the vaccine's usual site on the Receive page → the `PRESETS` site. Change it in Oscar's
  Location list if it's different.

No dose is taken for Refused, Ineligible or Completed externally, when editing an existing entry, or with
no lot number. If the server can't be reached or the lot was never received, you get a warning and the
prevention **still saves**.

Vax-Stock only acts on **immunization** forms. Screening forms (HPV-CERVIX, MAM, FOBT, AAA, COLONOSCOPY, BMD,
Smoking; the `SCREENING_TYPES` list at the top of the script) are left completely alone. A type not in the
script's defaults or on the server is treated as a vaccine only if its form has the DIN, Lot and Route fields.

Turn off Lightning Autofill on the Oscar prevention pages so the two don't fill the same fields.

### Matching vaccines to Oscar

The script matches on the **Oscar prevention type** set for each vaccine on the Receive page.
It must be spelled exactly as Oscar shows it in the Add Prevention form's address
(`...AddPreventionData.jsp?prevention=Flu`). New vaccines need no script change: add the
vaccine and its prevention type on the Receive page and every PC picks it up.
Oscar decides which vaccines are due (the Ontario schedule); this script only fills the form and
keeps the count.

### Checking it

Tampermonkey icon → **Vax-Stock: diagnose this page** on the Add Prevention form shows which
fields, Save buttons and radio options the script found. If something says NOT FOUND, send
that output (or the page source) so the field patterns at the top of the script can be adjusted.

---

## API (used by the page and the Oscar userscript)

Every call needs header `X-VaxStock-Token`. Bodies are JSON. Errors return `{"ok": false, "error": "..."}`.

| Method & path | Body | Notes |
|---|---|---|
| `GET /health` | - | No token needed. |
| `GET /api/stock` | - | Per vaccine: `on_hand`, `rate_per_week`, `days_left`, `runout_date`, `estimate_reliable`, expiry flags, lots. `?all=1` includes empty lots. |
| `POST /api/parse` | `{raw, autolink?, prevention?}` | Parses a scan; returns fields and the linked product (or `null`). With `autolink`, an unknown code whose lot is in stock under exactly one vaccine (of that prevention type) is linked to it automatically (`auto_linked`). |
| `POST /api/receive` | `{raw, count?}` · `{raw, doses}` · `{vaccine_id, lot, expiry, doses}` | Adds stock. |
| `POST /api/use` | `{raw}` · `{lot, gtin?/vaccine_id?}` · `{lot_id}`, `qty?` | Subtracts (default 1). 404 if the lot is unknown, 409 if it would go below 0. Returns `older_lot` if a sooner-expiring lot is in stock. |
| `POST /api/adjust` | `{lot or lot_id, kind, delta or qty, note?}` | `kind` = `waste`, `return`, `adjust` (signed delta) or `count` (absolute `qty`). |
| `POST /api/purge` | `{vaccine_id, mode, confirm}` | `mode` = `zero` or `all`; `confirm` = exact vaccine name. |
| `GET/POST /api/vaccines` | `{id?, name, prevention_type, route, manufacturer, default_site, dose}` | List / create / update. |
| `GET/POST /api/gtins` | `{gtin, vaccine_id, doses_per_scan, description}` | Product-code links. |
| `GET /api/movements?limit=50` | - | Recent activity. |

## Troubleshooting

| Symptom | Check |
|---|---|
| Page says "Wrong token" | Token in the top bar ≠ `api_token` in `config.toml` |
| Page says "not in allowed_networks" / won't open | That PC's IP isn't covered by `allowed_networks` |
| Page won't load at all | `systemctl status vaxstock`; firewall allows 8766 from the office network? |
| Scan does nothing | Scanner inverse setting on? Scan into Notepad to check it reads |
| "No field separator found" warning | GS separator not remapped to `|`; the lot may be wrong |
| `ModuleNotFoundError: tomllib` | Older Python: `../venv/bin/pip install -r requirements.txt` (installs `tomli`) |
