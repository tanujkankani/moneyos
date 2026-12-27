// MoneyOS — Supabase Client & Shared Helpers
(function () {
  'use strict';

  const cfg = window.MONEYOS_CONFIG || {};
  if (!cfg.SUPABASE_URL || !cfg.SUPABASE_PUBLISHABLE_KEY) {
    console.error('MoneyOS: Missing SUPABASE_URL or SUPABASE_PUBLISHABLE_KEY in js/config.js');
  }

  // Initialize Supabase v2 client from CDN global
  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_PUBLISHABLE_KEY, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      storageKey: 'moneyos-auth-token'
    }
  });

  const inrFormatter = new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
    minimumFractionDigits: 0
  });

  const inrFullFormatter = new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
    minimumFractionDigits: 2
  });

  /**
   * Format a number as Indian Rupees (₹) using en-IN grouping.
   * Example: 125000 -> ₹1,25,000
   */
  function formatINR(value, forceDecimals = false) {
    const num = Number(value);
    if (!Number.isFinite(num)) return '₹0';
    return (forceDecimals ? inrFullFormatter : inrFormatter).format(num);
  }

  /**
   * Format a number compactly for tight KPI spaces (still en-IN exact under 10L).
   */
  function formatINRCompact(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return '₹0';
    const abs = Math.abs(num);
    const sign = num < 0 ? '-' : '';
    if (abs >= 10000000) return `${sign}₹${(abs / 10000000).toFixed(2).replace(/\.00$/, '')}Cr`;
    if (abs >= 100000) return `${sign}₹${(abs / 100000).toFixed(2).replace(/\.00$/, '')}L`;
    return formatINR(num, false);
  }

  /**
   * Returns current date in IST (Asia/Kolkata) as YYYY-MM-DD.
   */
  function todayIST() {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(new Date());
    const map = {};
    parts.forEach((p) => { map[p.type] = p.value; });
    return `${map.year}-${map.month}-${map.day}`;
  }

  /**
   * Returns current month in IST as YYYY-MM.
   */
  function currentMonthIST() {
    return todayIST().slice(0, 7);
  }

  /**
   * Returns number of days elapsed so far in the given YYYY-MM month (in IST).
   */
  function daysElapsedInMonthIST(ym) {
    const today = todayIST();
    const currentYM = today.slice(0, 7);
    if (ym === currentYM) {
      return Math.max(1, parseInt(today.slice(8, 10), 10));
    }
    const [y, m] = ym.split('-').map(Number);
    return new Date(y, m, 0).getDate();
  }

  /**
   * Formats a YYYY-MM-DD date string or ISO timestamp in readable IST format.
   */
  function formatDateIST(value, options = { day: 'numeric', month: 'short', year: 'numeric' }) {
    if (!value) return '';
    try {
      const str = String(value);
      const date = /^\d{4}-\d{2}-\d{2}$/.test(str)
        ? new Date(`${str}T00:00:00+05:30`)
        : new Date(str);
      if (Number.isNaN(date.getTime())) return str;
      return new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        ...options
      }).format(date);
    } catch {
      return String(value);
    }
  }

  /**
   * Escapes text safely for HTML interpolation to prevent XSS.
   */
  function escapeHTML(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Converts a month YYYY-MM to "December 2026" etc.
   */
  function formatMonthLabel(ym) {
    if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return ym || '';
    const [y, m] = ym.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, 15));
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      month: 'long',
      year: 'numeric'
    }).format(dt);
  }

  /**
   * Extracts initials (max 2 chars) from a display name.
   */
  function initials(name) {
    const clean = String(name || '').trim();
    if (!clean) return '?';
    const parts = clean.split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return clean.slice(0, 2).toUpperCase();
  }

  /**
   * Build the public invite URL compatible with GitHub Pages subpath.
   */
  function buildInviteUrl(token) {
    const base = window.location.origin + window.location.pathname;
    const url = new URL(base);
    url.searchParams.set('invite', token);
    return url.toString();
  }

  /**
   * Round money amount to 2 decimal places.
   */
  function round2(n) {
    return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  }

  window.MoneyOS = {
    sb,
    config: cfg,
    formatINR,
    formatINRCompact,
    todayIST,
    currentMonthIST,
    daysElapsedInMonthIST,
    formatDateIST,
    formatMonthLabel,
    escapeHTML,
    initials,
    buildInviteUrl,
    round2,
    CATEGORIES: [
      'Food',
      'Travel',
      'Petrol',
      'Shopping',
      'Education',
      'Health',
      'Bills',
      'Entertainment',
      'Other'
    ],
    INCOME_CATEGORIES: [
      'Salary',
      'Allowance',
      'Freelance',
      'Gift',
      'Refund',
      'Investment',
      'Other'
    ],
    CATEGORY_ICONS: {
      Food: '🍽️',
      Travel: '🚌',
      Petrol: '⛽',
      Shopping: '🛍️',
      Education: '📚',
      Health: '🏥',
      Bills: '💡',
      Entertainment: '🎬',
      Salary: '💼',
      Allowance: '🪙',
      Freelance: '💻',
      Gift: '🎁',
      Refund: '↩️',
      Investment: '📈',
      Other: '🧾'
    }
  };
})();
