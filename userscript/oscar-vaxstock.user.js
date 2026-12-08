// ==UserScript==
// @name         Oscar Vax-Stock (vaccine inventory on Preventions)
// @namespace    vaxstock
// @version      1.25.0
// @description  Click the vaccine on Preventions, scan the syringe: the form fills, saves itself after a short countdown, closes and refreshes Preventions, and one dose is taken out of stock. Vaccines not in inventory are charted without touching stock. No database access, no patient data sent.
// @match        *://*/oscar*/*
// @include      /^https?:\/\/[^\/]+\/oscar[^\/]*\//
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      YOUR-SERVER-IP
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // CONFIG — edit these (and the @connect line above)
  // ---------------------------------------------------------------------------
  const SERVER_URL = 'http://YOUR-SERVER-IP:8766'; // no trailing slash; host must match @connect above
  const API_TOKEN = 'CHANGE_ME';                   // api_token from config.toml

  // Seconds the filled form waits before saving itself after a scan on the
  // Preventions page (Cancel stops it). 0 = never save automatically.
  const AUTO_SAVE_SECONDS = 3;

  // Pages. OSCAR 19 paths shown; adjust after "Vax-Stock: diagnose this page".
  //   Preventions list:   /oscarPrevention/index.jsp?demographic_no=...
  //   Add / edit form:    /oscarPrevention/AddPreventionData.jsp?prevention=Flu&demographic_no=...
  const ADD_PAGE_RE = /AddPreventionData/i;
  // What the form posts to. If Oscar leaves the pop-up open on this page after a
  // Vax-Stock save, the script closes it and refreshes the Preventions page.
  const AFTER_SAVE_RE = /AddPrevention\.do/i;
  const LIST_PAGE_RE = /oscarPrevention\/index|\/prevention(s)?\b/i;
  const ADD_LINK_RE = /AddPreventionData[^'"\s)]*/i;   // how Oscar's "add" links look on the list page

  // How fields on the Add Prevention form are found: first input/select whose name or id
  // matches (OSCAR 19's AddPreventionData.jsp: name, lot, manufacture, route, location, dose).
  // That form has no expiry field, so expiry is only kept on the stock server.
  const FIELD_PATTERNS = {
    lot: /^lot$/i,
    expiry: /^expiryDate$/i,
    manufacturer: /^manufacture$/i,
    route: /^route$/i,
    site: /^location$/i,
    name: /^name$/i,
    dose: /^dose$/i,
  };

  // Default route / dose / site for each Oscar prevention type, filled in as soon as
  // the form opens. Brand name and manufacturer come from the scanned product on the
  // stock server; a barcode the server doesn't know opens a pop-up to enter them.
  // A product's usual site / dose on the Receive page wins over the values here.
  // Keys are Oscar prevention types (case doesn't matter).
  const PRESETS = {
    'DTaP-IPV-Hib': { site: 'Right leg',    route: 'Intramuscular: IM', dose: '0.5' },
    'DTaP-IPV':     { site: 'Left deltoid', route: 'Intramuscular: IM', dose: '0.5' },
    'Tdap':         { site: 'Left deltoid', route: 'Intramuscular: IM', dose: '0.5' },
    'RZV':          { site: 'Left deltoid', route: 'Intramuscular: IM', dose: '0.5' },
    'Pneu-C':       { site: 'Left leg',     route: 'Intramuscular: IM', dose: '0.5' },
    'MMR':          { site: 'Right arm',    route: 'Subcutaneous: SC',  dose: '0.5' },
    'MMRV':         { site: 'Right arm',    route: 'Subcutaneous: SC',  dose: '0.5' },
    'MenC-C':       { site: 'Left leg',     route: 'Intramuscular: IM', dose: '0.5' },
    'Inf':          { site: 'Left deltoid', route: 'Intramuscular: IM', dose: '0.5' },
    'VZ':           { site: 'Right arm',    route: 'Subcutaneous: SC',  dose: '0.5' },
    'Rota':         { site: 'Mouth',        route: 'Oral: PO',          dose: '1.5' }, // Rotarix (Ontario program); RotaTeq is 2 mL
    'Men-C-ACYW':   { site: 'Left deltoid', route: 'Intramuscular: IM', dose: '0.5' },
    'HPV':          { site: 'Left deltoid', route: 'Intramuscular: IM', dose: '0.5' },
    'Td':           { site: 'Left deltoid', route: 'Intramuscular: IM', dose: '0.5' },
    'HAHB':         { site: 'Left deltoid', route: 'Intramuscular: IM', dose: '1.0' },
    'HB':           { site: 'Left deltoid', route: 'Intramuscular: IM', dose: '' },  // dose depends on product/age
    'COVID-19':     { site: 'Left deltoid', route: 'Intramuscular: IM', dose: '' },  // dose varies by product and age
    'RSV':          { site: 'Left deltoid', route: 'Intramuscular: IM', dose: '0.5' },
    'RSVAb':        { site: 'Left thigh',   route: 'Intramuscular: IM', dose: '' },  // infants; 50 or 100 mg by weight
  };
  const presetFor = (type) => {
    const k = Object.keys(PRESETS).find((x) => norm(x) === norm(type));
    return k ? PRESETS[k] : null;
  };
  // Oscar prevention types that are screenings, not immunizations: Vax-Stock stays off these forms.
  const SCREENING_TYPES = ['HPV-CERVIX', 'MAM', 'FOBT', 'AAA', 'COLONOSCOPY', 'BMD', 'Smoking'];
  const SAVE_BUTTON_RE = /^\s*save\b/i;
  // "given" radio values that mean no dose was given from our stock.
  const NOT_GIVEN_VALUES = ['given_ext', 'refused', 'ineligible'];
  const NOT_GIVEN_RE = /refus|inelig|extern|not\s*given|declin/i;   // fallback, by label text

  // Plain-language sites (as typed on the Receive page) -> Oscar's Location option text.
  const SITE_ALIASES = {
    'left deltoid': 'Left deltoid muscle', 'right deltoid': 'Right deltoid muscle',
    'left thigh': 'Left vastus lateralis muscle', 'right thigh': 'Right vastus lateralis muscle',
    'oral': 'Mouth', 'po': 'Mouth', 'intranasal': 'Both nostrils', 'nasal': 'Both nostrils',
  };
  // Used only when a vaccine has no "usual site" set on the Receive page.
  const FALLBACK_SITE = () => GM_getValue('vaxstock_default_site', 'Left deltoid');
  const PENDING_MAX_AGE_MS = 60 * 1000;

  // ---------------------------------------------------------------------------
  // Menu
  // ---------------------------------------------------------------------------
  GM_registerMenuCommand('Vax-Stock: fallback injection site', () => {
    const v = prompt('Site used when a vaccine has no "usual site" on the Receive page (blank = none):', FALLBACK_SITE());
    if (v !== null) GM_setValue('vaxstock_default_site', v.trim());
  });
  GM_registerMenuCommand('Vax-Stock: diagnose this page', () => alert(diagnose()));

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  function api(method, path, body, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method,
        url: SERVER_URL + path,
        headers: { 'Content-Type': 'application/json', 'X-VaxStock-Token': API_TOKEN },
        data: body ? JSON.stringify(body) : undefined,
        timeout: timeoutMs,
        onload: (r) => {
          let data = {};
          try { data = JSON.parse(r.responseText); } catch (_) {}
          if (r.status >= 200 && r.status < 300) resolve(data);
          else reject(Object.assign(new Error(data.error || 'HTTP ' + r.status), { status: r.status, data }));
        },
        onerror: () => reject(new Error('server not reachable')),
        ontimeout: () => reject(new Error('server timed out')),
      });
    });
  }

  function el(tag, attrs = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'style') Object.assign(e.style, v);
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null) e.append(kid.nodeType ? kid : String(kid));
    return e;
  }

  const param = (k) => new URLSearchParams(location.search).get(k) || '';
  const norm = (s) => String(s || '').trim().toLowerCase();
  const isAddPage = () => ADD_PAGE_RE.test(location.pathname);
  const isListPage = () => !isAddPage() && LIST_PAGE_RE.test(location.pathname);

  function fmtDate(iso) {
    return new Date(iso + 'T12:00:00').toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function toast(text, kind = 'ok', ms = 6000) {
    const colors = { ok: ['#e8f6ec', '#15803d'], warn: ['#fff4e0', '#b45309'], err: ['#fde8e8', '#b91c1c'] }[kind];
    const t = el('div', { class: 'vaxstock-toast', style: {
      position: 'fixed', left: '50%', top: '12px', transform: 'translateX(-50%)', zIndex: 2147483647,
      background: colors[0], color: colors[1], border: '1px solid ' + colors[1], borderRadius: '6px',
      padding: '8px 14px', font: '600 14px system-ui, sans-serif', boxShadow: '0 2px 10px rgba(0,0,0,.2)', maxWidth: '80vw',
    } }, text);
    document.body.appendChild(t);
    setTimeout(() => t.remove(), ms);
  }

  // Scanners without the GS separator remap glue a syringe's serial (21) onto its
  // expiry (17) and lot (10): 01<gtin>21<serial>17<yymmdd>10<lot>. Put the separator
  // back after the serial so the server can read it. Scans that already have one,
  // or that don't match this shape, are sent unchanged.
  function fixSeparator(raw) {
    const s = String(raw || '').trim();
    if (/[|\x1d]/.test(s) || s.startsWith('(')) return s;
    const m = /^(\][A-Za-z]\d)?(01\d{14})21(.+)$/.exec(s);
    if (!m) return s;
    const rest = m[3];
    for (let k = 1; k <= Math.min(20, rest.length - 10); k++) {
      const yymmdd = rest.slice(k + 2, k + 8), lot = rest.slice(k + 10);
      const mm = +yymmdd.slice(2, 4), dd = +yymmdd.slice(4, 6);
      if (rest.slice(k, k + 2) === '17' && rest.slice(k + 8, k + 10) === '10' && /^\d{6}$/.test(yymmdd) &&
          mm >= 1 && mm <= 12 && dd <= 31 && lot.length >= 1 && lot.length <= 20) {
        return (m[1] || '') + m[2] + '21' + rest.slice(0, k) + '|' + rest.slice(k);
      }
    }
    return s;
  }

  // ---------------------------------------------------------------------------
  // Stock data
  // ---------------------------------------------------------------------------
  let stock = null;
  async function loadStock() {
    stock = await api('GET', '/api/stock');
    return stock;
  }
  const vaccinesForType = (type) =>
    (stock ? stock.vaccines : []).filter((v) => type && norm(v.prevention_type) === norm(type));

  function runoutText(v) {
    if (v.on_hand === 0) return 'OUT OF STOCK';
    if (v.days_left == null) return 'no use recorded yet';
    const left = v.days_left < 14 ? v.days_left + ' d' : '~' + Math.round(v.days_left / 7) + ' wk';
    return left + ' left · runs out ' + fmtDate(v.runout_date) + (v.estimate_reliable ? '' : ' (early)');
  }

  // ---------------------------------------------------------------------------
  // Stock pop-out panel (Preventions list page)
  // ---------------------------------------------------------------------------
  function buildPanel() {
    const old = document.getElementById('vaxstock-panel');
    if (old) old.remove();
    const body = el('div', { style: { maxHeight: '60vh', overflowY: 'auto', padding: '4px 10px 8px' } });
    const header = el('div', { style: {
      display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer',
      padding: '6px 10px', background: '#1d2330', color: '#fff', borderRadius: '6px 6px 0 0', fontWeight: 600,
    } }, el('span', {}, '💉 Vaccine stock'), el('span', { id: 'vaxstock-alerts' }));
    const hint = el('div', { style: { padding: '4px 10px', fontSize: '12px', color: '#1f6feb', background: '#f3f7ff' } },
      'Scan a syringe to chart it for this patient.');
    const panel = el('div', { id: 'vaxstock-panel', style: {
      position: 'fixed', right: '10px', top: '44px', width: '340px', zIndex: 2147483646, background: '#fff',
      border: '1px solid #cbd2dc', borderRadius: '6px', boxShadow: '0 4px 16px rgba(0,0,0,.18)',
      font: '13px/1.4 system-ui, sans-serif', color: '#1d2330',
    } }, header, hint, body);
    let open = GM_getValue('vaxstock_panel_open', true);
    body.style.display = open ? 'block' : 'none';
    header.addEventListener('click', () => {
      open = !open; body.style.display = open ? 'block' : 'none'; GM_setValue('vaxstock_panel_open', open);
    });
    document.body.appendChild(panel);

    if (!stock) { body.append(el('div', { style: { color: '#b91c1c', padding: '6px 0' } }, 'Stock server not reachable.')); return; }
    let alerts = 0;
    for (const v of stock.vaccines) {
      const flag = v.flag_expired ? '✖ ' : v.flag_expiring ? '! ' : '';
      const red = v.on_hand === 0 || (v.days_left != null && v.days_left <= 14);
      if (flag || red) alerts++;
      body.append(el('div', { style: { borderTop: '1px solid #e3e6eb', padding: '5px 0' } },
        el('div', { style: { display: 'flex', justifyContent: 'space-between', fontWeight: 600 } },
          el('span', {}, el('span', { style: { color: v.flag_expired ? '#b91c1c' : '#b45309' } }, flag), v.name,
            el('span', { style: { color: '#6b7280', fontWeight: 400 } }, ' ' + (v.prevention_type || ''))),
          el('span', {}, String(v.on_hand))),
        el('div', { style: { color: red ? '#b91c1c' : '#6b7280', fontSize: '12px' } }, runoutText(v)),
        v.lots.filter((l) => l.qty > 0).map((l) => el('div', { style: {
          fontSize: '12px', paddingLeft: '10px', color: l.expired ? '#b91c1c' : l.expiring_soon ? '#b45309' : '#374151',
        } }, (l.expired ? '✖ ' : l.expiring_soon ? '! ' : '') + 'Lot ' + l.lot + ' · exp ' + l.expiry + ' · ' + l.qty +
             (l.expired ? ' (EXPIRED)' : l.expiring_soon ? ' (' + l.days_to_expiry + ' d)' : '')))));
    }
    if (!stock.vaccines.length) body.append(el('div', { style: { color: '#6b7280', padding: '6px 0' } }, 'No vaccines in inventory yet.'));
    document.getElementById('vaxstock-alerts').textContent = alerts ? '⚠ ' + alerts : '';
  }

  // ---------------------------------------------------------------------------
  // Preventions list page: scan a syringe -> open, fill and save the right form
  // ---------------------------------------------------------------------------
  // Oscar lists each type once generically and again per product (with snomedId);
  // the generic link is preferred.
  function findAddLink(type) {
    const want = norm(type);
    let withSnomed = null;
    for (const a of document.querySelectorAll('a, [onclick]')) {
      const src = (a.getAttribute('href') || '') + ' ' + (a.getAttribute('onclick') || '');
      const m = ADD_LINK_RE.exec(src);
      if (!m) continue;
      let url;
      try { url = new URL(m[0].replace(/&amp;/g, '&'), location.href); } catch (_) { continue; }
      if (norm(url.searchParams.get('prevention')) !== want || url.searchParams.get('id')) continue;
      if (!url.searchParams.get('snomedId')) return { el: a, url: url.href };
      withSnomed = withSnomed || { el: a, url: url.href };
    }
    return withSnomed;
  }

  async function scanOnList(raw) {
    raw = fixSeparator(raw);
    const demo = param('demographic_no');
    try {
      const r = await api('POST', '/api/parse', { raw, autolink: true });
      const p = r.parsed;
      if (!r.product) { toast('Not in vaccine inventory - click the vaccine on this page (e.g. HAHB), then scan again.', 'warn', 9000); return; }
      const type = r.product.prevention_type;
      if (!type) { toast(`${r.product.name} has no Oscar prevention type set - add it on the Receive page.`, 'err', 9000); return; }
      GM_setValue('vaxstock_pending', JSON.stringify({ raw, ts: Date.now(), demographic_no: demo, prevention: type }));
      const link = findAddLink(type);
      toast(`${r.product.name}${p.lot ? ' lot ' + p.lot : ''} - opening ${type}…`, 'ok', 4000);
      if (link) {
        link.el.click();                                  // Oscar's own link (popup or same window)
      } else {
        const url = new URL(location.href);
        url.pathname = url.pathname.replace(/[^/]*$/, 'AddPreventionData.jsp');
        url.search = '?' + new URLSearchParams({ prevention: type, demographic_no: demo }).toString();
        window.open(url.href, 'addPreventionData', 'width=700,height=760,scrollbars=yes');
      }
    } catch (err) {
      toast('Stock server: ' + err.message, 'err');
    }
  }

  // ---------------------------------------------------------------------------
  // Add Prevention form
  // ---------------------------------------------------------------------------
  function findField(re) {
    const els = [...document.querySelectorAll('input:not([type=hidden]):not([type=radio]):not([type=checkbox]):not([type=button]):not([type=submit]), select, textarea')];
    return els.find((e) => re.test(e.name || '') || re.test(e.id || '')) || null;
  }
  const fields = () => Object.fromEntries(Object.entries(FIELD_PATTERNS).map(([k, re]) => [k, findField(re)]));

  // Pick a <select> option: exact value/text, then the code after a colon
  // ("Intramuscular: IM" for "IM"), then text starting with it, then whole-word match.
  function matchOption(sel, val) {
    const want = norm(val);
    if (!want) return null;
    const opts = [...sel.options].filter((o) => o.value !== '');
    const esc = want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return opts.find((o) => norm(o.value) === want || norm(o.text) === want) ||
           opts.find((o) => norm(o.text.split(':').pop()) === want) ||
           opts.find((o) => norm(o.text).startsWith(want)) ||
           opts.find((o) => new RegExp('\\b' + esc + '\\b').test(norm(o.text))) || null;
  }

  function setVal(e, val) {
    if (!e || val == null || val === '') return false;
    if (e.tagName === 'SELECT') {
      const opt = matchOption(e, val);
      if (!opt) return false;
      e.value = opt.value;
    } else {
      e.value = val;
    }
    e.dispatchEvent(new Event('input', { bubbles: true }));
    e.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  function setOrClear(e, val) {
    if (!e) return;
    if (val) { setVal(e, val); return; }
    e.value = '';
    e.dispatchEvent(new Event('input', { bubbles: true }));
    e.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function saveButtons() {
    return [...document.querySelectorAll('input[type=submit], input[type=button], button')]
      .filter((b) => !b.closest('#vaxstock-bar') && SAVE_BUTTON_RE.test(b.tagName === 'INPUT' ? b.value : b.textContent));
  }

  function notGivenChecked() {
    const given = document.querySelector('input[name=given]:checked');
    if (given) {
      if (NOT_GIVEN_VALUES.includes(given.value)) {
        const label = given.nextSibling && given.nextSibling.textContent ? given.nextSibling.textContent.trim() : given.value;
        return label || given.value;
      }
      return null;                       // "Completed" (given)
    }
    for (const r of document.querySelectorAll('input[type=radio]:checked, input[type=checkbox]:checked')) {
      const label = (r.labels && r.labels[0] ? r.labels[0].textContent : '') + ' ' + r.value + ' ' +
                    (r.nextSibling && r.nextSibling.textContent ? r.nextSibling.textContent : '');
      if (NOT_GIVEN_RE.test(label)) return label.trim();
    }
    return null;
  }

  let lastScan = null;        // { raw, parsed, product } from the most recent scan on this form
  let statusEl = null;
  let siteChosen = false;     // a site button was clicked: don't overwrite it with the usual site
  let notScannedIn = false;   // "Proceed" on a vaccine not in inventory: chart it, don't touch stock
  let wrongType = null;       // { name, type, form } when the scanned vaccine doesn't match this form
  let lotSelect = null;       // the "Vaccine" drop-down on the form
  let stockChoices = [];      // the products behind that drop-down
  let pickedVaccine = null;   // product chosen from the drop-down (its lot is typed or scanned)

  // Keep the drop-down in step with what's on the form (after a scan).
  function syncLotSelect(vaccineId) {
    if (!lotSelect) return;
    lotSelect.value = vaccineId && stockChoices.some((v) => v.id === vaccineId) ? String(vaccineId) : '';
  }

  // A product chosen from the drop-down: fill everything except the lot. Never saves by itself.
  function fillProduct(v) {
    const f = fields();
    const type = param('prevention');
    const preset = presetFor(type) || {};
    lastScan = null;
    notScannedIn = false;
    pickedVaccine = v;
    setVal(f.name, v.name);
    setOrClear(f.manufacturer, v.manufacturer);
    setVal(f.route, v.route || preset.route);
    setOrClear(f.dose, v.dose || preset.dose);
    if (!siteChosen) setSite(v.default_site || preset.site || FALLBACK_SITE());
    const drop = document.getElementById('lotDrop');
    if (drop) drop.value = '-1';
    if (f.lot) { f.lot.style.display = ''; f.lot.value = ''; }
    wrongType = null;                        // a deliberate choice: no "wrong vaccine" check
    const msgs = [`Filled <b>${v.name}</b>. Enter or scan the <b>lot</b>, then press Save.`];
    if (f.dose && !f.dose.value) msgs.push('<b>Enter the dose</b> too.');
    setStatus(msgs.join('<br>'), 'ok');
    document.getElementById('vaxstock-countdown').replaceChildren(
      el('div', { style: { marginTop: '6px', fontWeight: 600, color: '#1f6feb' } },
        'Lot' + (f.dose && !f.dose.value ? ' and dose' : '') + ' needed, then Save.' + (patientLabel() ? ' (' + patientLabel() + ')' : '')));
    if (f.lot) f.lot.focus();
  }

  // Patient name and age/sex as Oscar shows them at the top of the form (TopStatusBar).
  function patientLabel() {
    const td = document.querySelector('.TopStatusBar td');
    return td ? td.textContent.replace(/\s+/g, ' ').trim() : '';
  }

  function setStatus(html, kind) {
    if (!statusEl) return;
    statusEl.innerHTML = html;
    statusEl.style.color = { ok: '#15803d', warn: '#b45309', err: '#b91c1c' }[kind] || '#374151';
  }

  function setSite(text) {
    const f = fields().site;
    return setVal(f, SITE_ALIASES[norm(text)] || text);
  }

  // OSCAR shows a lot dropdown (lotDrop) when it has saved lots; "Other" (-1) reveals the text box.
  function setLot(lotNo) {
    const f = fields();
    const drop = document.getElementById('lotDrop');
    if (drop) {
      const opt = [...drop.options].find((o) => norm(o.value) === norm(lotNo));
      drop.value = opt ? opt.value : '-1';
      if (!opt && f.lot) f.lot.style.display = '';
    }
    setVal(f.lot, lotNo);
  }

  // Fill the form for a vaccine + lot.
  // Returns 'ok' | 'warn' (auto-save) or 'err' | 'nostock' | 'nodose' (a person must act).
  function fillFromLot(vaccine, lot, viaScan) {
    const f = fields();
    notScannedIn = false;                    // a new fill starts clean
    wrongType = null;
    setLot(lot.lot);
    setVal(f.expiry, lot.expiry);
    const preset = presetFor(param('prevention')) || {};
    if (vaccine) {
      // Every product field is set (or cleared) so nothing carries over from a previous pick.
      setOrClear(f.manufacturer, vaccine.manufacturer);
      setVal(f.route, vaccine.route || preset.route);
      setVal(f.name, vaccine.name);
      // Product dose (Receive page) wins, then the slot default; blank if neither (staff enter it).
      setOrClear(f.dose, vaccine.dose || preset.dose);
    } else if (f.dose && !f.dose.value) {
      setVal(f.dose, preset.dose);
    }
    if (!siteChosen) setSite((vaccine && vaccine.default_site) || preset.site || FALLBACK_SITE());

    const type = param('prevention');
    const msgs = [];
    let kind = 'ok';
    if (vaccine && type && norm(vaccine.prevention_type) !== norm(type)) {
      wrongType = { name: vaccine.name, type: vaccine.prevention_type || 'no type set', form: type };
      msgs.push(`⚠ This is <b>${vaccine.name}</b> (${vaccine.prevention_type || 'no prevention type set'}) but this form is for <b>${type}</b>.`);
      kind = 'err';
    }
    if (lot.expired) { msgs.push(`✖ Lot ${lot.lot} EXPIRED ${lot.expiry} - do not give.`); kind = 'err'; }
    else if (lot.expiring_soon) msgs.push(`! Lot ${lot.lot} expires in ${lot.days_to_expiry} days.`);
    if (lot.qty === 0) {
      msgs.push(`⚠ <b>Lot ${lot.lot} is not in vaccine inventory</b> (e.g. patient's own supply). Nothing will be taken from inventory.`);
      if (kind === 'ok') kind = 'nostock';
    } else if (vaccine && vaccine.lots) {
      const older = vaccine.lots.find((l) => l.qty > 0 && !l.expired && l.lot !== lot.lot && l.expiry < lot.expiry);
      if (older) { msgs.push(`Older lot <b>${older.lot}</b> (exp ${older.expiry}, ${older.qty} left) should be used first.`); if (kind === 'ok') kind = 'warn'; }
    }
    // No dose from the product or the type default (e.g. COVID-19, RSVAb, HB): a person must enter it.
    if ((kind === 'ok' || kind === 'warn') && f.dose && !f.dose.value.trim()) {
      msgs.push('<b>Enter the dose</b>, then press Save.');
      kind = 'nodose';
    }
    const site = f.site && f.site.selectedIndex > 0 ? f.site.options[f.site.selectedIndex].text : (f.site ? f.site.value : '');
    msgs.unshift(`${viaScan ? 'Scanned' : 'Filled'}: <b>${vaccine ? vaccine.name : ''}</b> lot ${lot.lot}, exp ${lot.expiry}` +
                 (site ? `, site <b>${site}</b>` : '') + '.');
    setStatus(msgs.join('<br>'), kind);
    return kind;
  }

  function daysFlags(iso) {
    const d = Math.round((new Date(iso + 'T12:00:00') - new Date(new Date().toDateString() + ' 12:00')) / 86400000);
    return { days_to_expiry: d, expired: d < 0, expiring_soon: d >= 0 && d <= (stock ? stock.expiry_warn_days : 60) };
  }

  // Returns the fill result, or 'popup' / 'err'.
  async function handleScan(raw) {
    raw = fixSeparator(raw);
    setStatus('Reading scan…');
    notScannedIn = false;
    wrongType = null;
    try {
      const r = await api('POST', '/api/parse', { raw, autolink: true, prevention: param('prevention') });
      if (!stock || r.auto_linked) await loadStock().catch(() => {});
      const p = r.parsed;
      const vaccine = r.product && stock ? stock.vaccines.find((v) => v.id === r.product.vaccine_id) : null;
      if (!p.lot) {
        if (r.product) {                       // barcode without a lot: fill the product, staff enter the lot
          fillProduct(vaccine || { ...r.product, id: r.product.vaccine_id, lots: [] });
          setStatus(`Scanned <b>${r.product.name}</b> - this barcode has no lot number. Enter the lot, then press Save.`, 'warn');
          return 'manual';
        }
        setStatus('Scan has no lot number: ' + p.warnings.join(' · '), 'err');
        return 'err';
      }
      const inStock = vaccine && vaccine.lots.find((l) => norm(l.lot) === norm(p.lot));
      const lot = inStock || { lot: p.lot, expiry: p.expiry, qty: 0, ...(p.expiry ? daysFlags(p.expiry) : {}) };
      lastScan = { raw, parsed: p, product: r.product };
      if (!r.product) {
        pickedVaccine = null;
        syncLotSelect(null);
        // A barcode the server has never seen (usually the patient's own supply): ask for the details.
        setStatus(`Scanned: lot ${p.lot}${p.expiry ? ', exp ' + p.expiry : ''}.<br>` +
                  `⚠ <b>Not in vaccine inventory</b> - enter the vaccine details in the window.`, 'warn');
        showUnknownPopup(raw, p);
        return 'popup';
      }
      pickedVaccine = null;
      const kind = fillFromLot(vaccine || { ...r.product, lots: [] }, lot, true);
      syncLotSelect(r.product.vaccine_id);
      if (r.auto_linked) {
        statusEl.insertAdjacentHTML('afterbegin',
          `<div style="color:#1f6feb">New barcode recognised by its lot ${p.lot} and linked to <b>${r.auto_linked.vaccine}</b>.</div>`);
      }
      return kind;
    } catch (err) {
      setStatus('Stock server: ' + err.message + '. Fill the form by hand.', 'err');
      return 'err';
    }
  }

  // ---- pop-up for a barcode that isn't on the server ----
  function cloneSelect(src, width) {
    const sel = el('select', { style: { width } });
    if (src) for (const o of src.options) sel.append(el('option', { value: o.value }, o.text));
    if (src) sel.value = src.value;
    return sel;
  }

  function showUnknownPopup(raw, parsed) {
    const old = document.getElementById('vaxstock-popup');
    if (old) old.remove();
    const f = fields();
    const unitSrc = document.getElementById('doseUnit');
    const nameIn = el('input', { placeholder: 'Product name', style: { width: '260px' } });
    const mfrIn = el('input', { placeholder: 'optional', style: { width: '260px' } });
    const lotIn = el('input', { value: parsed.lot || '', style: { width: '160px' } });
    const preset = presetFor(param('prevention')) || {};
    const doseIn = el('input', { value: (f.dose && f.dose.value) || preset.dose || '', style: { width: '70px' } });
    const unitSel = cloneSelect(unitSrc, '80px');
    const siteSel = cloneSelect(f.site, '260px');
    const routeSel = cloneSelect(f.route, '260px');
    if (!siteSel.value && preset.site) setVal(siteSel, SITE_ALIASES[norm(preset.site)] || preset.site);
    if (!routeSel.value && preset.route) setVal(routeSel, preset.route);
    const remember = el('input', { type: 'checkbox', style: { margin: '0 6px 0 0' } });
    const msg = el('div', { style: { color: '#b91c1c', fontWeight: 600, minHeight: '18px', marginTop: '6px' } });
    const expired = parsed.expiry && daysFlags(parsed.expiry).expired;
    const row = (label, ...kids) => el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', margin: '6px 0' } },
      el('span', { style: { width: '110px', fontWeight: 600, fontSize: '13px' } }, label), ...kids);
    const close = () => overlay.remove();
    const saveBtn = el('button', { type: 'button', style: {
      padding: '7px 18px', borderRadius: '4px', border: '0', background: '#1f6feb', color: '#fff', fontWeight: 700, cursor: 'pointer',
    } }, 'Save');
    const cancelBtn = el('button', { type: 'button', style: {
      padding: '7px 14px', borderRadius: '4px', border: '1px solid #cbd2dc', background: '#fff', cursor: 'pointer',
    }, onclick: () => { close(); setStatus('Not saved - vaccine details not entered.', 'warn'); } }, 'Cancel');

    saveBtn.addEventListener('click', async () => {
      msg.textContent = '';
      const name = nameIn.value.trim(), dose = doseIn.value.trim(), lot = lotIn.value.trim();
      for (const [ok, what, elx] of [[name, 'Name', nameIn], [lot, 'Lot', lotIn], [dose, 'Dose', doseIn], [siteSel.value, 'Site', siteSel]]) {
        if (!ok) { msg.textContent = what + ' is required.'; elx.focus(); return; }
      }
      // Into Oscar's form
      setVal(f.name, name);
      if (f.manufacturer) { f.manufacturer.value = mfrIn.value.trim(); }
      setLot(lot);
      setVal(f.dose, dose);
      if (unitSrc) setVal(unitSrc, unitSel.value);
      if (f.site) { f.site.value = siteSel.value; f.site.dispatchEvent(new Event('change', { bubbles: true })); }
      if (f.route) { f.route.value = routeSel.value; f.route.dispatchEvent(new Event('change', { bubbles: true })); }
      // Optionally remember the product on the server (no stock is added).
      if (remember.checked && parsed.gtin) {
        try {
          const type = param('prevention');
          const siteText = siteSel.selectedIndex > 0 ? siteSel.options[siteSel.selectedIndex].text : '';
          const routeText = routeSel.selectedIndex > 0 ? routeSel.options[routeSel.selectedIndex].text : '';
          let vid;
          try {
            vid = (await api('POST', '/api/vaccines', { name, prevention_type: type, route: routeText,
                    manufacturer: mfrIn.value.trim(), default_site: siteText, dose })).id;
          } catch (err) {
            if (err.status !== 409) throw err;
            await loadStock();
            const v = stock.vaccines.find((x) => norm(x.name) === norm(name));
            if (!v) throw err;
            vid = v.id;
          }
          await api('POST', '/api/gtins', { gtin: parsed.gtin, vaccine_id: vid, doses_per_scan: 1,
                                           description: 'remembered (patient-supplied, not stocked)' });
        } catch (err) {
          toast('Couldn\'t remember the product (' + err.message + ') - saving anyway.', 'warn');
        }
      }
      close();
      notScannedIn = true;                       // never touch inventory for this one
      const b = saveButtons()[0];
      if (b) b.click();
    });

    const box = el('div', { style: {
      background: '#fff', borderRadius: '8px', padding: '16px 18px', width: '440px', maxWidth: '92vw',
      boxShadow: '0 10px 40px rgba(0,0,0,.35)', font: '13px system-ui, sans-serif', color: '#1d2330',
    } },
      el('div', { style: { fontSize: '16px', fontWeight: 700, marginBottom: '2px' } }, 'Vaccine not in inventory'),
      el('div', { style: { color: '#6b7280', marginBottom: '8px' } }, (patientLabel() ? 'For ' + patientLabel() + '. ' : '') +
        'Enter the details. Nothing is taken from inventory.'),
      expired ? el('div', { style: { background: '#fde8e8', color: '#b91c1c', padding: '6px 8px', borderRadius: '4px', fontWeight: 700 } },
        `✖ This lot EXPIRED on ${parsed.expiry}.`) : null,
      row('Name *', nameIn),
      row('Manufacturer', mfrIn),
      row('Lot *', lotIn, el('span', { style: { color: '#6b7280' } }, parsed.expiry ? 'exp ' + parsed.expiry : '')),
      row('Dose *', doseIn, unitSel),
      row('Site *', siteSel),
      row('Route', routeSel),
      el('label', { style: { display: 'flex', alignItems: 'center', margin: '10px 0 0', float: 'none', width: 'auto',
        fontWeight: 400, fontSize: '13px' } }, remember,
        'Remember this product for next time (does not add stock)'),
      msg,
      el('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', marginTop: '6px' } }, cancelBtn, saveBtn));
    const overlay = el('div', { id: 'vaxstock-popup', style: {
      position: 'fixed', inset: '0', background: 'rgba(15,23,42,.45)', zIndex: 2147483647,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
    } }, box);
    document.body.appendChild(overlay);
    nameIn.focus();
  }

  function buildHelperBar() {
    const type = param('prevention');
    const vaccines = vaccinesForType(type);
    const totals = el('div', { style: { marginTop: '4px', fontSize: '13px' } });
    for (const v of vaccines) {
      const red = v.on_hand === 0 || (v.days_left != null && v.days_left <= 14);
      totals.append(el('div', { style: { color: red ? '#b91c1c' : '#1d2330' } },
        el('b', {}, `${v.name}: ${v.on_hand} in stock`), ' · ' + runoutText(v)));
    }
    if (type && stock && !vaccines.length) {
      totals.append(el('div', { style: { color: '#b45309', fontSize: '12px' } },
        `No vaccine on the stock server has Oscar type "${type}". Set it on the Receive page so this form can match.`));
    }
    statusEl = el('div', { style: { marginTop: '6px', fontSize: '13px' } },
      'Scan the syringe or vial, or choose the vaccine below, to fill this form.');

    // Drop-down of every product in the system, alphabetical, names only.
    // Choosing one fills its details but leaves the lot empty, to type or scan.
    const choices = el('div', { style: { marginTop: '6px' } });
    stockChoices = (stock ? stock.vaccines : []).slice().sort((a, b) => a.name.localeCompare(b.name));
    if (stockChoices.length) {
      lotSelect = el('select', { style: { maxWidth: '100%', padding: '3px', font: '13px system-ui' } },
        el('option', { value: '' }, '- choose vaccine -'),
        stockChoices.map((v) => el('option', { value: String(v.id) }, v.name)));
      lotSelect.addEventListener('change', () => {
        const v = stockChoices.find((x) => String(x.id) === lotSelect.value);
        if (!v) return;
        cancelCountdown();
        fillProduct(v);
      });
      choices.append(el('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
        el('span', { style: { fontWeight: 600 } }, 'Vaccine:'), lotSelect));
    }
    const bar = el('div', { id: 'vaxstock-bar', style: {
      margin: '8px', padding: '8px 10px', border: '1px solid #9db7e8', borderRadius: '6px', background: '#f3f7ff',
      font: '13px system-ui, sans-serif', color: '#1d2330',
    } }, el('b', {}, '💉 Vax-Stock' + (type ? ' · ' + type : '')), totals, choices, statusEl,
      el('div', { id: 'vaxstock-countdown' }));
    const form = (fields().lot || {}).form || document.querySelector('form');
    if (form && form.parentNode) form.parentNode.insertBefore(bar, form);
    else document.body.prepend(bar);
  }

  // ---- auto-save countdown (only after a scan on the Preventions page) ----
  let countdownTimer = null;
  let countdownStop = null;          // the listener that cancels on typing/clicking
  function removeStopListener() {
    if (!countdownStop) return;
    document.removeEventListener('mousedown', countdownStop, true);
    document.removeEventListener('keydown', countdownStop, true);
    countdownStop = null;
  }
  function cancelCountdown(msg) {
    if (!countdownTimer) return;
    clearInterval(countdownTimer);
    countdownTimer = null;
    removeStopListener();
    document.getElementById('vaxstock-countdown').replaceChildren(
      el('div', { style: { marginTop: '6px', fontWeight: 600, color: '#b45309' } }, msg || 'Auto-save cancelled - press Save when ready.'));
  }
  function startCountdown() {
    const btn = saveButtons()[0];
    if (!btn || AUTO_SAVE_SECONDS <= 0) return;
    let left = AUTO_SAVE_SECONDS;
    const what = (fields().name || {}).value || param('prevention');
    const who = patientLabel();
    const text = (n) => `Saving ${what}${who ? ' for ' + who : ''} in ${n}…`;
    const label = el('span', {}, text(left));
    const box = el('div', { style: {
      marginTop: '8px', padding: '8px 10px', borderRadius: '6px', background: '#1f6feb', color: '#fff',
      display: 'flex', alignItems: 'center', gap: '12px', fontWeight: 600, fontSize: '15px',
    } }, label,
      el('button', { type: 'button', style: { padding: '4px 14px', borderRadius: '4px', border: '0', cursor: 'pointer', fontWeight: 600 },
        onclick: () => cancelCountdown() }, 'Cancel'));
    document.getElementById('vaxstock-countdown').replaceChildren(box);
    // Any typing or click in the form means someone is checking it: stop.
    removeStopListener();
    countdownStop = (e) => { if (!e.target.closest('#vaxstock-bar')) cancelCountdown('Form changed - press Save when ready.'); };
    document.addEventListener('mousedown', countdownStop, true);
    document.addEventListener('keydown', countdownStop, true);
    countdownTimer = setInterval(() => {
      left -= 1;
      if (left > 0) { label.textContent = text(left); return; }
      clearInterval(countdownTimer);
      countdownTimer = null;
      removeStopListener();
      label.textContent = 'Saving…';
      btn.click();
    }, 1000);
  }

  async function takePendingScan() {
    let pending = null;
    try { pending = JSON.parse(GM_getValue('vaxstock_pending', 'null')); } catch (_) {}
    if (!pending) return;
    const fresh = Date.now() - pending.ts < PENDING_MAX_AGE_MS;
    const samePatient = !pending.demographic_no || pending.demographic_no === param('demographic_no');
    const sameType = norm(pending.prevention) === norm(param('prevention'));
    if (!fresh || !samePatient || !sameType || param('id')) return;
    GM_setValue('vaxstock_pending', 'null');               // use it once
    afterScan(await handleScan(pending.raw));
  }

  // After a scan: count down to save unless something needs a person to look.
  function afterScan(kind) {
    if (kind === 'ok' || kind === 'warn') { startCountdown(); return; }
    const cd = document.getElementById('vaxstock-countdown');
    if (kind === 'nostock') {
      const btnStyle = { padding: '6px 12px', borderRadius: '4px', border: '0', background: '#1f6feb',
                         color: '#fff', fontWeight: 600, cursor: 'pointer' };
      const save = () => { const b = saveButtons()[0]; if (b) b.click(); };
      const who = patientLabel();
      cd.replaceChildren(el('div', { style: { marginTop: '8px', display: 'flex', gap: '10px', alignItems: 'center' } },
        el('button', { type: 'button', style: btnStyle, onclick: () => {
          const d = fields().dose;
          if (d && !d.value.trim()) { d.style.outline = '3px solid #f59e0b'; d.focus(); toast('Enter the dose first.', 'warn', 4000); return; }
          notScannedIn = true; save();
        } }, 'Proceed'),
        who ? el('span', { style: { fontWeight: 600 } }, 'for ' + who) : null));
      return;
    }
    if (kind === 'nodose') {
      cd.replaceChildren(el('div', { style: { marginTop: '6px', fontWeight: 600, color: '#b45309' } },
        'No dose on file for this vaccine - enter the dose, then press Save.'));
      const d = fields().dose;
      if (d) { d.style.outline = '3px solid #f59e0b'; d.focus(); }
      return;
    }
    if (kind === 'manual') {
      cd.replaceChildren(el('div', { style: { marginTop: '6px', fontWeight: 600, color: '#b45309' } },
        'Enter the lot, then press Save.' + (patientLabel() ? ' (' + patientLabel() + ')' : '')));
      const lotF = fields().lot;
      if (lotF) lotF.focus();
      return;
    }
    if (kind === 'err') {
      document.getElementById('vaxstock-countdown').replaceChildren(
        el('div', { style: { marginTop: '6px', fontWeight: 600, color: '#b91c1c' } }, 'Not saved automatically - check the warning above.'));
    }
  }

  // ---- subtract one dose on save ----
  let saveHandled = false;
  async function subtractDose() {
    const f = fields();
    const lot = (f.lot && f.lot.value || '').trim();
    if (param('id')) return { skipped: 'editing an existing entry' };
    if (notScannedIn) return { skipped: 'not in vaccine inventory' };
    const ng = notGivenChecked();
    if (ng) return { skipped: 'marked "' + ng.slice(0, 40) + '"' };
    if (!lot) return { skipped: 'no lot number on the form' };
    let body;
    if (lastScan && lastScan.product && norm(lastScan.parsed.lot) === norm(lot)) {
      body = { raw: lastScan.raw };
    } else {
      body = { lot };
      const vs = vaccinesForType(param('prevention'));
      if (pickedVaccine) body.vaccine_id = pickedVaccine.id;
      else if (vs.length === 1) body.vaccine_id = vs[0].id;
    }
    return api('POST', '/api/use', body, 3000);
  }

  async function beforeSave() {
    if (window.opener) GM_setValue('vaxstock_after_save', Date.now());
    try {
      const r = await subtractDose();
      if (r.skipped) { if (!/editing/.test(r.skipped)) toast('Vax-Stock: no dose subtracted (' + r.skipped + ').', 'warn'); return; }
      toast(`Vax-Stock: ${r.vaccine} lot ${r.lot} → ${r.qty} left` +
            (r.older_lot ? `. Older lot ${r.older_lot.lot} (exp ${r.older_lot.expiry}) is still in stock.` : '.'),
            r.older_lot ? 'warn' : 'ok');
    } catch (err) {
      if (err.status === 404 || err.status === 409) {
        // The lot isn't in inventory (or shows 0): same as "Proceed" - chart it, nothing subtracted.
        toast('Not in vaccine inventory - nothing taken from inventory.', 'warn');
      } else {
        alert('Vax-Stock: the dose was NOT subtracted from inventory.\n\n' + err.message +
              '\n\nThe prevention will still be saved. Correct the count on the Vax-Stock Receive page.');
      }
    }
  }

  // Expiry of the lot on the form: from the last scan, or from inventory.
  function formLotExpiry() {
    const lot = norm((fields().lot || {}).value);
    if (!lot) return null;
    if (lastScan && norm(lastScan.parsed.lot) === lot && lastScan.parsed.expiry) return lastScan.parsed.expiry;
    for (const v of (stock ? stock.vaccines : [])) {
      const l = v.lots.find((x) => norm(x.lot) === lot);
      if (l) return l.expiry;
    }
    return null;
  }

  // A firm stop before saving an expired lot ("Completed" only; refused/ineligible are fine).
  function doseOk() {
    if (param('id') || notGivenChecked()) return true;
    const d = fields().dose;
    if (!d || d.value.trim()) return true;
    return confirm('No dose entered.\n\nSave this immunization without a dose?');
  }

  function typeOk() {
    if (!wrongType || param('id') || notGivenChecked()) return true;
    return confirm(`WRONG VACCINE FOR THIS FORM?\n\nThe scanned vaccine is ${wrongType.name} (${wrongType.type}),` +
                   ` but this form is for ${wrongType.form}.\n\nSave anyway?`);
  }

  function expiredOk() {
    if (param('id') || notGivenChecked()) return true;
    const exp = formLotExpiry();
    if (!exp || !daysFlags(exp).expired) return true;
    return confirm(`EXPIRED VACCINE\n\nLot ${fields().lot.value} expired on ${exp}.\n\nSave this immunization anyway?`);
  }

  function hookSave() {
    for (const b of saveButtons()) {
      b.addEventListener('click', async (e) => {
        if (saveHandled) return;               // second pass: let Oscar's own handler run
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!typeOk()) { cancelCountdown('Not saved - wrong vaccine for this form.'); return; }
        if (!expiredOk()) { cancelCountdown('Not saved - expired lot.'); return; }
        if (!doseOk()) { cancelCountdown('Not saved - enter the dose.'); return; }
        saveHandled = true;
        await beforeSave();
        b.click();                             // Oscar's validation and save, unchanged
      }, true);
    }
    document.addEventListener('submit', async (e) => {
      if (saveHandled) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!typeOk() || !expiredOk() || !doseOk()) return;
      saveHandled = true;
      await beforeSave();
      const b = saveButtons()[0];
      if (b) b.click(); else e.target.submit();
    }, true);
  }

  // ---------------------------------------------------------------------------
  // Barcode scanner: a burst of very fast keystrokes ending in Enter that looks
  // like a GS1 code. The burst is removed from whatever field had focus.
  // ---------------------------------------------------------------------------
  function hookScanner(onScan) {
    let buf = '', last = 0, gaps = [], startEl = null, startVal = null;
    const reset = () => { buf = ''; gaps = []; startEl = null; startVal = null; };
    document.addEventListener('keydown', (e) => {
      const now = performance.now();
      if (e.key === 'Enter') {
        const avg = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : 999;
        if (buf.length >= 16 && avg < 40 && /^(\][a-zA-Z]\d|\(01\)|01\d{14})/.test(buf)) {
          e.preventDefault();
          e.stopImmediatePropagation();
          if (startEl && startVal !== null) startEl.value = startVal;
          const raw = buf;
          reset();
          onScan(raw);
          return;
        }
        reset();
        return;
      }
      if (e.key.length !== 1 || e.ctrlKey || e.altKey || e.metaKey) return;
      if (buf && now - last > 80) reset();
      if (!buf) {
        startEl = document.activeElement;
        startVal = startEl && 'value' in startEl ? startEl.value : null;
      } else gaps.push(now - last);
      buf += e.key;
      last = now;
    }, true);
  }

  // ---------------------------------------------------------------------------
  // Diagnostics
  // ---------------------------------------------------------------------------
  function diagnose() {
    const f = fields();
    const desc = (e) => e ? `${e.tagName.toLowerCase()} name="${e.name}" id="${e.id}" value="${e.value}"` : 'NOT FOUND';
    const radios = [...document.querySelectorAll('input[type=radio], input[type=checkbox]')]
      .map((r) => `${r.name}=${r.value}${r.checked ? ' (checked)' : ''}`).slice(0, 12);
    const addLinks = [...document.querySelectorAll('a, [onclick]')]
      .map((a) => ADD_LINK_RE.exec((a.getAttribute('href') || '') + ' ' + (a.getAttribute('onclick') || '')))
      .filter(Boolean).map((m) => m[0]).slice(0, 6);
    return [
      'Vax-Stock diagnostics (v' + GM_info.script.version + ')',
      '',
      'Page path: ' + location.pathname,
      'Add Prevention page? ' + (isAddPage() ? 'YES' : 'no') + '   Preventions list? ' + (isListPage() ? 'YES' : 'no') +
        (isAddPage() ? '   Vaccine form? ' + (isVaccineForm() ? 'YES' : 'no (Vax-Stock off)') : ''),
      'Prevention type (URL): ' + (param('prevention') || '(none)') + (param('id') ? '   editing id=' + param('id') : ''),
      'demographic_no (URL): ' + (param('demographic_no') || '(none)'),
      'Server: ' + SERVER_URL + ' - ' + (stock ? 'connected, ' + stock.vaccines.length + ' vaccines' : 'NOT connected'),
      'Matching vaccines on server: ' + (vaccinesForType(param('prevention')).map((v) => v.name).join(', ') || '(none)'),
      'Add links found on this page: ' + (addLinks.join('  ') || '(none)'),
      '',
      'Fields:',
      ...Object.keys(FIELD_PATTERNS).map((k) => '  ' + k + ': ' + desc(f[k])),
      'Save buttons: ' + (saveButtons().map((b) => b.value || b.textContent.trim()).join(' | ') || 'NONE FOUND'),
      'Radios/checkboxes: ' + (radios.join(', ') || '(none)'),
      'All inputs: ' + [...document.querySelectorAll('input, select, textarea')]
        .filter((e) => e.type !== 'hidden').map((e) => e.name || e.id).filter(Boolean).slice(0, 40).join(', '),
    ].join('\n');
  }

  // ---------------------------------------------------------------------------
  // Start
  // ---------------------------------------------------------------------------
  // Is this Add Prevention form an immunization? Screenings never; known vaccine types
  // (script defaults or a product's type on the server) always; anything else only if
  // the form has the vaccine fields (DIN, Lot, Route).
  function isVaccineForm() {
    const type = norm(param('prevention'));
    if (!type) return false;
    if (SCREENING_TYPES.some((t) => norm(t) === type)) return false;
    if (presetFor(type)) return true;
    if (stock && stock.vaccines.some((v) => norm(v.prevention_type) === type)) return true;
    const f = fields();
    return !!(f.lot && f.route && document.getElementById('din'));
  }

  // The pop-up after a save: refresh the Preventions page underneath and close.
  function closeAfterSave() {
    const t = +GM_getValue('vaxstock_after_save', 0);
    if (!t || Date.now() - t > 30000 || isAddPage() || !window.opener || !AFTER_SAVE_RE.test(location.pathname)) return false;
    GM_setValue('vaxstock_after_save', 0);
    try { window.opener.location.reload(); } catch (_) {}
    window.close();
    return true;
  }

  async function start() {
    if (closeAfterSave()) return;
    if (!isAddPage() && !isListPage()) return;
    if (isListPage()) GM_setValue('vaxstock_after_save', 0);   // never let a stale flag close Preventions
    try { await loadStock(); } catch (_) { stock = null; }
    if (isListPage()) {
      buildPanel();
      hookScanner(scanOnList);
      return;
    }
    if (!isVaccineForm()) return;          // screening forms (FOBT, MAM, HPV-CERVIX...): leave alone
    buildHelperBar();                       // fields stay blank until a scan or a choice from stock
    hookScanner(async (raw) => { cancelCountdown('New scan'); afterScan(await handleScan(raw)); });
    hookSave();
    takePendingScan();
  }

  start();
})();
