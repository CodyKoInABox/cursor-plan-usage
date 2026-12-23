import { fmtResetCountdown, parseCycleEndMs } from '../billing';
import { fmtUsd, onDemandView } from '../onDemand';
import { cycleProgressPct, projectCyclePct } from '../projection';

(function () {
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');

  let lastData;
  // Settings replaces the usage DOM. Usage messages keep updating lastData only.
  let page = 'usage';
  let lastKind = 'loading';
  let lastError;
  /** Last string copied into the polite status region, so repeats stay quiet. */
  let lastStatus = '';
  let settingsEpoch = 0;
  let writeSeq = 0;
  /** Last value posted for a field, so an unchanged blur does not write. */
  let committed = {};
  /** In-flight writes, so a late error cannot clobber a newer edit. */
  let pendingWrites = {};

  function esc(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtPercent(n) {
    const v = typeof n === 'number' && Number.isFinite(n) ? n : 0;
    return `${Math.round(v * 10) / 10}%`;
  }

  function parseWhen(value) {
    if (value == null || value === '') return null;
    try {
      let d;
      if (typeof value === 'number') {
        d = new Date(value < 1e12 ? value * 1000 : value);
      } else {
        const s = String(value).trim();
        // API often sends epoch ms/sec as a numeric string — Date("1786…") is Invalid
        if (/^\d+$/.test(s)) {
          const n = Number(s);
          d = new Date(n < 1e12 ? n * 1000 : n);
        } else {
          d = new Date(s);
        }
      }
      return Number.isNaN(d.getTime()) ? null : d;
    } catch {
      return null;
    }
  }

  function fmtWhen(value) {
    const d = parseWhen(value);
    if (!d) return value == null || value === '' ? '' : String(value);
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  }

  function clampPct(n) {
    if (typeof n !== 'number' || !Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(100, n));
  }

  /**
   * Native progress already maps to progressbar. The explicit role and values
   * keep the name, now, min, and max together when the bar is styled away.
   */
  function meterHtml(barClass, value, label) {
    const now = clampPct(value);
    return (
      `<progress class="bar bar-${esc(barClass)}" max="100" value="${now}" ` +
      `role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${now}" ` +
      `aria-label="${esc(label)}">${esc(fmtPercent(now))}</progress>`
    );
  }

  /**
   * Burn-rate line from the last hour (src/burnRate.ts). It is an estimate:
   * the rate can change quickly, so the copy says so.
   */
  function renderBurn(b) {
    if (!b || typeof b.ratePerHour !== 'number') return '';
    const rate = `+${Math.round(b.ratePerHour * 10) / 10}%/h`;
    const when = b.afterReset
      ? "won't reach 100% before reset at this rate"
      : `100% around ${fmtWhen(b.limitAtMs)}`;
    return (
      `<p class="projection projection-burn" tabindex="0" ` +
      `data-tip="Estimate from the last hour of usage. Bursty use makes it wrong.">` +
      `Estimate: ${esc(rate)} · ${esc(when)}` +
      `</p>`
    );
  }

  function renderUsageSection(title, subtitle, used, barClass, cyclePct, burn) {
    // Sidebar shows the projection from 1% of the cycle; budget alerts wait for 5%.
    const projected = projectCyclePct(used, cyclePct, 1);
    const projClamp = projected != null ? clampPct(projected) : null;
    const over = projected != null && projected >= 100;
    const projHtml =
      projected != null
        ? `<p class="projection${over ? ' projection-over' : ''}" tabindex="0" data-tip="Estimation based on current usage and cycle progress">` +
          `~${esc(fmtPercent(projected))} by cycle end` +
          `</p>`
        : '';
    const burnHtml = renderBurn(burn);
    const meterLabel =
      projected != null
        ? `${title}: ${fmtPercent(used)} used, ~${fmtPercent(projected)} projected`
        : `${title}: ${fmtPercent(used)} used`;
    const meter = meterHtml(barClass, used, meterLabel);
    // The ghost is decorative. The progress element keeps the accessible name
    // so the meter stays a progressbar instead of one flattened image.
    const barHtml =
      projClamp != null
        ? `<div class="bar-stack">` +
          `<div class="bar-ghost bar-ghost-${esc(barClass)}" style="width:${projClamp}%" aria-hidden="true"></div>` +
          meter +
          `</div>`
        : meter;

    return (
      `<section class="section">` +
      `<div class="section-head">` +
      `<h2 class="section-title">${esc(title)}</h2>` +
      `<span class="percent">${esc(fmtPercent(used))} used</span>` +
      `</div>` +
      `<p class="subtitle">${esc(subtitle)}</p>` +
      barHtml +
      projHtml +
      burnHtml +
      `</section>`
    );
  }

  const ONDEMAND_TIP =
    'Spend beyond your plan, capped by the on-demand limit set in Cursor (Grok Build).';

  /**
   * On-demand meter between Other Models and the windows. Shows the cap and the
   * spend against it; without a cap it shows spend only, and when off it says so.
   */
  function renderOnDemand(od) {
    if (!od) return '';
    const v = onDemandView(od);
    const bar =
      v.barPct != null
        ? meterHtml('ondemand', v.barPct, `On-demand: ${v.headline}`)
        : '';
    return (
      `<hr class="divider" />` +
      `<section class="section section-on-demand">` +
      `<div class="section-head">` +
      `<h2 class="section-title" title="${esc(ONDEMAND_TIP)}">On-demand</h2>` +
      `<span class="percent${v.mode === 'disabled' ? ' ondemand-off' : ''}">${esc(v.headline)}</span>` +
      `</div>` +
      `<p class="subtitle${v.atLimit ? ' projection-over' : ''}">${esc(v.subtitle)}</p>` +
      bar +
      `</section>`
    );
  }

  function fmtDeltaPct(n) {
    const v = typeof n === 'number' && Number.isFinite(n) ? n : 0;
    const rounded = Math.round(v * 10) / 10;
    return `+${rounded}%`;
  }

  /** Relative age of a timestamp, e.g. "just now" / "4m ago" / "2h ago". */
  function fmtRelative(value) {
    const d = parseWhen(value);
    if (!d) return '';
    const diffMs = Date.now() - d.getTime();
    if (diffMs < 45000) return 'just now';
    const mins = Math.round(diffMs / 60000);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.round(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    return fmtWhen(value);
  }

  /** "in 42m" / "in 3h 5m" / "in 2d" until a Unix-ms expiry, or "expired". */
  function fmtExpiresIn(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
    const mins = Math.round((ms - Date.now()) / 60000);
    if (mins <= 0) return 'expired';
    if (mins < 60) return `in ${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `in ${hours}h ${mins % 60}m`;
    return `in ${Math.floor(hours / 24)}d`;
  }

  /** "resets in 3d 4h" / "resets in 42m" / "reset pending", or '' if unknown. */
  function fmtResetIn(value) {
    return fmtResetCountdown(parseCycleEndMs(value), Date.now()) ?? '';
  }

  /** Footer row: where the session token came from, decrypted or not, and its expiry. */
  function renderToken(t) {
    if (!t) return '';
    const parts = [t.source === 'secret' ? 'Session token override' : 'Cursor (Grok Build) local DB'];
    if (t.sealed) parts.push('decrypted');
    const exp = fmtExpiresIn(t.expiresAt);
    if (exp) parts.push(`expires ${exp}`);
    return (
      `<div class="meta meta-stack meta-token">` +
      `<span class="meta-label">Session token</span>` +
      `<span class="meta-value">${esc(parts.join(' · '))}</span>` +
      `</div>`
    );
  }

  /** `{ text, tip }` for a window's "since" line, or null when unknown. */
  function sinceInfo(w, kind) {
    if (!w || !w.since) return null;
    try {
      const d = new Date(w.since);
      if (Number.isNaN(d.getTime())) return null;
      const mins = Math.max(0, Math.round((Date.now() - d.getTime()) / 60000));
      const clock = {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      };

      if (kind === 'hour') {
        if (w.outdated) {
          return {
            text: 'outdated sample',
            tip: 'Sampling paused while Cursor (Grok Build) was closed or unfocused, so this covers more than the last hour.',
          };
        }
        if (w.partial) {
          return {
            text: mins < 60 ? `since ${mins}m ago` : 'since session start',
          };
        }
        return { text: 'rolling 1h' };
      }

      if (kind === 'session' || kind === 'custom') {
        const now = new Date();
        const sameDay =
          d.getFullYear() === now.getFullYear() &&
          d.getMonth() === now.getMonth() &&
          d.getDate() === now.getDate();
        if (sameDay) {
          return { text: `since ${d.toLocaleTimeString(undefined, clock)}` };
        }
        return {
          text: `since ${d.toLocaleString(undefined, {
            month: 'short',
            day: 'numeric',
            ...clock,
          })}`,
        };
      }

      return null;
    } catch {
      return null;
    }
  }

  function renderWindowRow(label, w, kind) {
    if (!w) return '';
    const since = sinceInfo(w, kind);
    const sinceHtml = since
      ? `<span class="window-since"${since.tip ? ` title="${esc(since.tip)}"` : ''}>${esc(since.text)}</span>`
      : '';
    return (
      `<div class="window-row">` +
      `<div class="window-label-col">` +
      `<span class="window-label">${esc(label)}</span>` +
      sinceHtml +
      `</div>` +
      `<div class="window-stats">` +
      `<span class="window-stat window-stat-cm">CM ${esc(fmtDeltaPct(w.autoPercentDelta))}</span>` +
      `<span class="window-stat window-stat-om">OM ${esc(fmtDeltaPct(w.apiPercentDelta))}</span>` +
      `</div>` +
      `</div>`
    );
  }

  function renderUsageSoFar(w) {
    if (!w) return '';
    const since = sinceInfo(w, 'custom');
    return (
      `<hr class="divider" />` +
      `<section class="section section-usage-so-far">` +
      `<div class="section-head">` +
      `<h2 class="section-title">Usage so far</h2>` +
      `<button class="btn-reset" id="btn-reset-usage-so-far" type="button">Reset</button>` +
      `</div>` +
      (since
        ? `<p class="subtitle usage-so-far-since">${esc(since.text)}</p>`
        : '') +
      `<div class="window-stats window-stats-block">` +
      `<span class="window-stat window-stat-cm">CM ${esc(fmtDeltaPct(w.autoPercentDelta))}</span>` +
      `<span class="window-stat window-stat-om">OM ${esc(fmtDeltaPct(w.apiPercentDelta))}</span>` +
      `</div>` +
      `</section>`
    );
  }

  function sinceLastCommitSubtitle(w, git) {
    const tip =
      'Plan usage since your working tree went dirty at this HEAD. Not attributed to specific files.';
    if (git && (git.branch || git.dirtyFiles)) {
      const parts = [];
      if (git.branch) parts.push(String(git.branch));
      if (git.dirtyFiles) {
        const n = git.dirtyFiles;
        parts.push(`${n} file${n === 1 ? '' : 's'}`);
      }
      return { text: parts.join(' · '), tip };
    }
    const since = sinceInfo(w, 'custom');
    return since ? { text: since.text, tip } : { text: '', tip };
  }

  function renderSinceLastCommit(w, git) {
    if (!w) return '';
    const sub = sinceLastCommitSubtitle(w, git);
    return (
      `<hr class="divider" />` +
      `<section class="section section-since-last-commit">` +
      `<div class="section-head">` +
      `<h2 class="section-title" title="${esc(sub.tip)}">Since last commit</h2>` +
      `</div>` +
      (sub.text
        ? `<p class="subtitle usage-so-far-since" title="${esc(sub.tip)}">${esc(sub.text)}</p>`
        : '') +
      `<div class="window-stats window-stats-block">` +
      `<span class="window-stat window-stat-cm">CM ${esc(fmtDeltaPct(w.autoPercentDelta))}</span>` +
      `<span class="window-stat window-stat-om">OM ${esc(fmtDeltaPct(w.apiPercentDelta))}</span>` +
      `</div>` +
      `</section>`
    );
  }

  function thisBranchSubtitle(w, git) {
    const tip =
      'Plan usage while this branch was checked out (since we first saw it). Not attributed to commits or files.';
    const since = sinceInfo(w, 'custom');
    const parts = [];
    if (git && git.branch) parts.push(String(git.branch));
    if (since && since.text) parts.push(since.text);
    return { text: parts.join(' · '), tip };
  }

  function renderThisBranch(w, git) {
    if (!w) return '';
    const sub = thisBranchSubtitle(w, git);
    return (
      `<hr class="divider" />` +
      `<section class="section section-this-branch">` +
      `<div class="section-head">` +
      `<h2 class="section-title" title="${esc(sub.tip)}">This branch</h2>` +
      `</div>` +
      (sub.text
        ? `<p class="subtitle usage-so-far-since" title="${esc(sub.tip)}">${esc(sub.text)}</p>`
        : '') +
      `<div class="window-stats window-stats-block">` +
      `<span class="window-stat window-stat-cm">CM ${esc(fmtDeltaPct(w.autoPercentDelta))}</span>` +
      `<span class="window-stat window-stat-om">OM ${esc(fmtDeltaPct(w.apiPercentDelta))}</span>` +
      `</div>` +
      `</section>`
    );
  }

  function statusNode() {
    let el = document.getElementById('live-status');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'live-status';
    el.className = 'live-status';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    el.setAttribute('aria-atomic', 'true');
    document.body.insertBefore(el, document.body.firstChild);
    return el;
  }

  /** Page-level loading and errors only. Unchanged text is not written again. */
  function announceStatus(text) {
    const next = text || '';
    if (next === lastStatus) return;
    lastStatus = next;
    const el = statusNode();
    el.textContent = next;
    el.dataset.rev = String((Number(el.dataset.rev) || 0) + 1);
  }

  function rememberStatus() {
    const el = document.getElementById('live-status');
    if (el) lastStatus = el.textContent || '';
  }

  function errorStatus(info) {
    const parts = [];
    if (info && info.title) parts.push(String(info.title));
    parts.push(info && info.message ? String(info.message) : 'Unknown error');
    if (info && info.hint) parts.push(String(info.hint));
    return parts.join('. ');
  }

  function renderLoading() {
    app.innerHTML =
      '<div class="page-bar">' +
      gearButton() +
      '</div>' +
      '<div class="state state-loading">Loading plan usage…</div>';
    announceStatus('Loading plan usage…');
    bindGear();
  }

  /** `info` is an ErrorInfo: { kind, title, message, hint? }. */
  function renderError(info) {
    const title = info.title ? `<div class="state-error-title">${esc(info.title)}</div>` : '';
    const detail = esc(info.message || 'Unknown error');
    const hint = info.hint ? `<div class="state-error-hint">${esc(info.hint)}</div>` : '';
    app.innerHTML =
      '<div class="page-bar">' +
      gearButton() +
      '</div>' +
      '<div class="state state-error" data-kind="' + esc(info.kind || 'unknown') + '">' +
      title +
      `<div>${detail}</div>` +
      hint +
      '</div>' +
      '<div class="actions"><button class="primary" id="btn-refresh" type="button">Refresh</button></div>';
    announceStatus(errorStatus(info));
    bindRefresh();
    bindGear();
  }

  function planTitle(name) {
    const raw = String(name || 'Pro').trim() || 'Pro';
    const withPlan = /\bplan\b/i.test(raw) ? raw : `${raw} Plan`;
    if (/\busage\b/i.test(withPlan)) return withPlan;
    return `${withPlan} usage`;
  }

  function renderIncludedSpend(spent, limit) {
    if (typeof spent !== 'number' || !Number.isFinite(spent)) return '';
    if (typeof limit !== 'number' || !Number.isFinite(limit)) return '';
    return `<p class="plan-included">${esc(`${fmtUsd(spent)} / ${fmtUsd(limit)} included`)}</p>`;
  }

  function renderUsage(data) {
    const auto = clampPct(data.autoPercentUsed);
    const api = clampPct(data.apiPercentUsed);
    const plan = esc(planTitle(data.planName));
    const cyclePct = cycleProgressPct(
      parseCycleEndMs(data.billingCycleStart),
      parseCycleEndMs(data.billingCycleEnd),
      Date.now()
    );
    const cycleBar =
      cyclePct != null
        ? `<div class="cycle-progress">` +
          `<div class="cycle-progress-head">` +
          `<span class="cycle-progress-label">Cycle progress</span>` +
          `<span class="cycle-progress-pct">${esc(fmtPercent(cyclePct))}</span>` +
          `</div>` +
          meterHtml('cycle', cyclePct, 'Billing cycle progress') +
          `</div>`
        : '';
    const resetText = fmtResetIn(data.billingCycleEnd);
    const resetHtml = resetText
      ? ` <span class="meta-countdown" id="reset-countdown">· ${esc(resetText)}</span>`
      : '';
    const cycle = data.billingCycleEnd
      ? `<div class="meta meta-stack"><span class="meta-label">Billing cycle ends</span><span class="meta-value">${esc(fmtWhen(data.billingCycleEnd))}${resetHtml}</span>${cycleBar}</div>`
      : '';
    const refreshed = data.refreshedAt
      ? `<div class="meta meta-stack meta-refreshed"><span class="meta-label">Last refreshed</span><span class="meta-value" id="refreshed-value" title="${esc(fmtWhen(data.refreshedAt))}">${esc(fmtRelative(data.refreshedAt))}</span></div>`
      : '';

    const usageSoFar = renderUsageSoFar(data.usageSoFar);
    const sinceLastCommit = renderSinceLastCommit(
      data.sinceLastCommit,
      data.git
    );
    const thisBranch = renderThisBranch(data.thisBranch, data.git);

    const windows =
      data.lastHour || data.session
        ? `<hr class="divider" />` +
          `<section class="section section-windows">` +
          `<div class="section-head">` +
          `<h2 class="section-title">Recent usage</h2>` +
          `</div>` +
          `<div class="windows">` +
          renderWindowRow('Last hour', data.lastHour, 'hour') +
          renderWindowRow('IDE session', data.session, 'session') +
          `</div>` +
          `</section>`
        : '';

    const token = renderToken(data.tokenInfo);
    const included = renderIncludedSpend(
      data.includedSpendCents,
      data.includedLimitCents
    );
    const heading = included
      ? `<div class="header-main"><h1 id="page-title">${plan}</h1>${included}</div>`
      : `<h1 id="page-title">${plan}</h1>`;

    app.innerHTML =
      `<div class="header header-row">` +
      heading +
      gearButton() +
      `</div>` +
      `<hr class="divider" />` +
      renderUsageSection(
        'Cursor Models',
        "Auto mode and Cursor's models",
        auto,
        'cursor',
        cyclePct,
        data.burn && data.burn.auto
      ) +
      `<hr class="divider" />` +
      renderUsageSection(
        'Other Models',
        'Third-party API models',
        api,
        'other',
        cyclePct,
        data.burn && data.burn.api
      ) +
      renderOnDemand(data.onDemand) +
      usageSoFar +
      sinceLastCommit +
      thisBranch +
      windows +
      `<hr class="divider" />` +
      `<div class="footer">` +
      cycle +
      refreshed +
      token +
      `</div>` +
      renderHistory(data.history);
    announceStatus('');
    bindResetUsageSoFar();
    bindHistory();
    bindGear();
  }

  /** Remembers the History toggle across re-renders (renderUsage rewrites the DOM). */
  let historyOpen = false;

  function bindHistory() {
    const el = document.getElementById('history');
    if (!el) return;
    el.addEventListener('toggle', () => {
      historyOpen = el.open;
    });
  }

  /** Day-of-month without a leading zero, from a YYYY-MM-DD key. */
  function shortDay(key) {
    return String(Number(String(key).slice(8, 10)));
  }

  /**
   * Inline SVG: one CM and one OM bar per day, scaled to the busiest day
   * (floor 5% so small usage does not fill the chart). Gaps are a small tick.
   */
  function historySvg(days) {
    const W = 280;
    const H = 84;
    const barTop = 4;
    const barBottom = H - 14;
    const barSpan = barBottom - barTop;
    const slot = W / days.length;
    const barW = Math.max(2, slot * 0.36);
    const max = Math.max(
      5,
      ...days.map((d) => Math.max(typeof d.cm === 'number' ? d.cm : 0, typeof d.om === 'number' ? d.om : 0))
    );
    let svg = '';
    days.forEach((d, i) => {
      const cx = i * slot + slot / 2;
      const label = shortDay(d.day);
      if (typeof d.cm !== 'number' || typeof d.om !== 'number') {
        svg +=
          `<g><title>${esc(label)}: no data</title>` +
          `<rect class="history-gap" x="${cx - 1}" y="${barBottom - 1}" width="2" height="2"/></g>`;
      } else {
        const hc = (d.cm / max) * barSpan;
        const ho = (d.om / max) * barSpan;
        svg +=
          `<g><title>${esc(label)}: CM ${esc(fmtDeltaPct(d.cm))} · OM ${esc(fmtDeltaPct(d.om))}</title>` +
          `<rect class="history-bar-cm" x="${cx - barW}" y="${barBottom - hc}" width="${barW}" height="${hc}"/>` +
          `<rect class="history-bar-om" x="${cx}" y="${barBottom - ho}" width="${barW}" height="${ho}"/></g>`;
      }
      if (i % 2 === 1 || i === days.length - 1) {
        svg += `<text class="history-axis" x="${cx}" y="${H - 2}" text-anchor="middle">${esc(label)}</text>`;
      }
    });
    return `<svg class="history-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Daily usage, last ${days.length} days">${svg}</svg>`;
  }

  /**
   * Collapsed by default so the top of the panel stays the spend summary.
   * Each day is the gain over the previous recorded day in the same cycle.
   */
  function renderHistory(days) {
    if (!Array.isArray(days) || days.length === 0) return '';
    const hasAny = days.some((d) => typeof d.cm === 'number' || typeof d.om === 'number');
    const body = hasAny
      ? `<p class="subtitle history-note">Daily gain: <span class="window-stat window-stat-cm">Cursor Models</span> <span class="window-stat window-stat-om">Other Models</span></p>` +
        historySvg(days) +
        `<p class="subtitle history-note">Gaps: no previous day recorded in that cycle.</p>`
      : `<p class="subtitle history-note">History fills in as days pass while Cursor (Grok Build) is running.</p>`;
    return (
      `<details class="history" id="history"${historyOpen ? ' open' : ''}>` +
      `<summary>History (last ${days.length} days)</summary>` +
      body +
      `</details>`
    );
  }

  function bindRefresh() {
    const btn = document.getElementById('btn-refresh');
    if (!btn) return;
    btn.addEventListener('click', () => {
      btn.disabled = true;
      vscode.postMessage({ type: 'refresh' });
    });
  }

  function bindResetUsageSoFar() {
    const btn = document.getElementById('btn-reset-usage-so-far');
    if (!btn) return;
    btn.addEventListener('click', () => {
      btn.disabled = true;
      vscode.postMessage({ type: 'resetUsageSoFar' });
    });
  }

  const GEAR_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">' +
    '<path fill="currentColor" fill-rule="evenodd" d="M8 1.2 10 3.2 12.8 3.2 12.8 6 14.8 8 12.8 10 12.8 12.8 10 12.8 8 14.8 6 12.8 3.2 12.8 3.2 10 1.2 8 3.2 6 3.2 3.2 6 3.2ZM8 6a2 2 0 1 0 0 4a2 2 0 1 0 0 -4Z"/>' +
    '</svg>';

  const SETTING_FIELDS = [
    {
      key: 'pollIntervalSeconds',
      label: 'Poll interval',
      kind: 'number',
      desc: 'Idle poll while Cursor (Grok Build) is focused, in seconds. 0 = adaptive (30s after AI activity, then 3 min). Other values wait at least 12 seconds. Maximum 2147483.',
    },
    {
      key: 'refreshOnAiActivity',
      label: 'Refresh on AI activity',
      kind: 'bool',
      desc: "Refresh when Cursor (Grok Build)'s local AI tracking DB updates.",
    },
    {
      key: 'statusBarMode',
      label: 'Status bar',
      kind: 'mode',
      desc: 'Cycle totals, or a delta for usage so far, since last commit, or this branch.',
    },
    {
      key: 'alerts',
      label: 'Alerts',
      kind: 'bool',
      desc: 'Warn when usage crosses a threshold, and 24h before the session token expires.',
    },
    {
      key: 'alertThresholds',
      label: 'Alert thresholds',
      kind: 'text',
      desc: 'Whole numbers from 1 to 100, separated by commas. Empty turns threshold alerts off.',
    },
    {
      key: 'monthlyBudgetPercent',
      label: 'Monthly budget',
      kind: 'number',
      desc: 'Percent of the plan. Warns once per cycle when the projection passes it. 0 = off.',
    },
    {
      key: 'debug',
      label: 'Debug',
      kind: 'bool',
      desc: 'Write diagnostics to the Plan Usage output channel. Tokens are never logged.',
    },
  ];

  const MODE_OPTIONS = [
    ['absolute', 'Cycle total'],
    ['usageSoFar', 'Usage so far'],
    ['sinceLastCommit', 'Since last commit'],
    ['thisBranch', 'This branch'],
  ];

  function gearButton() {
    return (
      '<button type="button" class="icon-btn" id="btn-settings" title="Settings" aria-label="Settings">' +
      GEAR_SVG +
      '</button>'
    );
  }

  function backButton() {
    return (
      '<button type="button" class="btn-back" id="btn-back" title="Back to plan usage" aria-label="Back to plan usage">Back</button>'
    );
  }

  function bindGear() {
    const btn = document.getElementById('btn-settings');
    if (!btn) return;
    btn.addEventListener('click', () => {
      openSettings();
    });
  }

  function bindBack() {
    const btn = document.getElementById('btn-back');
    if (!btn) return;
    btn.addEventListener('click', () => {
      closeSettings();
    });
  }

  function focusPageTitle() {
    const heading = document.getElementById('page-title');
    if (heading) heading.focus();
  }

  function openSettings() {
    page = 'settings';
    const requestId = ++settingsEpoch;
    if (!document.getElementById('settings-form')) {
      renderSettingsLoading();
    }
    vscode.postMessage({ type: 'requestSettings', requestId });
  }

  function closeSettings() {
    if (page !== 'settings') return;
    page = 'usage';
    settingsEpoch += 1;
    if (lastKind === 'error' && lastError) renderError(lastError);
    else if (lastKind === 'usage' && lastData) renderUsage(lastData);
    else renderLoading();
    const gear = document.getElementById('btn-settings');
    if (gear) gear.focus();
  }

  function renderSettingsLoading() {
    app.innerHTML =
      '<div class="header header-row">' +
      '<h1 id="page-title" tabindex="-1">Settings</h1>' +
      backButton() +
      '</div>' +
      '<p class="subtitle" id="settings-loading">Loading settings…</p>';
    announceStatus('Loading settings…');
    bindBack();
    focusPageTitle();
  }

  function displayValue(settings, field) {
    const value = settings[field.key];
    if (field.kind === 'text') {
      return Array.isArray(value) ? value.map((part) => String(part)).join(', ') : '';
    }
    if (field.kind === 'number') {
      return typeof value === 'number' && Number.isFinite(value) ? String(value) : '';
    }
    return typeof value === 'string' ? value : '';
  }

  function fieldHtml(settings, field) {
    const id = 'set-' + field.key;
    const descId = 'desc-' + field.key;
    const errId = 'err-' + field.key;
    const described = descId + ' ' + errId;
    const label = esc(field.label);
    const desc = esc(field.desc);
    const error =
      '<p class="setting-error" id="' + errId + '" role="status" aria-live="polite" hidden></p>';
    if (field.kind === 'bool') {
      const checked = settings[field.key] === true ? ' checked' : '';
      return (
        '<div class="setting">' +
        '<div class="setting-check">' +
        '<input type="checkbox" id="' + id + '" name="' + field.key + '" data-key="' + field.key + '"' +
        checked +
        ' aria-describedby="' + described + '">' +
        '<label for="' + id + '" class="setting-label">' + label + '</label>' +
        '</div>' +
        '<p class="subtitle" id="' + descId + '">' + desc + '</p>' +
        error +
        '</div>'
      );
    }
    if (field.kind === 'mode') {
      let options = '';
      for (const opt of MODE_OPTIONS) {
        const selected = settings.statusBarMode === opt[0] ? ' selected' : '';
        options += '<option value="' + opt[0] + '"' + selected + '>' + esc(opt[1]) + '</option>';
      }
      return (
        '<div class="setting">' +
        '<label for="' + id + '" class="setting-label">' + label + '</label>' +
        '<select id="' + id + '" name="' + field.key + '" data-key="' + field.key + '" aria-describedby="' + described + '">' +
        options +
        '</select>' +
        '<p class="subtitle" id="' + descId + '">' + desc + '</p>' +
        error +
        '</div>'
      );
    }
    const inputMode = field.kind === 'number' ? 'decimal' : 'text';
    return (
      '<div class="setting">' +
      '<label for="' + id + '" class="setting-label">' + label + '</label>' +
      '<input type="text" id="' + id + '" name="' + field.key + '" data-key="' + field.key + '" value="' +
      esc(displayValue(settings, field)) +
      '" inputmode="' + inputMode + '" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="done" aria-describedby="' +
      described +
      '">' +
      '<p class="subtitle" id="' + descId + '">' + desc + '</p>' +
      error +
      '</div>'
    );
  }

  function renderSettings(settings) {
    pendingWrites = {};
    const safe = settings && typeof settings === 'object' ? settings : {};
    let fields = '';
    for (const field of SETTING_FIELDS) {
      fields += fieldHtml(safe, field);
    }
    app.innerHTML =
      '<div class="header header-row">' +
      '<h1 id="page-title" tabindex="-1">Settings</h1>' +
      backButton() +
      '</div>' +
      '<p class="subtitle">Changes save to your user settings.</p>' +
      '<form id="settings-form" class="settings-form" autocomplete="off" aria-labelledby="page-title">' +
      fields +
      '<hr class="divider" />' +
      '<div class="setting" role="group" aria-labelledby="session-token-label">' +
      '<span class="setting-label" id="session-token-label">Session token</span>' +
      '<p class="subtitle" id="desc-token">Optional override in Secret Storage. Otherwise the token comes from Cursor (Grok Build)\'s local DB.</p>' +
      '<div class="actions">' +
      '<button type="button" id="btn-set-token" aria-describedby="desc-token">Set token</button>' +
      '<button type="button" id="btn-clear-token" aria-describedby="desc-token">Clear token</button>' +
      '</div>' +
      '<p class="setting-error" id="err-session-token" role="status" aria-live="polite" hidden></p>' +
      '</div>' +
      '</form>';
    announceStatus('');
    bindSettingsForm();
    focusPageTitle();
  }

  function bindSettingsForm() {
    const form = document.getElementById('settings-form');
    if (!form) return;
    for (const el of form.querySelectorAll('[data-key]')) {
      committed[el.getAttribute('data-key')] = JSON.stringify(
        el.type === 'checkbox' ? el.checked : el.value
      );
    }
    form.addEventListener('change', (event) => {
      commitField(event.target);
    });
    // blur does not bubble. focusout does, and it still runs when change does not
    // (a failed save leaves the text in place, so the next blur is not a change).
    form.addEventListener('focusout', (event) => {
      commitField(event.target);
    });
    form.addEventListener('input', (event) => {
      const target = event.target;
      if (!target || !target.getAttribute) return;
      clearFieldError(target.getAttribute('data-key'));
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      commitField(document.activeElement);
    });
    const setToken = document.getElementById('btn-set-token');
    const clearToken = document.getElementById('btn-clear-token');
    if (setToken) {
      setToken.addEventListener('click', () => {
        clearSessionTokenError();
        vscode.postMessage({ type: 'setSessionToken' });
      });
    }
    if (clearToken) {
      clearToken.addEventListener('click', () => {
        clearSessionTokenError();
        vscode.postMessage({ type: 'clearSessionToken' });
      });
    }
    bindBack();
  }

  function commitField(el) {
    if (!el || !el.getAttribute) return;
    const key = el.getAttribute('data-key');
    if (!key) return;
    const value = el.type === 'checkbox' ? el.checked : el.value;
    const sig = JSON.stringify(value);
    if (committed[key] === sig) return;
    const prev = committed[key];
    committed[key] = sig;
    const requestId = ++writeSeq;
    pendingWrites[key] = { requestId, prev };
    vscode.postMessage({ type: 'updateSetting', requestId, key, value });
  }

  function clearFieldError(key) {
    if (!key) return;
    const el = document.getElementById('set-' + key);
    const err = document.getElementById('err-' + key);
    if (el) el.removeAttribute('aria-invalid');
    if (err && !err.hidden) {
      err.textContent = '';
      err.hidden = true;
    }
  }

  function showStatus(el, message) {
    if (!el || (!el.hidden && el.textContent === message)) return;
    el.textContent = message;
    el.hidden = false;
  }

  function showSessionTokenError(message) {
    const err = document.getElementById('err-session-token');
    const text =
      typeof message === 'string' && message.trim()
        ? message
        : 'Could not clear the session token.';
    showStatus(err, text);
  }

  function clearSessionTokenError() {
    const err = document.getElementById('err-session-token');
    if (!err || err.hidden) return;
    err.textContent = '';
    err.hidden = true;
  }

  function canonicalInput(key, value, el) {
    if (el.type === 'checkbox') return value === true;
    if (key === 'alertThresholds' && Array.isArray(value)) return value.join(', ');
    return value == null ? '' : String(value);
  }

  function onSettingSaved(msg) {
    if (page !== 'settings' || !msg || typeof msg.key !== 'string') return;
    const pending = pendingWrites[msg.key];
    if (!pending || msg.requestId !== pending.requestId) return;
    const el = document.getElementById('set-' + msg.key);
    delete pendingWrites[msg.key];
    clearFieldError(msg.key);
    if (!el) return;
    const current = el.type === 'checkbox' ? el.checked : el.value;
    if (JSON.stringify(current) !== committed[msg.key]) return;
    const next = canonicalInput(msg.key, msg.value, el);
    if (el.type === 'checkbox') el.checked = next;
    else el.value = next;
    committed[msg.key] = JSON.stringify(el.type === 'checkbox' ? el.checked : el.value);
  }

  function onSettingError(msg) {
    if (page !== 'settings' || !msg) return;
    const key = typeof msg.key === 'string' ? msg.key : '';
    if (!key) {
      if (typeof msg.requestId === 'number') return;
      showSessionTokenError(msg.message);
      return;
    }
    const pending = pendingWrites[key];
    if (pending && msg.requestId !== pending.requestId) return;
    if (!pending && typeof msg.requestId === 'number') return;
    if (pending) {
      committed[key] = pending.prev;
      delete pendingWrites[key];
    }
    const el = document.getElementById('set-' + key);
    const err = document.getElementById('err-' + key);
    if (el) el.setAttribute('aria-invalid', 'true');
    showStatus(
      err,
      typeof msg.message === 'string' && msg.message
        ? msg.message
        : 'Could not save this setting.'
    );
  }

  function applyRefreshedAt(value) {
    if (!lastData || typeof value !== 'string' || !value) return;
    lastData.refreshedAt = value;
    const refreshed = document.getElementById('refreshed-value');
    if (!refreshed) return;
    refreshed.textContent = fmtRelative(value);
    refreshed.title = fmtWhen(value);
  }

  /** Keeps the "Last refreshed" age and the reset countdown honest between refreshes. */
  setInterval(() => {
    const refreshed = document.getElementById('refreshed-value');
    if (refreshed && lastData && lastData.refreshedAt) {
      refreshed.textContent = fmtRelative(lastData.refreshedAt);
    }
    const reset = document.getElementById('reset-countdown');
    if (reset && lastData) {
      reset.textContent = `· ${fmtResetIn(lastData.billingCycleEnd)}`;
    }
  }, 30000);

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'loading') {
      lastKind = 'loading';
      if (page !== 'settings') renderLoading();
    } else if (msg.type === 'error') {
      lastKind = 'error';
      lastError = msg.error || { message: 'Unknown error' };
      if (page !== 'settings') renderError(lastError);
    } else if (msg.type === 'usageData') {
      lastKind = 'usage';
      lastData = msg.data || {};
      if (page !== 'settings') renderUsage(lastData);
    } else if (msg.type === 'openSettings') {
      openSettings();
    } else if (msg.type === 'settingsData') {
      if (page !== 'settings' || msg.requestId !== settingsEpoch) return;
      renderSettings(msg.settings || {});
    } else if (msg.type === 'settingSaved') {
      onSettingSaved(msg);
    } else if (msg.type === 'settingError') {
      onSettingError(msg);
    } else if (msg.type === 'refreshDone') {
      const btn = document.getElementById('btn-refresh');
      if (btn) btn.disabled = false;
    } else if (msg.type === 'refreshedAt') {
      applyRefreshedAt(msg.refreshedAt);
    }
  });

  rememberStatus();
  renderLoading();
  vscode.postMessage({ type: 'ready' });
})();
