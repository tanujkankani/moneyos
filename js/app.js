// ==========================================================================
// MoneyOS — Complete Vanilla JS Single-Page Application
// ==========================================================================
(function () {
  'use strict';

  const M = window.MoneyOS;
  const sb = M.sb;
  const esc = M.escapeHTML;

  // --------------------------------------------------------------------------
  // Application State
  // --------------------------------------------------------------------------
  const state = {
    user: null,
    profile: null,
    route: 'dashboard', // dashboard | petrol | scanner | vault | circles | insights | profile
    dashPeriod: 'all',  // all | month
    txFilterType: 'all',
    txFilterCat: 'All',
    txSearch: '',
    petrolFilter: 'All',
    insightsMonth: M.currentMonthIST(),

    // Data caches
    transactions: [],
    petrolEntries: [],
    goals: [],
    contributions: [],
    circles: [],        // [{ id, name, description, created_by, role, member_count }]
    circleMembersMap: {}, // circle_id -> [{ user_id, role, display_name }]

    // Active Circle state
    activeCircleId: null,
    activeCircleTab: 'expenses', // expenses | balances | members | invite
    circleDetail: {
      members: [],
      expenses: [],
      splits: [],
      settlements: [],
      invitations: [],
      profiles: {} // user_id -> { display_name }
    },
    circleLoading: false,
    realtimeChannel: null,
    realtimeTimer: null,

    // Expanded goal contribution lists
    expandedGoals: {},

    // OCR Scanner draft state (never auto-saved!)
    ocr: {
      file: null,
      previewUrl: null,
      scanning: false,
      progress: 0,
      status: '',
      rawText: '',
      reviewReady: false,
      amount: '',
      date: M.todayIST(),
      merchant: '',
      category: 'Other',
      syncPetrol: false
    },

    // Pending invite token from ?invite=TOKEN
    pendingInviteToken: null,
    authMode: 'login' // login | signup | forgot | recovery
  };

  // DOM References
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const dom = {
    bootScreen: $('#boot-screen'),
    authView: $('#auth-view'),
    appShell: $('#app-shell'),
    main: $('#main-content'),
    headerSubtitle: $('#header-subtitle'),
    headerAvatar: $('#header-avatar-initials'),
    toastContainer: $('#toast-container'),
    modalRoot: $('#modal-root'),
    modalTitle: $('#modal-title'),
    modalBody: $('#modal-body'),
    modalCloseBtn: $('#modal-close-btn'),
    inviteBanner: $('#invite-banner')
  };

  // --------------------------------------------------------------------------
  // Toasts & Modal Helpers
  // --------------------------------------------------------------------------
  function toast(message, type = 'info', duration = 3200) {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.innerHTML = `<span class="toast-dot"></span><span>${esc(message)}</span>`;
    dom.toastContainer.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(-8px)';
      el.style.transition = 'all 0.2s ease';
      setTimeout(() => el.remove(), 220);
    }, duration);
  }

  let modalOnClose = null;
  function openModal(title, html, onClose = null) {
    dom.modalTitle.textContent = title;
    dom.modalBody.innerHTML = html;
    modalOnClose = onClose;
    dom.modalRoot.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
  }

  function closeModal() {
    dom.modalRoot.classList.add('hidden');
    dom.modalBody.innerHTML = '';
    document.body.style.overflow = '';
    if (typeof modalOnClose === 'function') {
      const fn = modalOnClose;
      modalOnClose = null;
      fn();
    }
  }

  function confirmDialog({ title, message, confirmText = 'Delete', danger = true, requireMatch = null }) {
    return new Promise((resolve) => {
      let resolved = false;
      const done = (val) => {
        if (resolved) return;
        resolved = true;
        closeModal();
        resolve(val);
      };

      const matchHtml = requireMatch
        ? `<div class="form-group">
             <label>Type <strong>${esc(requireMatch)}</strong> to confirm</label>
             <input id="confirm-match-input" type="text" placeholder="${esc(requireMatch)}" autocomplete="off" />
           </div>`
        : '';

      openModal(
        title,
        `<div class="form-stack">
          <p class="muted-text" style="line-height:1.55;">${esc(message)}</p>
          ${matchHtml}
          <div class="btn-row" style="margin-top:6px;">
            <button type="button" class="btn btn-secondary" id="confirm-cancel-btn">Cancel</button>
            <button type="button" class="btn ${danger ? 'btn-danger-solid' : 'btn-primary'}" id="confirm-ok-btn" ${requireMatch ? 'disabled' : ''}>${esc(confirmText)}</button>
          </div>
        </div>`,
        () => {
          if (!resolved) {
            resolved = true;
            resolve(false);
          }
        }
      );

      const okBtn = $('#confirm-ok-btn');
      $('#confirm-cancel-btn').addEventListener('click', () => done(false));
      if (requireMatch) {
        const inp = $('#confirm-match-input');
        inp.addEventListener('input', () => {
          okBtn.disabled = inp.value.trim() !== requireMatch.trim();
        });
        inp.focus();
      }
      okBtn.addEventListener('click', () => done(true));
    });
  }

  function setButtonLoading(btn, loading, loadingText = 'Saving...') {
    if (!btn) return;
    if (loading) {
      btn.dataset.origText = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = `<span class="spinner sm"></span><span>${esc(loadingText)}</span>`;
    } else {
      btn.disabled = false;
      if (btn.dataset.origText) btn.innerHTML = btn.dataset.origText;
    }
  }

  function showInlineError(el, msg) {
    if (!el) return;
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
    } else {
      el.textContent = msg;
      el.classList.remove('hidden');
    }
  }

  // --------------------------------------------------------------------------
  // URL Invite Token Helpers
  // --------------------------------------------------------------------------
  const INVITE_KEY = 'moneyos_pending_invite_token';

  function captureInviteFromUrl() {
    try {
      const url = new URL(window.location.href);
      const tok = url.searchParams.get('invite');
      if (tok && tok.trim()) {
        sessionStorage.setItem(INVITE_KEY, tok.trim());
        state.pendingInviteToken = tok.trim();
        // Clean query param so reloads don't keep re-triggering
        url.searchParams.delete('invite');
        window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
      } else {
        const stored = sessionStorage.getItem(INVITE_KEY);
        if (stored) state.pendingInviteToken = stored;
      }
    } catch {
      // ignore malformed URL
    }
  }

  function clearPendingInvite() {
    state.pendingInviteToken = null;
    try { sessionStorage.removeItem(INVITE_KEY); } catch { /* ignore */ }
  }

  // --------------------------------------------------------------------------
  // Auth View & Handlers
  // --------------------------------------------------------------------------
  function setAuthMode(mode) {
    state.authMode = mode;
    const tabs = $('#auth-tabs');
    tabs.classList.toggle('hidden', mode === 'forgot' || mode === 'recovery');
    $$('[data-auth-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.authTab === mode);
    });
    $('#login-form').classList.toggle('hidden', mode !== 'login');
    $('#signup-form').classList.toggle('hidden', mode !== 'signup');
    $('#forgot-form').classList.toggle('hidden', mode !== 'forgot');
    $('#recovery-form').classList.toggle('hidden', mode !== 'recovery');

    showInlineError($('#login-error'), '');
    showInlineError($('#signup-error'), '');
    showInlineError($('#forgot-error'), '');
    showInlineError($('#recovery-error'), '');
  }

  function showAuthScreen(mode = 'login') {
    dom.bootScreen.classList.add('hidden');
    dom.appShell.classList.add('hidden');
    dom.authView.classList.remove('hidden');
    dom.inviteBanner.classList.toggle('hidden', !state.pendingInviteToken);
    setAuthMode(mode);
  }

  function showAppShell() {
    dom.bootScreen.classList.add('hidden');
    dom.authView.classList.add('hidden');
    dom.appShell.classList.remove('hidden');
  }

  function bindAuthEvents() {
    $$('[data-auth-tab]').forEach((btn) => {
      btn.addEventListener('click', () => setAuthMode(btn.dataset.authTab));
    });
    $('#show-forgot-btn').addEventListener('click', () => setAuthMode('forgot'));
    $('#back-to-login-btn').addEventListener('click', () => setAuthMode('login'));

    $('#login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = $('#login-email').value.trim();
      const password = $('#login-password').value;
      const errEl = $('#login-error');
      const btn = $('#login-submit');
      showInlineError(errEl, '');

      if (!email || !password) {
        return showInlineError(errEl, 'Please enter your email and password.');
      }

      setButtonLoading(btn, true, 'Logging in...');
      try {
        const { error } = await sb.auth.signInWithPassword({ email, password });
        if (error) throw error;
        toast('Welcome back to MoneyOS!', 'success');
      } catch (err) {
        showInlineError(errEl, err.message || 'Could not log in.');
      } finally {
        setButtonLoading(btn, false);
      }
    });

    $('#signup-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const displayName = $('#signup-name').value.trim();
      const email = $('#signup-email').value.trim();
      const password = $('#signup-password').value;
      const errEl = $('#signup-error');
      const btn = $('#signup-submit');
      showInlineError(errEl, '');

      if (!displayName) return showInlineError(errEl, 'Please enter your display name.');
      if (!email) return showInlineError(errEl, 'Please enter a valid email.');
      if (password.length < 6) return showInlineError(errEl, 'Password must be at least 6 characters.');

      setButtonLoading(btn, true, 'Creating account...');
      try {
        const { data, error } = await sb.auth.signUp({
          email,
          password,
          options: {
            data: { display_name: displayName },
            emailRedirectTo: window.location.origin + window.location.pathname
          }
        });
        if (error) throw error;
        if (data.session) {
          toast('Account created! Welcome to MoneyOS.', 'success');
        } else {
          toast('Check your email to confirm your account, then log in.', 'info', 5500);
          setAuthMode('login');
          $('#login-email').value = email;
        }
      } catch (err) {
        showInlineError(errEl, err.message || 'Could not create account.');
      } finally {
        setButtonLoading(btn, false);
      }
    });

    $('#forgot-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = $('#forgot-email').value.trim();
      const errEl = $('#forgot-error');
      const btn = $('#forgot-submit');
      showInlineError(errEl, '');

      if (!email) return showInlineError(errEl, 'Please enter your email address.');

      setButtonLoading(btn, true, 'Sending...');
      try {
        const { error } = await sb.auth.resetPasswordForEmail(email, {
          redirectTo: window.location.origin + window.location.pathname
        });
        if (error) throw error;
        toast('Password reset link sent to your email!', 'success', 4500);
        setAuthMode('login');
      } catch (err) {
        showInlineError(errEl, err.message || 'Failed to send reset link.');
      } finally {
        setButtonLoading(btn, false);
      }
    });

    $('#recovery-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pw = $('#recovery-password').value;
      const pw2 = $('#recovery-password-confirm').value;
      const errEl = $('#recovery-error');
      const btn = $('#recovery-submit');
      showInlineError(errEl, '');

      if (pw.length < 6) return showInlineError(errEl, 'Password must be at least 6 characters.');
      if (pw !== pw2) return showInlineError(errEl, 'Passwords do not match.');

      setButtonLoading(btn, true, 'Updating...');
      try {
        const { error } = await sb.auth.updateUser({ password: pw });
        if (error) throw error;
        toast('Password updated successfully!', 'success');
        if (state.user) {
          showAppShell();
          render();
        } else {
          setAuthMode('login');
        }
      } catch (err) {
        showInlineError(errEl, err.message || 'Could not update password.');
      } finally {
        setButtonLoading(btn, false);
      }
    });
  }

  // --------------------------------------------------------------------------
  // Data Loading
  // --------------------------------------------------------------------------
  async function loadProfile() {
    const { data, error } = await sb
      .from('profiles')
      .select('id, display_name, email, currency')
      .eq('id', state.user.id)
      .maybeSingle();

    if (error) {
      console.error('loadProfile error:', error);
    }

    if (data) {
      state.profile = data;
    } else {
      const fallbackName =
        state.user.user_metadata?.display_name ||
        (state.user.email ? state.user.email.split('@')[0] : 'User');
      state.profile = {
        id: state.user.id,
        display_name: fallbackName,
        email: state.user.email || '',
        currency: 'INR'
      };
      // Ensure profile row exists
      await sb.from('profiles').upsert({
        id: state.user.id,
        display_name: fallbackName,
        email: state.user.email || null
      });
    }
    dom.headerAvatar.textContent = M.initials(state.profile.display_name);
  }

  async function loadPersonalData() {
    const [txRes, petrolRes, goalsRes, contribRes] = await Promise.all([
      sb.from('personal_transactions')
        .select('id, type, amount, category, description, tx_date, receipt_id, petrol_entry_id, created_at')
        .eq('user_id', state.user.id)
        .order('tx_date', { ascending: false })
        .order('created_at', { ascending: false }),
      sb.from('petrol_entries')
        .select('id, person_name, amount, entry_date, note, created_at')
        .eq('user_id', state.user.id)
        .order('entry_date', { ascending: false })
        .order('created_at', { ascending: false }),
      sb.from('savings_goals')
        .select('id, name, target_amount, target_date, note, created_at')
        .eq('user_id', state.user.id)
        .order('created_at', { ascending: false }),
      sb.from('savings_contributions')
        .select('id, goal_id, amount, contribution_date, note, created_at')
        .eq('user_id', state.user.id)
        .order('contribution_date', { ascending: false })
        .order('created_at', { ascending: false })
    ]);

    if (txRes.error) console.error('personal_transactions:', txRes.error);
    if (petrolRes.error) console.error('petrol_entries:', petrolRes.error);
    if (goalsRes.error) console.error('savings_goals:', goalsRes.error);
    if (contribRes.error) console.error('savings_contributions:', contribRes.error);

    state.transactions = txRes.data || [];
    state.petrolEntries = petrolRes.data || [];
    state.goals = goalsRes.data || [];
    state.contributions = contribRes.data || [];
  }

  async function loadCircles() {
    const { data: memberships, error: mErr } = await sb
      .from('circle_members')
      .select('circle_id, role')
      .eq('user_id', state.user.id);

    if (mErr) {
      console.error('loadCircles memberships:', mErr);
      state.circles = [];
      return;
    }

    if (!memberships || memberships.length === 0) {
      state.circles = [];
      return;
    }

    const circleIds = memberships.map((m) => m.circle_id);
    const roleMap = {};
    memberships.forEach((m) => { roleMap[m.circle_id] = m.role; });

    const [cRes, allMemRes] = await Promise.all([
      sb.from('circles')
        .select('id, name, description, created_by, created_at')
        .in('id', circleIds)
        .order('created_at', { ascending: false }),
      sb.from('circle_members')
        .select('circle_id, user_id, role')
        .in('circle_id', circleIds)
    ]);

    if (cRes.error) console.error('loadCircles circles:', cRes.error);
    const countMap = {};
    (allMemRes.data || []).forEach((m) => {
      countMap[m.circle_id] = (countMap[m.circle_id] || 0) + 1;
    });

    state.circles = (cRes.data || []).map((c) => ({
      ...c,
      role: roleMap[c.id] || 'member',
      member_count: countMap[c.id] || 1
    }));

    if (state.activeCircleId && !state.circles.some((c) => c.id === state.activeCircleId)) {
      state.activeCircleId = null;
      teardownRealtime();
    }
  }

  async function loadCircleDetail(circleId, { silent = false } = {}) {
    if (!circleId) return;
    if (!silent) {
      state.circleLoading = true;
      if (state.route === 'circles') render();
    }

    try {
      const [memRes, expRes, splitRes, setRes] = await Promise.all([
        sb.from('circle_members')
          .select('id, circle_id, user_id, role, joined_at')
          .eq('circle_id', circleId)
          .order('joined_at', { ascending: true }),
        sb.from('circle_expenses')
          .select('id, circle_id, paid_by, created_by, amount, description, category, split_method, expense_date, receipt_id, created_at')
          .eq('circle_id', circleId)
          .order('expense_date', { ascending: false })
          .order('created_at', { ascending: false }),
        sb.from('expense_splits')
          .select('id, expense_id, circle_id, user_id, share_amount, share_percentage')
          .eq('circle_id', circleId),
        sb.from('settlements')
          .select('id, circle_id, from_user_id, to_user_id, amount, note, settled_at, created_by')
          .eq('circle_id', circleId)
          .order('settled_at', { ascending: false })
      ]);

      const members = memRes.data || [];
      const expenses = expRes.data || [];
      const splits = splitRes.data || [];
      const settlements = setRes.data || [];

      // Collect all referenced user IDs for display names
      const uidSet = new Set();
      members.forEach((m) => uidSet.add(m.user_id));
      expenses.forEach((e) => { uidSet.add(e.paid_by); uidSet.add(e.created_by); });
      splits.forEach((s) => uidSet.add(s.user_id));
      settlements.forEach((s) => { uidSet.add(s.from_user_id); uidSet.add(s.to_user_id); });

      const profiles = {};
      if (uidSet.size > 0) {
        const { data: pRows } = await sb
          .from('profiles')
          .select('id, display_name')
          .in('id', Array.from(uidSet));
        (pRows || []).forEach((p) => { profiles[p.id] = p; });
      }

      // Admin/owner fetches invitations
      const myMembership = members.find((m) => m.user_id === state.user.id);
      const isAdmin = myMembership && (myMembership.role === 'owner' || myMembership.role === 'admin');
      let invitations = [];
      if (isAdmin) {
        const { data: invRows } = await sb
          .from('circle_invitations')
          .select('id, circle_id, token, expires_at, max_uses, uses_count, revoked, created_at')
          .eq('circle_id', circleId)
          .order('created_at', { ascending: false });
        invitations = invRows || [];
      }

      state.circleDetail = { members, expenses, splits, settlements, invitations, profiles };

      // Keep top strip member_count fresh
      const cIdx = state.circles.findIndex((c) => c.id === circleId);
      if (cIdx >= 0) {
        state.circles[cIdx].member_count = members.length;
        if (myMembership) state.circles[cIdx].role = myMembership.role;
      }
    } catch (err) {
      console.error('loadCircleDetail error:', err);
      toast('Could not load circle details.', 'error');
    } finally {
      state.circleLoading = false;
      if (state.route === 'circles') render();
    }
  }

  function getUserName(userId) {
    if (!userId) return 'Member';
    if (userId === state.user?.id) return `${state.profile?.display_name || 'You'} (You)`;
    const p = state.circleDetail.profiles[userId];
    return p?.display_name || 'Former Member';
  }

  function getUserShortName(userId) {
    if (!userId) return 'Member';
    if (userId === state.user?.id) return 'You';
    const p = state.circleDetail.profiles[userId];
    return p?.display_name || 'Former Member';
  }

  // --------------------------------------------------------------------------
  // Supabase Realtime for Active Circle
  // --------------------------------------------------------------------------
  function teardownRealtime() {
    if (state.realtimeTimer) {
      clearTimeout(state.realtimeTimer);
      state.realtimeTimer = null;
    }
    if (state.realtimeChannel) {
      sb.removeChannel(state.realtimeChannel);
      state.realtimeChannel = null;
    }
  }

  function subscribeCircleRealtime(circleId) {
    teardownRealtime();
    if (!circleId) return;

    const debouncedRefresh = (reason) => {
      if (state.realtimeTimer) clearTimeout(state.realtimeTimer);
      state.realtimeTimer = setTimeout(async () => {
        if (state.activeCircleId !== circleId) return;
        await loadCircleDetail(circleId, { silent: true });
        if (reason) toast(reason, 'info', 2200);
      }, 320);
    };

    const channel = sb.channel(`moneyos-circle-${circleId}`)
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'circle_expenses',
        filter: `circle_id=eq.${circleId}`
      }, () => debouncedRefresh('Circle expenses updated'))
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'expense_splits',
        filter: `circle_id=eq.${circleId}`
      }, () => debouncedRefresh())
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'settlements',
        filter: `circle_id=eq.${circleId}`
      }, () => debouncedRefresh('Settlement updated'))
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'circle_members',
        filter: `circle_id=eq.${circleId}`
      }, () => debouncedRefresh('Circle members updated'))
      .subscribe();

    state.realtimeChannel = channel;
  }

  // --------------------------------------------------------------------------
  // Pending Invite Preview & Join Flow
  // --------------------------------------------------------------------------
  async function checkPendingInvite() {
    if (!state.pendingInviteToken || !state.user) return;
    const token = state.pendingInviteToken;

    try {
      const { data, error } = await sb.rpc('preview_circle_invite', { _token: token });
      if (error) throw error;

      if (!data || !data.valid) {
        clearPendingInvite();
        openModal('Invitation Unavailable', `
          <div class="form-stack">
            <div class="notice-box">⚠️ ${esc(data?.reason || 'This invite link is no longer valid.')}</div>
            <button type="button" class="btn btn-primary btn-block" id="inv-ok-close">OK</button>
          </div>
        `);
        $('#inv-ok-close').addEventListener('click', closeModal);
        return;
      }

      if (data.already_member) {
        clearPendingInvite();
        toast(`You're already a member of ${data.circle_name}.`, 'info');
        await openCircle(data.circle_id);
        return;
      }

      openModal('Join Money Circle?', `
        <div class="form-stack">
          <div class="card card-tight" style="background:var(--bg-elevated);">
            <div style="display:flex;align-items:center;gap:12px;">
              <div class="member-avatar" style="width:44px;height:44px;font-size:16px;">${esc(M.initials(data.circle_name))}</div>
              <div style="min-width:0;">
                <div style="font-size:16px;font-weight:700;">${esc(data.circle_name)}</div>
                <div class="tiny-text">${esc(data.member_count)} member${data.member_count === 1 ? '' : 's'}</div>
              </div>
            </div>
            ${data.circle_description ? `<p class="muted-text" style="margin-top:10px;">${esc(data.circle_description)}</p>` : ''}
          </div>
          <p class="tiny-text">Joining lets you view and add shared expenses and settlements inside this circle. Circle expenses are kept strictly separate from your personal balance.</p>
          <div class="btn-row">
            <button type="button" class="btn btn-secondary" id="inv-decline-btn">Not Now</button>
            <button type="button" class="btn btn-primary" id="inv-accept-btn">Join Circle</button>
          </div>
        </div>
      `);

      $('#inv-decline-btn').addEventListener('click', () => {
        clearPendingInvite();
        closeModal();
      });

      $('#inv-accept-btn').addEventListener('click', async () => {
        const btn = $('#inv-accept-btn');
        setButtonLoading(btn, true, 'Joining...');
        try {
          const { data: joinRes, error: jErr } = await sb.rpc('join_circle_by_token', { _token: token });
          if (jErr) throw jErr;
          if (!joinRes?.joined) {
            throw new Error(joinRes?.reason || 'Could not join circle.');
          }
          clearPendingInvite();
          closeModal();
          toast(`Joined "${joinRes.circle_name}"!`, 'success');
          await loadCircles();
          await openCircle(joinRes.circle_id);
        } catch (err) {
          toast(err.message || 'Could not join circle.', 'error');
          setButtonLoading(btn, false);
        }
      });
    } catch (err) {
      console.error('preview_circle_invite error:', err);
      toast(err.message || 'Could not verify invite link.', 'error');
      clearPendingInvite();
    }
  }

  // --------------------------------------------------------------------------
  // Navigation & Boot
  // --------------------------------------------------------------------------
  const ROUTE_SUBTITLES = {
    dashboard: 'Personal Dashboard',
    petrol: 'Petrol Tracker',
    scanner: 'OCR Bill Scanner',
    vault: 'Money Vault',
    circles: 'Money Circles',
    insights: 'Monthly Insights',
    profile: 'Profile & Account'
  };

  function navigate(route) {
    state.route = route;
    if (route !== 'circles') {
      // Keep activeCircleId if user wants to return, or unsubscribe while outside
    }
    $$('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.nav === route);
    });
    dom.headerSubtitle.textContent = ROUTE_SUBTITLES[route] || 'MoneyOS';
    render();
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  async function openCircle(circleId) {
    state.activeCircleId = circleId;
    state.activeCircleTab = 'expenses';
    state.route = 'circles';
    $$('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.nav === 'circles');
    });
    const c = state.circles.find((x) => x.id === circleId);
    dom.headerSubtitle.textContent = c ? c.name : 'Money Circle';
    subscribeCircleRealtime(circleId);
    await loadCircleDetail(circleId);
  }

  async function initAuthenticatedUser(user) {
    state.user = user;
    showAppShell();
    dom.main.innerHTML = `<div class="loading-box"><div class="spinner"></div><span>Loading your MoneyOS data...</span></div>`;
    try {
      await loadProfile();
      await Promise.all([loadPersonalData(), loadCircles()]);
      render();
      await checkPendingInvite();
    } catch (err) {
      console.error('initAuthenticatedUser error:', err);
      toast('Error loading data. Please refresh.', 'error');
    }
  }

  // --------------------------------------------------------------------------
  // View Renderers
  // --------------------------------------------------------------------------
  function render() {
    switch (state.route) {
      case 'dashboard': return renderDashboard();
      case 'petrol': return renderPetrol();
      case 'scanner': return renderScanner();
      case 'vault': return renderVault();
      case 'circles': return renderCircles();
      case 'insights': return renderInsights();
      case 'profile': return renderProfile();
      default: return renderDashboard();
    }
  }

  // --- 1. Personal Dashboard ---
  function renderDashboard() {
    const curMonth = M.currentMonthIST();
    const kpiTx = state.dashPeriod === 'month'
      ? state.transactions.filter((t) => (t.tx_date || '').startsWith(curMonth))
      : state.transactions;

    let income = 0;
    let expenses = 0;
    kpiTx.forEach((t) => {
      const amt = Number(t.amount) || 0;
      if (t.type === 'income') income += amt;
      else expenses += amt;
    });
    const balance = income - expenses;

    // Filtered transaction list
    const q = state.txSearch.trim().toLowerCase();
    const filtered = state.transactions.filter((t) => {
      if (state.dashPeriod === 'month' && !(t.tx_date || '').startsWith(curMonth)) return false;
      if (state.txFilterType !== 'all' && t.type !== state.txFilterType) return false;
      if (state.txFilterCat !== 'All' && t.category !== state.txFilterCat) return false;
      if (q) {
        const hay = `${t.description || ''} ${t.category || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const circleChipsHtml = state.circles.map((c) => `
      <button type="button" class="circle-chip" data-open-circle="${esc(c.id)}">
        <span class="circle-chip-avatar">${esc(M.initials(c.name))}</span>
        <span class="circle-chip-info">
          <span class="circle-chip-name">${esc(c.name)}</span>
          <span class="circle-chip-meta">${c.member_count} member${c.member_count === 1 ? '' : 's'}</span>
        </span>
      </button>
    `).join('');

    const allCats = ['All', ...M.CATEGORIES];

    const txHtml = filtered.length === 0
      ? `<div class="empty-state">
           <div class="empty-icon">💸</div>
           <div class="empty-title">No transactions yet</div>
           <p class="empty-desc">Add an income or expense to track your personal balance. Circle splits stay separate.</p>
           <button type="button" class="btn btn-primary btn-sm" data-action="add-expense">+ Add Expense</button>
         </div>`
      : `<div class="item-list">
          ${filtered.map((t) => {
            const isInc = t.type === 'income';
            const icon = M.CATEGORY_ICONS[t.category] || '🧾';
            const desc = t.description || t.category;
            return `
              <div class="list-item">
                <div class="item-icon ${isInc ? 'income' : 'expense'}">${icon}</div>
                <div class="item-body">
                  <div class="item-title">${esc(desc)}</div>
                  <div class="item-meta">
                    <span>${esc(t.category)}</span>
                    <span>•</span>
                    <span>${esc(M.formatDateIST(t.tx_date))}</span>
                    ${t.petrol_entry_id ? `<span class="badge badge-amber">⛽ Synced</span>` : ''}
                    ${t.receipt_id ? `<button type="button" class="badge badge-blue" style="border:none;cursor:pointer;" data-view-receipt="${esc(t.receipt_id)}">🧾 Receipt</button>` : ''}
                  </div>
                </div>
                <div class="item-right">
                  <div class="item-amount ${isInc ? 'positive' : 'negative'}">${isInc ? '+' : '-'}${esc(M.formatINR(t.amount))}</div>
                  <div class="item-actions">
                    <button type="button" class="icon-btn sm ghost" title="Edit" data-edit-tx="${esc(t.id)}">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
                    </button>
                    <button type="button" class="icon-btn sm ghost danger" title="Delete" data-del-tx="${esc(t.id)}">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
                    </button>
                  </div>
                </div>
              </div>
            `;
          }).join('')}
        </div>`;

    dom.main.innerHTML = `
      <!-- CRITICAL TOP STRIP: Horizontally Scrollable Money Circles above KPI Cards -->
      <section class="circles-strip-wrap" aria-label="Money Circles quick access">
        <div class="strip-header">
          <span class="strip-label">Money Circles</span>
          <button type="button" class="btn-link" style="font-size:12px;padding:0;" data-nav="circles">View all</button>
        </div>
        <div class="circles-strip">
          <button type="button" class="circle-chip-add" id="dash-new-circle-btn">+ New Circle</button>
          ${circleChipsHtml}
        </div>
      </section>

      <!-- CRITICAL KPI ROW: Locked 3 Columns on ONE Horizontal Row across ALL screen sizes -->
      <section class="kpi-row" aria-label="Personal balance summary">
        <div class="kpi-card kpi-balance">
          <span class="kpi-label">Balance</span>
          <span class="kpi-value ${balance >= 0 ? 'accent' : 'negative'}" title="${esc(M.formatINR(balance))}">${esc(M.formatINRCompact(balance))}</span>
          <span class="kpi-sub">${state.dashPeriod === 'month' ? 'This month' : 'Net total'}</span>
        </div>
        <div class="kpi-card kpi-income">
          <span class="kpi-label">Income</span>
          <span class="kpi-value positive" title="${esc(M.formatINR(income))}">${esc(M.formatINRCompact(income))}</span>
          <span class="kpi-sub">${kpiTx.filter((t) => t.type === 'income').length} entries</span>
        </div>
        <div class="kpi-card kpi-expense">
          <span class="kpi-label">Expenses</span>
          <span class="kpi-value negative" title="${esc(M.formatINR(expenses))}">${esc(M.formatINRCompact(expenses))}</span>
          <span class="kpi-sub">${kpiTx.filter((t) => t.type === 'expense').length} entries</span>
        </div>
      </section>

      <!-- Quick Actions -->
      <section class="quick-actions">
        <button type="button" class="btn btn-success" data-action="add-income">+ Add Income</button>
        <button type="button" class="btn btn-danger" data-action="add-expense">+ Add Expense</button>
      </section>

      <!-- Period & Insights Bar -->
      <section style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
        <div class="segmented-control" style="max-width:210px;width:100%;">
          <button type="button" class="seg-btn ${state.dashPeriod === 'all' ? 'active' : ''}" data-period="all" style="padding:6px 8px;font-size:12px;">All Time</button>
          <button type="button" class="seg-btn ${state.dashPeriod === 'month' ? 'active' : ''}" data-period="month" style="padding:6px 8px;font-size:12px;">This Month</button>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" data-nav="insights">📊 Insights</button>
      </section>

      <!-- Transactions Filters -->
      <section style="display:flex;flex-direction:column;gap:10px;">
        <div class="section-header">
          <h2 class="section-title">Personal Transactions</h2>
          <span class="tiny-text">${filtered.length} shown</span>
        </div>
        <div class="search-input">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          <input type="text" id="tx-search-input" placeholder="Search description or category..." value="${esc(state.txSearch)}" />
        </div>
        <div class="filter-row">
          <button type="button" class="chip ${state.txFilterType === 'all' ? 'active' : ''}" data-tx-type="all">All</button>
          <button type="button" class="chip ${state.txFilterType === 'income' ? 'active' : ''}" data-tx-type="income">Income</button>
          <button type="button" class="chip ${state.txFilterType === 'expense' ? 'active' : ''}" data-tx-type="expense">Expense</button>
          ${allCats.slice(1).map((c) => `
            <button type="button" class="chip ${state.txFilterCat === c ? 'active' : ''}" data-tx-cat="${esc(c)}">${esc(c)}</button>
          `).join('')}
        </div>
        ${txHtml}
      </section>
    `;

    // Bind events
    $('#dash-new-circle-btn').addEventListener('click', () => openCircleModal());
    $$('[data-open-circle]', dom.main).forEach((b) => b.addEventListener('click', () => openCircle(b.dataset.openCircle)));
    $$('[data-nav]', dom.main).forEach((b) => b.addEventListener('click', () => navigate(b.dataset.nav)));
    $('[data-action="add-income"]').addEventListener('click', () => openTxModal('income'));
    $('[data-action="add-expense"]').addEventListener('click', () => openTxModal('expense'));
    $$('[data-period]').forEach((b) => b.addEventListener('click', () => {
      state.dashPeriod = b.dataset.period;
      renderDashboard();
    }));
    $$('[data-tx-type]').forEach((b) => b.addEventListener('click', () => {
      state.txFilterType = b.dataset.txType;
      renderDashboard();
    }));
    $$('[data-tx-cat]').forEach((b) => b.addEventListener('click', () => {
      const c = b.dataset.txCat;
      state.txFilterCat = state.txFilterCat === c ? 'All' : c;
      renderDashboard();
    }));
    const searchEl = $('#tx-search-input');
    searchEl.addEventListener('input', () => {
      state.txSearch = searchEl.value;
      const pos = searchEl.selectionStart;
      renderDashboard();
      const refocused = $('#tx-search-input');
      if (refocused) {
        refocused.focus();
        refocused.setSelectionRange(pos, pos);
      }
    });
    $$('[data-edit-tx]').forEach((b) => b.addEventListener('click', () => {
      const tx = state.transactions.find((x) => x.id === b.dataset.editTx);
      if (!tx) return;
      if (tx.petrol_entry_id) {
        const pe = state.petrolEntries.find((p) => p.id === tx.petrol_entry_id);
        if (pe) {
          toast('Editing synced Petrol entry.', 'info');
          return openPetrolModal(pe);
        }
      }
      openTxModal(tx.type, tx);
    }));
    $$('[data-del-tx]').forEach((b) => b.addEventListener('click', async () => {
      const tx = state.transactions.find((x) => x.id === b.dataset.delTx);
      if (!tx) return;
      await deleteTransaction(tx);
    }));
    $$('[data-view-receipt]').forEach((b) => b.addEventListener('click', () => openReceiptPreview(b.dataset.viewReceipt)));
  }

  function openTxModal(defaultType = 'expense', existing = null) {
    const isEdit = Boolean(existing);
    let currentType = existing ? existing.type : defaultType;
    const catList = (t) => (t === 'income' ? M.INCOME_CATEGORIES : M.CATEGORIES);
    const buildCatOptions = (t, selected) =>
      catList(t).map((c) => `<option value="${esc(c)}" ${c === selected ? 'selected' : ''}>${esc(M.CATEGORY_ICONS[c] || '')} ${esc(c)}</option>`).join('');

    openModal(isEdit ? 'Edit Transaction' : `Add ${currentType === 'income' ? 'Income' : 'Expense'}`, `
      <form id="tx-form" class="form-stack" novalidate>
        <div class="segmented-control">
          <button type="button" class="seg-btn ${currentType === 'income' ? 'active' : ''}" data-mtype="income">Income</button>
          <button type="button" class="seg-btn ${currentType === 'expense' ? 'active' : ''}" data-mtype="expense">Expense</button>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label for="tx-amount">Amount (₹)</label>
            <input id="tx-amount" type="number" step="0.01" min="0.01" placeholder="0.00" value="${existing ? esc(existing.amount) : ''}" required />
          </div>
          <div class="form-group">
            <label for="tx-date">Date</label>
            <input id="tx-date" type="date" value="${existing ? esc(existing.tx_date) : M.todayIST()}" required />
          </div>
        </div>
        <div class="form-group">
          <label for="tx-category">Category</label>
          <select id="tx-category">${buildCatOptions(currentType, existing?.category || catList(currentType)[0])}</select>
        </div>
        <div class="form-group">
          <label for="tx-desc">Description</label>
          <input id="tx-desc" type="text" maxlength="160" placeholder="e.g. Lunch, Salary, Metro pass..." value="${existing ? esc(existing.description) : ''}" />
        </div>
        <div id="tx-error" class="form-error hidden"></div>
        <button type="submit" class="btn btn-primary btn-block" id="tx-save-btn">${isEdit ? 'Save Changes' : 'Add Transaction'}</button>
      </form>
    `);

    $$('[data-mtype]').forEach((btn) => {
      btn.addEventListener('click', () => {
        currentType = btn.dataset.mtype;
        $$('[data-mtype]').forEach((b) => b.classList.toggle('active', b === btn));
        $('#tx-category').innerHTML = buildCatOptions(currentType, catList(currentType)[0]);
      });
    });

    $('#tx-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const amount = M.round2(parseFloat($('#tx-amount').value));
      const tx_date = $('#tx-date').value;
      const category = $('#tx-category').value;
      const description = $('#tx-desc').value.trim();
      const errEl = $('#tx-error');
      const saveBtn = $('#tx-save-btn');
      showInlineError(errEl, '');

      if (!Number.isFinite(amount) || amount <= 0) {
        return showInlineError(errEl, 'Please enter a valid amount greater than 0.');
      }
      if (!tx_date) return showInlineError(errEl, 'Please choose a date.');

      setButtonLoading(saveBtn, true);
      try {
        if (isEdit) {
          const { error } = await sb.from('personal_transactions')
            .update({ type: currentType, amount, category, description, tx_date })
            .eq('id', existing.id)
            .eq('user_id', state.user.id);
          if (error) throw error;
          toast('Transaction updated.', 'success');
        } else {
          const { error } = await sb.from('personal_transactions')
            .insert({ user_id: state.user.id, type: currentType, amount, category, description, tx_date });
          if (error) throw error;
          toast(`${currentType === 'income' ? 'Income' : 'Expense'} added!`, 'success');
        }
        closeModal();
        await loadPersonalData();
        render();
      } catch (err) {
        showInlineError(errEl, err.message || 'Could not save transaction.');
        setButtonLoading(saveBtn, false);
      }
    });
  }

  async function deleteTransaction(tx) {
    const isPetrol = Boolean(tx.petrol_entry_id);
    const ok = await confirmDialog({
      title: isPetrol ? 'Delete Petrol-Synced Transaction?' : 'Delete Transaction?',
      message: isPetrol
        ? `This transaction is linked to your Petrol Tracker entry (${M.formatINR(tx.amount)}). Deleting the linked Petrol entry will remove both cleanly.`
        : `Delete "${tx.description || tx.category}" (${M.formatINR(tx.amount)})? This cannot be undone.`,
      confirmText: 'Delete'
    });
    if (!ok) return;

    try {
      if (isPetrol) {
        const { error } = await sb.from('petrol_entries')
          .delete()
          .eq('id', tx.petrol_entry_id)
          .eq('user_id', state.user.id);
        if (error) throw error;
      } else {
        const { error } = await sb.from('personal_transactions')
          .delete()
          .eq('id', tx.id)
          .eq('user_id', state.user.id);
        if (error) throw error;
      }
      toast('Deleted successfully.', 'success');
      await loadPersonalData();
      render();
    } catch (err) {
      toast(err.message || 'Could not delete transaction.', 'error');
    }
  }

  async function openReceiptPreview(receiptId) {
    openModal('Receipt Preview', `<div class="loading-box"><div class="spinner"></div><span>Generating secure link...</span></div>`);
    try {
      const { data: rec, error } = await sb
        .from('receipts')
        .select('id, storage_path, file_name, extracted_merchant, extracted_amount, extracted_date')
        .eq('id', receiptId)
        .eq('user_id', state.user.id)
        .single();
      if (error) throw error;

      const { data: signed, error: sErr } = await sb.storage
        .from('receipts')
        .createSignedUrl(rec.storage_path, 120);
      if (sErr) throw sErr;

      dom.modalBody.innerHTML = `
        <div class="form-stack">
          <img class="receipt-preview-img" src="${esc(signed.signedUrl)}" alt="${esc(rec.file_name)}" />
          <div class="tiny-text" style="text-align:center;">
            ${esc(rec.file_name)}
            ${rec.extracted_merchant ? ` • ${esc(rec.extracted_merchant)}` : ''}
            ${rec.extracted_amount ? ` • ${esc(M.formatINR(rec.extracted_amount))}` : ''}
          </div>
          <a class="btn btn-secondary btn-block" href="${esc(signed.signedUrl)}" target="_blank" rel="noopener">Open Full Size</a>
        </div>
      `;
    } catch (err) {
      dom.modalBody.innerHTML = `<div class="form-error">${esc(err.message || 'Could not load receipt.')}</div>`;
    }
  }

  // --- 2. Petrol Tracker (Me vs Aryan) ---
  function renderPetrol() {
    let meTotal = 0;
    let aryanTotal = 0;
    let combinedTotal = 0;

    state.petrolEntries.forEach((e) => {
      const amt = Number(e.amount) || 0;
      const p = (e.person_name || '').trim().toLowerCase();
      combinedTotal += amt;
      if (p === 'me') meTotal += amt;
      else if (p === 'aryan') aryanTotal += amt;
    });

    const filtered = state.petrolEntries.filter((e) => {
      if (state.petrolFilter === 'All') return true;
      return (e.person_name || '').trim().toLowerCase() === state.petrolFilter.toLowerCase();
    });

    dom.main.innerHTML = `
      <section class="page-header">
        <div>
          <h1 class="page-title">Petrol Tracker</h1>
          <p class="muted-text">Entries for <strong>Me</strong> auto-sync once to Personal Expenses.</p>
        </div>
        <button type="button" class="btn btn-primary btn-sm" id="add-petrol-btn">+ Add Entry</button>
      </section>

      <section class="kpi-row">
        <div class="kpi-card kpi-expense">
          <span class="kpi-label">Me</span>
          <span class="kpi-value negative">${esc(M.formatINRCompact(meTotal))}</span>
          <span class="kpi-sub">Synced to personal</span>
        </div>
        <div class="kpi-card kpi-amber">
          <span class="kpi-label">Aryan</span>
          <span class="kpi-value amber">${esc(M.formatINRCompact(aryanTotal))}</span>
          <span class="kpi-sub">Tracked separately</span>
        </div>
        <div class="kpi-card kpi-balance">
          <span class="kpi-label">Combined</span>
          <span class="kpi-value accent">${esc(M.formatINRCompact(combinedTotal))}</span>
          <span class="kpi-sub">${state.petrolEntries.length} refills</span>
        </div>
      </section>

      <section class="filter-row">
        ${['All', 'Me', 'Aryan'].map((f) => `
          <button type="button" class="chip ${state.petrolFilter === f ? 'active' : ''}" data-pfilter="${f}">${f}</button>
        `).join('')}
      </section>

      <section>
        ${filtered.length === 0
          ? `<div class="empty-state">
               <div class="empty-icon">⛽</div>
               <div class="empty-title">No petrol entries</div>
               <p class="empty-desc">Log a refill for Me or Aryan to keep fuel spending cleanly tracked.</p>
               <button type="button" class="btn btn-primary btn-sm" id="empty-petrol-btn">+ Log Petrol</button>
             </div>`
          : `<div class="item-list">
              ${filtered.map((e) => {
                const isMe = (e.person_name || '').trim().toLowerCase() === 'me';
                return `
                  <div class="list-item">
                    <div class="item-icon amber">⛽</div>
                    <div class="item-body">
                      <div class="item-title">${esc(e.person_name)}${e.note ? ` — ${esc(e.note)}` : ''}</div>
                      <div class="item-meta">
                        <span>${esc(M.formatDateIST(e.entry_date))}</span>
                        ${isMe
                          ? `<span class="badge badge-green">Synced to personal</span>`
                          : `<span class="badge badge-muted">Excluded from personal</span>`}
                      </div>
                    </div>
                    <div class="item-right">
                      <div class="item-amount amber">${esc(M.formatINR(e.amount))}</div>
                      <div class="item-actions">
                        <button type="button" class="icon-btn sm ghost" title="Edit" data-edit-petrol="${esc(e.id)}">
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
                        </button>
                        <button type="button" class="icon-btn sm ghost danger" title="Delete" data-del-petrol="${esc(e.id)}">
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
                        </button>
                      </div>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>`}
      </section>
    `;

    $('#add-petrol-btn').addEventListener('click', () => openPetrolModal());
    const emptyBtn = $('#empty-petrol-btn');
    if (emptyBtn) emptyBtn.addEventListener('click', () => openPetrolModal());
    $$('[data-pfilter]').forEach((b) => b.addEventListener('click', () => {
      state.petrolFilter = b.dataset.pfilter;
      renderPetrol();
    }));
    $$('[data-edit-petrol]').forEach((b) => b.addEventListener('click', () => {
      const pe = state.petrolEntries.find((x) => x.id === b.dataset.editPetrol);
      if (pe) openPetrolModal(pe);
    }));
    $$('[data-del-petrol]').forEach((b) => b.addEventListener('click', async () => {
      const pe = state.petrolEntries.find((x) => x.id === b.dataset.delPetrol);
      if (!pe) return;
      const isMe = (pe.person_name || '').trim().toLowerCase() === 'me';
      const ok = await confirmDialog({
        title: 'Delete Petrol Entry?',
        message: isMe
          ? `Delete ${pe.person_name}'s ${M.formatINR(pe.amount)} entry? Its synced personal Petrol expense will also be removed.`
          : `Delete ${pe.person_name}'s ${M.formatINR(pe.amount)} entry?`,
        confirmText: 'Delete'
      });
      if (!ok) return;
      try {
        const { error } = await sb.from('petrol_entries')
          .delete()
          .eq('id', pe.id)
          .eq('user_id', state.user.id);
        if (error) throw error;
        toast('Petrol entry deleted.', 'success');
        await loadPersonalData();
        render();
      } catch (err) {
        toast(err.message || 'Could not delete entry.', 'error');
      }
    }));
  }

  function openPetrolModal(existing = null) {
    const isEdit = Boolean(existing);
    const defaultPerson = existing?.person_name || 'Me';

    openModal(isEdit ? 'Edit Petrol Entry' : 'Add Petrol Entry', `
      <form id="petrol-form" class="form-stack" novalidate>
        <div class="form-group">
          <label>Who filled petrol?</label>
          <div class="segmented-control" style="margin-bottom:6px;">
            <button type="button" class="seg-btn ${defaultPerson === 'Me' ? 'active' : ''}" data-pick-person="Me">Me (Synced)</button>
            <button type="button" class="seg-btn ${defaultPerson === 'Aryan' ? 'active' : ''}" data-pick-person="Aryan">Aryan</button>
          </div>
          <input id="petrol-person" type="text" maxlength="40" value="${esc(defaultPerson)}" placeholder="Me or Aryan" required />
          <span class="form-hint">Entries named <strong>Me</strong> sync exactly once into your Personal Transactions.</span>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label for="petrol-amount">Amount (₹)</label>
            <input id="petrol-amount" type="number" step="0.01" min="0.01" placeholder="0.00" value="${existing ? esc(existing.amount) : ''}" required />
          </div>
          <div class="form-group">
            <label for="petrol-date">Date</label>
            <input id="petrol-date" type="date" value="${existing ? esc(existing.entry_date) : M.todayIST()}" required />
          </div>
        </div>
        <div class="form-group">
          <label for="petrol-note">Note (optional)</label>
          <input id="petrol-note" type="text" maxlength="120" placeholder="e.g. HPCL pump, full tank" value="${existing ? esc(existing.note) : ''}" />
        </div>
        <div id="petrol-error" class="form-error hidden"></div>
        <button type="submit" class="btn btn-primary btn-block" id="petrol-save-btn">${isEdit ? 'Save Changes' : 'Save Entry'}</button>
      </form>
    `);

    const personInput = $('#petrol-person');
    $$('[data-pick-person]').forEach((b) => {
      b.addEventListener('click', () => {
        personInput.value = b.dataset.pickPerson;
        $$('[data-pick-person]').forEach((x) => x.classList.toggle('active', x === b));
      });
    });
    personInput.addEventListener('input', () => {
      const v = personInput.value.trim().toLowerCase();
      $$('[data-pick-person]').forEach((x) => x.classList.toggle('active', x.dataset.pickPerson.toLowerCase() === v));
    });

    $('#petrol-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const person_name = personInput.value.trim();
      const amount = M.round2(parseFloat($('#petrol-amount').value));
      const entry_date = $('#petrol-date').value;
      const note = $('#petrol-note').value.trim();
      const errEl = $('#petrol-error');
      const saveBtn = $('#petrol-save-btn');
      showInlineError(errEl, '');

      if (!person_name) return showInlineError(errEl, 'Please enter a name (e.g. Me or Aryan).');
      if (!Number.isFinite(amount) || amount <= 0) return showInlineError(errEl, 'Enter a valid amount > 0.');
      if (!entry_date) return showInlineError(errEl, 'Choose a date.');

      setButtonLoading(saveBtn, true);
      try {
        if (isEdit) {
          const { error } = await sb.from('petrol_entries')
            .update({ person_name, amount, entry_date, note })
            .eq('id', existing.id)
            .eq('user_id', state.user.id);
          if (error) throw error;
          toast('Petrol entry updated.', 'success');
        } else {
          const { error } = await sb.from('petrol_entries')
            .insert({ user_id: state.user.id, person_name, amount, entry_date, note });
          if (error) throw error;
          toast(
            person_name.toLowerCase() === 'me'
              ? 'Petrol logged & synced to Personal Expenses!'
              : `Petrol logged for ${person_name}.`,
            'success'
          );
        }
        closeModal();
        await loadPersonalData();
        render();
      } catch (err) {
        showInlineError(errEl, err.message || 'Could not save petrol entry.');
        setButtonLoading(saveBtn, false);
      }
    });
  }

  // --- 3. Money Vault (Savings Goals) ---
  function renderVault() {
    const savedByGoal = {};
    let totalSaved = 0;
    let totalTarget = 0;
    state.contributions.forEach((c) => {
      const amt = Number(c.amount) || 0;
      savedByGoal[c.goal_id] = (savedByGoal[c.goal_id] || 0) + amt;
      totalSaved += amt;
    });
    state.goals.forEach((g) => { totalTarget += Number(g.target_amount) || 0; });
    const overallPct = totalTarget > 0 ? Math.min(100, (totalSaved / totalTarget) * 100) : 0;

    dom.main.innerHTML = `
      <section class="page-header">
        <div>
          <h1 class="page-title">Money Vault</h1>
          <p class="muted-text">Savings goals never double-count as income or expense.</p>
        </div>
        <button type="button" class="btn btn-primary btn-sm" id="add-goal-btn">+ New Goal</button>
      </section>

      <section class="card">
        <div class="goal-stats">
          <div>
            <div class="kpi-label">Total Saved</div>
            <div class="kpi-value positive" style="font-size:24px;">${esc(M.formatINR(totalSaved))}</div>
          </div>
          <div style="text-align:right;">
            <div class="tiny-text">Target: ${esc(M.formatINR(totalTarget))}</div>
            <div class="badge badge-green" style="margin-top:4px;">${overallPct.toFixed(0)}% funded</div>
          </div>
        </div>
        <div class="progress-track" style="margin-top:12px;">
          <div class="progress-fill" style="width:${overallPct.toFixed(1)}%;"></div>
        </div>
      </section>

      <section class="item-list" style="gap:12px;">
        ${state.goals.length === 0
          ? `<div class="empty-state">
               <div class="empty-icon">🏦</div>
               <div class="empty-title">No savings goals yet</div>
               <p class="empty-desc">Create a goal for a bike, emergency fund, or trip and track every contribution.</p>
               <button type="button" class="btn btn-primary btn-sm" id="empty-goal-btn">+ Create Goal</button>
             </div>`
          : state.goals.map((g) => {
              const saved = savedByGoal[g.id] || 0;
              const target = Number(g.target_amount) || 0;
              const pct = target > 0 ? Math.min(100, (saved / target) * 100) : 0;
              const rem = Math.max(0, target - saved);
              const gContribs = state.contributions.filter((c) => c.goal_id === g.id);
              const expanded = Boolean(state.expandedGoals[g.id]);
              return `
                <div class="goal-card">
                  <div class="section-header">
                    <div style="min-width:0;">
                      <div style="font-size:15.5px;font-weight:700;">${esc(g.name)}</div>
                      <div class="tiny-text">
                        ${g.target_date ? `Target: ${esc(M.formatDateIST(g.target_date))}` : 'No deadline'}
                        ${g.note ? ` • ${esc(g.note)}` : ''}
                      </div>
                    </div>
                    <div class="item-actions">
                      <button type="button" class="icon-btn sm ghost" title="Edit goal" data-edit-goal="${esc(g.id)}">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
                      </button>
                      <button type="button" class="icon-btn sm ghost danger" title="Delete goal" data-del-goal="${esc(g.id)}">
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
                      </button>
                    </div>
                  </div>

                  <div class="goal-stats">
                    <span class="tabular" style="font-weight:700;color:var(--green);">${esc(M.formatINR(saved))}</span>
                    <span class="tiny-text tabular">of ${esc(M.formatINR(target))} (${pct.toFixed(0)}%)</span>
                  </div>
                  <div class="progress-track">
                    <div class="progress-fill ${pct >= 100 ? 'green' : ''}" style="width:${pct.toFixed(1)}%;"></div>
                  </div>
                  <div class="section-header">
                    <span class="tiny-text">${rem > 0 ? `${esc(M.formatINR(rem))} to go` : '🎉 Goal reached!'}</span>
                    <div style="display:flex;gap:6px;">
                      <button type="button" class="btn btn-secondary btn-xs" data-toggle-contribs="${esc(g.id)}">${expanded ? 'Hide' : 'History'} (${gContribs.length})</button>
                      <button type="button" class="btn btn-success btn-xs" data-add-contrib="${esc(g.id)}">+ Add Funds</button>
                    </div>
                  </div>

                  ${expanded ? `
                    <div class="divider"></div>
                    ${gContribs.length === 0
                      ? `<div class="tiny-text">No contributions yet.</div>`
                      : `<div class="item-list" style="gap:6px;">
                          ${gContribs.map((c) => `
                            <div class="contrib-item">
                              <div>
                                <div style="font-weight:600;color:var(--green);">+${esc(M.formatINR(c.amount))}</div>
                                <div class="tiny-text">${esc(M.formatDateIST(c.contribution_date))}${c.note ? ` • ${esc(c.note)}` : ''}</div>
                              </div>
                              <button type="button" class="icon-btn sm ghost danger" data-del-contrib="${esc(c.id)}" title="Remove contribution">
                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                              </button>
                            </div>
                          `).join('')}
                        </div>`}
                  ` : ''}
                </div>
              `;
            }).join('')}
      </section>
    `;

    $('#add-goal-btn').addEventListener('click', () => openGoalModal());
    const eg = $('#empty-goal-btn');
    if (eg) eg.addEventListener('click', () => openGoalModal());
    $$('[data-edit-goal]').forEach((b) => b.addEventListener('click', () => {
      const g = state.goals.find((x) => x.id === b.dataset.editGoal);
      if (g) openGoalModal(g);
    }));
    $$('[data-del-goal]').forEach((b) => b.addEventListener('click', async () => {
      const g = state.goals.find((x) => x.id === b.dataset.delGoal);
      if (!g) return;
      const ok = await confirmDialog({
        title: 'Delete Savings Goal?',
        message: `Delete "${g.name}" and all its recorded contributions?`,
        confirmText: 'Delete'
      });
      if (!ok) return;
      try {
        const { error } = await sb.from('savings_goals').delete().eq('id', g.id).eq('user_id', state.user.id);
        if (error) throw error;
        toast('Goal deleted.', 'success');
        await loadPersonalData();
        renderVault();
      } catch (err) {
        toast(err.message || 'Could not delete goal.', 'error');
      }
    }));
    $$('[data-add-contrib]').forEach((b) => b.addEventListener('click', () => {
      const g = state.goals.find((x) => x.id === b.dataset.addContrib);
      if (g) openContribModal(g);
    }));
    $$('[data-toggle-contribs]').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.toggleContribs;
      state.expandedGoals[id] = !state.expandedGoals[id];
      renderVault();
    }));
    $$('[data-del-contrib]').forEach((b) => b.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: 'Delete Contribution?',
        message: 'Remove this contribution from the savings goal?',
        confirmText: 'Remove'
      });
      if (!ok) return;
      try {
        const { error } = await sb.from('savings_contributions').delete().eq('id', b.dataset.delContrib).eq('user_id', state.user.id);
        if (error) throw error;
        toast('Contribution removed.', 'success');
        await loadPersonalData();
        renderVault();
      } catch (err) {
        toast(err.message || 'Could not delete contribution.', 'error');
      }
    }));
  }

  function openGoalModal(existing = null) {
    const isEdit = Boolean(existing);
    openModal(isEdit ? 'Edit Savings Goal' : 'New Savings Goal', `
      <form id="goal-form" class="form-stack" novalidate>
        <div class="form-group">
          <label for="goal-name">Goal Name</label>
          <input id="goal-name" type="text" maxlength="80" placeholder="e.g. Emergency Fund, New Laptop" value="${existing ? esc(existing.name) : ''}" required />
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label for="goal-target">Target Amount (₹)</label>
            <input id="goal-target" type="number" step="0.01" min="1" placeholder="50000" value="${existing ? esc(existing.target_amount) : ''}" required />
          </div>
          <div class="form-group">
            <label for="goal-date">Target Date (optional)</label>
            <input id="goal-date" type="date" value="${existing?.target_date ? esc(existing.target_date) : ''}" />
          </div>
        </div>
        <div class="form-group">
          <label for="goal-note">Note (optional)</label>
          <input id="goal-note" type="text" maxlength="120" placeholder="Why this matters..." value="${existing ? esc(existing.note) : ''}" />
        </div>
        <div id="goal-error" class="form-error hidden"></div>
        <button type="submit" class="btn btn-primary btn-block" id="goal-save-btn">${isEdit ? 'Save Changes' : 'Create Goal'}</button>
      </form>
    `);

    $('#goal-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('#goal-name').value.trim();
      const target_amount = M.round2(parseFloat($('#goal-target').value));
      const target_date = $('#goal-date').value || null;
      const note = $('#goal-note').value.trim();
      const errEl = $('#goal-error');
      const saveBtn = $('#goal-save-btn');
      showInlineError(errEl, '');

      if (!name) return showInlineError(errEl, 'Please enter a goal name.');
      if (!Number.isFinite(target_amount) || target_amount <= 0) return showInlineError(errEl, 'Enter a valid target amount.');

      setButtonLoading(saveBtn, true);
      try {
        if (isEdit) {
          const { error } = await sb.from('savings_goals')
            .update({ name, target_amount, target_date, note })
            .eq('id', existing.id)
            .eq('user_id', state.user.id);
          if (error) throw error;
          toast('Goal updated.', 'success');
        } else {
          const { error } = await sb.from('savings_goals')
            .insert({ user_id: state.user.id, name, target_amount, target_date, note });
          if (error) throw error;
          toast('Savings goal created!', 'success');
        }
        closeModal();
        await loadPersonalData();
        renderVault();
      } catch (err) {
        showInlineError(errEl, err.message || 'Could not save goal.');
        setButtonLoading(saveBtn, false);
      }
    });
  }

  function openContribModal(goal) {
    openModal(`Add Funds — ${goal.name}`, `
      <form id="contrib-form" class="form-stack" novalidate>
        <div class="form-row-2">
          <div class="form-group">
            <label for="contrib-amount">Amount (₹)</label>
            <input id="contrib-amount" type="number" step="0.01" min="0.01" placeholder="1000" required />
          </div>
          <div class="form-group">
            <label for="contrib-date">Date</label>
            <input id="contrib-date" type="date" value="${M.todayIST()}" required />
          </div>
        </div>
        <div class="form-group">
          <label for="contrib-note">Note (optional)</label>
          <input id="contrib-note" type="text" maxlength="120" placeholder="e.g. Monthly stash" />
        </div>
        <div id="contrib-error" class="form-error hidden"></div>
        <button type="submit" class="btn btn-success btn-block" id="contrib-save-btn">Save Contribution</button>
      </form>
    `);

    $('#contrib-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const amount = M.round2(parseFloat($('#contrib-amount').value));
      const contribution_date = $('#contrib-date').value;
      const note = $('#contrib-note').value.trim();
      const errEl = $('#contrib-error');
      const saveBtn = $('#contrib-save-btn');
      showInlineError(errEl, '');

      if (!Number.isFinite(amount) || amount <= 0) return showInlineError(errEl, 'Enter a valid amount > 0.');

      setButtonLoading(saveBtn, true);
      try {
        const { error } = await sb.from('savings_contributions')
          .insert({ user_id: state.user.id, goal_id: goal.id, amount, contribution_date, note });
        if (error) throw error;
        state.expandedGoals[goal.id] = true;
        closeModal();
        toast(`Added ${M.formatINR(amount)} to ${goal.name}!`, 'success');
        await loadPersonalData();
        renderVault();
      } catch (err) {
        showInlineError(errEl, err.message || 'Could not add contribution.');
        setButtonLoading(saveBtn, false);
      }
    });
  }

  // --- 4. Monthly Insights ---
  function shiftMonth(ym, delta) {
    const [y, m] = ym.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1 + delta, 1));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  function renderInsights() {
    const ym = state.insightsMonth;
    const monthTx = state.transactions.filter((t) => (t.tx_date || '').startsWith(ym));
    const expTx = monthTx.filter((t) => t.type === 'expense');
    const incTx = monthTx.filter((t) => t.type === 'income');

    const totalSpent = expTx.reduce((s, t) => s + Number(t.amount || 0), 0);
    const totalIncome = incTx.reduce((s, t) => s + Number(t.amount || 0), 0);
    const days = M.daysElapsedInMonthIST(ym);
    const dailyAvg = totalSpent / days;

    const byCat = {};
    expTx.forEach((t) => {
      byCat[t.category] = (byCat[t.category] || 0) + Number(t.amount || 0);
    });
    const catEntries = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
    const topCat = catEntries[0] || null;
    const monthLabel = M.formatMonthLabel(ym);

    const summarySentence = totalSpent > 0
      ? `In ${monthLabel}, you spent ${M.formatINR(totalSpent)} across ${days} day${days === 1 ? '' : 's'} (averaging ${M.formatINR(dailyAvg)}/day). Your highest category was ${topCat[0]} at ${((topCat[1] / totalSpent) * 100).toFixed(0)}% (${M.formatINR(topCat[1])}). ${
          totalIncome > 0
            ? (totalIncome >= totalSpent
                ? `You stayed within your income with ${M.formatINR(totalIncome - totalSpent)} left over.`
                : `Your expenses exceeded your income by ${M.formatINR(totalSpent - totalIncome)}.`)
            : ''
        }`
      : `No personal expenses recorded for ${monthLabel} yet. Add transactions or scan a bill to unlock spending insights.`;

    dom.main.innerHTML = `
      <section class="page-header">
        <div>
          <h1 class="page-title">Monthly Insights</h1>
          <p class="muted-text">Personal spending breakdown (excludes Circles &amp; Vault).</p>
        </div>
        <button type="button" class="btn btn-secondary btn-sm" data-nav="dashboard">← Home</button>
      </section>

      <section class="month-nav">
        <button type="button" class="icon-btn sm" id="ins-prev-btn" aria-label="Previous month">‹</button>
        <span class="month-nav-label">${esc(monthLabel)}</span>
        <button type="button" class="icon-btn sm" id="ins-next-btn" aria-label="Next month">›</button>
      </section>

      <section class="kpi-row">
        <div class="kpi-card kpi-expense">
          <span class="kpi-label">Spent</span>
          <span class="kpi-value negative">${esc(M.formatINRCompact(totalSpent))}</span>
          <span class="kpi-sub">${expTx.length} expenses</span>
        </div>
        <div class="kpi-card kpi-amber">
          <span class="kpi-label">Top Cat</span>
          <span class="kpi-value amber" style="font-size:clamp(12px,3.6vw,16px);">${topCat ? esc(topCat[0]) : '—'}</span>
          <span class="kpi-sub">${topCat ? esc(M.formatINRCompact(topCat[1])) : 'No data'}</span>
        </div>
        <div class="kpi-card kpi-balance">
          <span class="kpi-label">Daily Avg</span>
          <span class="kpi-value accent">${esc(M.formatINRCompact(dailyAvg))}</span>
          <span class="kpi-sub">Over ${days} days</span>
        </div>
      </section>

      <section class="insight-summary">
        ${esc(summarySentence)}
      </section>

      <section class="card" style="display:flex;flex-direction:column;gap:14px;">
        <div class="section-header">
          <h2 class="section-title">Category Breakdown</h2>
          <span class="tiny-text">Income: <strong style="color:var(--green);">${esc(M.formatINR(totalIncome))}</strong></span>
        </div>
        ${catEntries.length === 0
          ? `<p class="muted-text">Nothing to break down for ${esc(monthLabel)}.</p>`
          : catEntries.map(([cat, amt]) => {
              const pct = totalSpent > 0 ? (amt / totalSpent) * 100 : 0;
              return `
                <div class="cat-bar-item">
                  <div class="cat-bar-head">
                    <span>${esc(M.CATEGORY_ICONS[cat] || '🧾')} <strong>${esc(cat)}</strong></span>
                    <span class="tabular">${esc(M.formatINR(amt))} <span class="tiny-text">(${pct.toFixed(0)}%)</span></span>
                  </div>
                  <div class="progress-track">
                    <div class="progress-fill ${cat === topCat?.[0] ? 'red' : 'blue'}" style="width:${pct.toFixed(1)}%;"></div>
                  </div>
                </div>
              `;
            }).join('')}
      </section>
    `;

    $('#ins-prev-btn').addEventListener('click', () => {
      state.insightsMonth = shiftMonth(state.insightsMonth, -1);
      renderInsights();
    });
    $('#ins-next-btn').addEventListener('click', () => {
      state.insightsMonth = shiftMonth(state.insightsMonth, 1);
      renderInsights();
    });
    $('[data-nav="dashboard"]', dom.main).addEventListener('click', () => navigate('dashboard'));
  }

  // --- 5. Bill Scanner (OCR via Tesseract.js — NEVER auto-saves!) ---
  function parseReceiptText(raw) {
    const text = String(raw || '');
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

    // 1. Merchant: first clean line with letters and low noise
    let merchant = '';
    for (const line of lines.slice(0, 6)) {
      if (line.length >= 3 && /[a-zA-Z]{3,}/.test(line) && !/tax\s*invoice|receipt|bill\s*no|gstin|date|time|phone|tel/i.test(line)) {
        merchant = line.replace(/[^a-zA-Z0-9 &.'()-]/g, '').trim().slice(0, 60);
        if (merchant.length >= 3) break;
      }
    }

    // 2. Amount extraction: prefer total / grand total / net payable / amount paid
    const amountCandidates = [];
    const totalRegex = /(?:grand\s*total|net\s*(?:total|amount|payable)|amount\s*(?:due|paid|payable)|total\s*(?:amount|payable|inr|rs)?|bill\s*amount)\s*[:=\-₹rs\.]*\s*(?:rs\.?|inr|₹)?\s*([\d,]+(?:\.\d{1,2})?)/i;
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i].match(totalRegex);
      if (m) {
        const val = parseFloat(m[1].replace(/,/g, ''));
        if (Number.isFinite(val) && val > 0 && val < 10000000) {
          amountCandidates.push({ val, priority: 10 });
          break;
        }
      }
    }

    // Secondary: currency symbol numbers
    const curRegex = /(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d{1,2})?)/gi;
    let cm;
    while ((cm = curRegex.exec(text)) !== null) {
      const val = parseFloat(cm[1].replace(/,/g, ''));
      if (Number.isFinite(val) && val > 0 && val < 10000000) {
        amountCandidates.push({ val, priority: 5 });
      }
    }

    // Fallback: largest decimal number
    const numRegex = /\b(\d{1,6}(?:,\d{3})*\.\d{2})\b/g;
    let nm;
    while ((nm = numRegex.exec(text)) !== null) {
      const val = parseFloat(nm[1].replace(/,/g, ''));
      if (Number.isFinite(val) && val > 0 && val < 1000000) {
        amountCandidates.push({ val, priority: 1 });
      }
    }

    amountCandidates.sort((a, b) => (b.priority - a.priority) || (b.val - a.val));
    const amount = amountCandidates[0] ? amountCandidates[0].val.toFixed(2) : '';

    // 3. Date extraction (DD/MM/YYYY, DD-MM-YYYY, YYYY-MM-DD, DD Mon YYYY)
    let date = M.todayIST();
    const months = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
    const isoM = text.match(/\b(20\d{2})[\/\-](0?[1-9]|1[0-2])[\/\-](0?[1-9]|[12]\d|3[01])\b/);
    const dmyM = text.match(/\b(0?[1-9]|[12]\d|3[01])[\/\-](0?[1-9]|1[0-2])[\/\-](20\d{2}|\d{2})\b/);
    const monM = text.match(/\b(0?[1-9]|[12]\d|3[01])\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s,\-]*(20\d{2})\b/i);

    if (isoM) {
      date = `${isoM[1]}-${isoM[2].padStart(2, '0')}-${isoM[3].padStart(2, '0')}`;
    } else if (dmyM) {
      const yr = dmyM[3].length === 2 ? `20${dmyM[3]}` : dmyM[3];
      date = `${yr}-${dmyM[2].padStart(2, '0')}-${dmyM[1].padStart(2, '0')}`;
    } else if (monM) {
      const mo = months[monM[2].toLowerCase().slice(0, 3)];
      date = `${monM[3]}-${mo}-${monM[1].padStart(2, '0')}`;
    }

    // 4. Category suggestion
    const lower = text.toLowerCase();
    let category = 'Other';
    if (/(petrol|diesel|fuel|hpcl|bpcl|iocl|indian\s*oil|bharat\s*petroleum|hindustan\s*petroleum|shell|cng|pump|litre|ltr)/.test(lower)) category = 'Petrol';
    else if (/(swiggy|zomato|restaurant|cafe|coffee|chai|pizza|burger|biryani|food|bakery|hotel|dine|tea|starbucks|mcdonald|kfc|domino|blinkit|zepto|instamart)/.test(lower)) category = 'Food';
    else if (/(uber|ola|rapido|irctc|railway|metro|bus|flight|indigo|air\s*india|makemytrip|toll|parking|cab|auto)/.test(lower)) category = 'Travel';
    else if (/(apollo|medplus|pharmacy|chemist|hospital|clinic|doctor|diagnostic|lab|medicine|tablet|health)/.test(lower)) category = 'Health';
    else if (/(electricity|bescom|msedcl|tata\s*power|airtel|jio|vodafone|vi\s|broadband|wifi|recharge|gas\s*bill|water\s*bill|internet)/.test(lower)) category = 'Bills';
    else if (/(amazon|flipkart|myntra|ajio|dmart|reliance\s*smart|bigbasket|store|mart|supermarket|retail|mall|zudio|decathlon)/.test(lower)) category = 'Shopping';
    else if (/(book|tuition|college|school|course|udemy|coursera|exam|fee|stationery|pen|notebook)/.test(lower)) category = 'Education';
    else if (/(bookmyshow|pvr|inox|cinema|movie|netflix|spotify|prime\s*video|hotstar|game|ticket)/.test(lower)) category = 'Entertainment';

    return { amount, date, merchant, category };
  }

  function renderScanner() {
    const o = state.ocr;
    dom.main.innerHTML = `
      <section class="page-header">
        <div>
          <h1 class="page-title">Bill Scanner (OCR)</h1>
          <p class="muted-text">Scan a bill, review every field, then confirm to save.</p>
        </div>
      </section>

      <section class="scan-dropzone">
        ${o.previewUrl
          ? `<img src="${esc(o.previewUrl)}" alt="Receipt preview" class="scan-preview" />`
          : `<div style="font-size:36px;">📸</div>
             <div style="font-weight:700;font-size:15px;">Capture or upload a receipt</div>
             <p class="muted-text" style="max-width:300px;">OCR runs privately right inside your browser using Tesseract.js. Confirmed receipts are stored in your private Supabase bucket.</p>`}
        <div class="btn-row" style="width:100%;max-width:360px;">
          <label class="btn btn-primary" style="cursor:pointer;">
            📷 Camera
            <input type="file" id="ocr-camera-input" accept="image/*" capture="environment" class="hidden" />
          </label>
          <label class="btn btn-secondary" style="cursor:pointer;">
            🖼️ Upload Image
            <input type="file" id="ocr-file-input" accept="image/*" class="hidden" />
          </label>
        </div>
        ${o.file ? `<button type="button" class="btn-link" id="ocr-clear-btn">Clear &amp; retake</button>` : ''}
      </section>

      ${o.scanning ? `
        <section class="card form-stack">
          <div style="display:flex;align-items:center;justify-content:space-between;font-size:13px;">
            <span style="display:flex;align-items:center;gap:8px;"><span class="spinner sm"></span>${esc(o.status || 'Scanning bill...')}</span>
            <span class="tabular" style="font-weight:700;">${Math.round(o.progress * 100)}%</span>
          </div>
          <div class="progress-track">
            <div class="progress-fill" style="width:${Math.round(o.progress * 100)}%;"></div>
          </div>
        </section>
      ` : ''}

      ${o.reviewReady ? `
        <section class="card form-stack">
          <div class="notice-box">
            <span>🔍</span>
            <span><strong>Review Required:</strong> OCR results are never auto-saved. Verify the details below and click <strong>Confirm &amp; Save</strong>.</span>
          </div>
          <form id="ocr-review-form" class="form-stack" novalidate>
            <div class="form-row-2">
              <div class="form-group">
                <label for="ocr-amount">Amount (₹)</label>
                <input id="ocr-amount" type="number" step="0.01" min="0.01" value="${esc(o.amount)}" placeholder="0.00" required />
              </div>
              <div class="form-group">
                <label for="ocr-date">Date</label>
                <input id="ocr-date" type="date" value="${esc(o.date)}" required />
              </div>
            </div>
            <div class="form-group">
              <label for="ocr-merchant">Merchant / Description</label>
              <input id="ocr-merchant" type="text" maxlength="160" value="${esc(o.merchant)}" placeholder="e.g. Swiggy, HPCL Petrol Pump" required />
            </div>
            <div class="form-group">
              <label for="ocr-category">Suggested Category</label>
              <select id="ocr-category">
                ${M.CATEGORIES.map((c) => `<option value="${esc(c)}" ${c === o.category ? 'selected' : ''}>${esc(M.CATEGORY_ICONS[c] || '')} ${esc(c)}</option>`).join('')}
              </select>
            </div>
            <label style="display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text-secondary);cursor:pointer;${o.category === 'Petrol' ? '' : 'display:none;'}" id="ocr-petrol-wrap">
              <input type="checkbox" id="ocr-sync-petrol" ${o.syncPetrol ? 'checked' : ''} style="width:17px;height:17px;accent-color:var(--blue);" />
              Also log under Petrol Tracker (Me)
            </label>
            <div id="ocr-error" class="form-error hidden"></div>
            <div class="btn-row">
              <button type="button" class="btn btn-secondary" id="ocr-discard-btn">Discard</button>
              <button type="submit" class="btn btn-success" id="ocr-confirm-btn">✓ Confirm &amp; Save</button>
            </div>
          </form>
          ${o.rawText ? `
            <details>
              <summary class="tiny-text" style="cursor:pointer;">View raw OCR text</summary>
              <pre class="raw-ocr-box" style="margin-top:8px;">${esc(o.rawText)}</pre>
            </details>
          ` : ''}
        </section>
      ` : ''}
    `;

    const handleFile = (file) => {
      if (!file) return;
      if (!file.type.startsWith('image/')) {
        return toast('Please select a valid image file.', 'error');
      }
      if (file.size > 10 * 1024 * 1024) {
        return toast('Image must be under 10 MB.', 'error');
      }
      if (state.ocr.previewUrl) URL.revokeObjectURL(state.ocr.previewUrl);
      state.ocr = {
        file,
        previewUrl: URL.createObjectURL(file),
        scanning: true,
        progress: 0,
        status: 'Preparing OCR engine...',
        rawText: '',
        reviewReady: false,
        amount: '',
        date: M.todayIST(),
        merchant: '',
        category: 'Other',
        syncPetrol: false
      };
      renderScanner();
      runOCR(file);
    };

    $('#ocr-camera-input').addEventListener('change', (e) => handleFile(e.target.files?.[0]));
    $('#ocr-file-input').addEventListener('change', (e) => handleFile(e.target.files?.[0]));
    const clearBtn = $('#ocr-clear-btn');
    if (clearBtn) clearBtn.addEventListener('click', resetOCR);
    const discBtn = $('#ocr-discard-btn');
    if (discBtn) discBtn.addEventListener('click', resetOCR);

    const catSel = $('#ocr-category');
    if (catSel) {
      catSel.addEventListener('change', () => {
        state.ocr.category = catSel.value;
        $('#ocr-petrol-wrap').style.display = catSel.value === 'Petrol' ? 'flex' : 'none';
      });
    }

    const reviewForm = $('#ocr-review-form');
    if (reviewForm) {
      reviewForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const amount = M.round2(parseFloat($('#ocr-amount').value));
        const tx_date = $('#ocr-date').value;
        const merchant = $('#ocr-merchant').value.trim();
        const category = $('#ocr-category').value;
        const syncPetrol = category === 'Petrol' && Boolean($('#ocr-sync-petrol')?.checked);
        const errEl = $('#ocr-error');
        const btn = $('#ocr-confirm-btn');
        showInlineError(errEl, '');

        if (!Number.isFinite(amount) || amount <= 0) return showInlineError(errEl, 'Enter a valid amount > 0.');
        if (!tx_date) return showInlineError(errEl, 'Choose a receipt date.');
        if (!merchant) return showInlineError(errEl, 'Enter merchant or description.');

        setButtonLoading(btn, true, 'Uploading & saving...');
        try {
          // 1. Upload image to private `receipts` bucket scoped by auth.uid()/
          const ext = (state.ocr.file.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
          const safeName = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
          const storagePath = `${state.user.id}/${safeName}`;

          const { error: upErr } = await sb.storage
            .from('receipts')
            .upload(storagePath, state.ocr.file, {
              contentType: state.ocr.file.type || 'image/jpeg',
              upsert: false
            });
          if (upErr) throw upErr;

          // 2. Insert receipt metadata row
          const { data: rec, error: recErr } = await sb.from('receipts')
            .insert({
              user_id: state.user.id,
              storage_path: storagePath,
              file_name: state.ocr.file.name || safeName,
              mime_type: state.ocr.file.type || 'image/jpeg',
              file_size: state.ocr.file.size || null,
              ocr_raw_text: state.ocr.rawText || null,
              extracted_amount: amount,
              extracted_date: tx_date,
              extracted_merchant: merchant
            })
            .select('id')
            .single();
          if (recErr) throw recErr;

          // 3. Save transaction linked to receipt_id
          if (syncPetrol) {
            const { data: pe, error: peErr } = await sb.from('petrol_entries')
              .insert({
                user_id: state.user.id,
                person_name: 'Me',
                amount,
                entry_date: tx_date,
                note: merchant
              })
              .select('id')
              .single();
            if (peErr) throw peErr;

            // Attach receipt_id onto the trigger-synced personal_transactions row
            await sb.from('personal_transactions')
              .update({ receipt_id: rec.id, description: merchant })
              .eq('petrol_entry_id', pe.id)
              .eq('user_id', state.user.id);
          } else {
            const { error: txErr } = await sb.from('personal_transactions')
              .insert({
                user_id: state.user.id,
                type: 'expense',
                amount,
                category,
                description: merchant,
                tx_date,
                receipt_id: rec.id
              });
            if (txErr) throw txErr;
          }

          resetOCR(false);
          await loadPersonalData();
          toast('Receipt uploaded & expense saved!', 'success');
          navigate('dashboard');
        } catch (err) {
          showInlineError(errEl, err.message || 'Failed to upload receipt and save.');
          setButtonLoading(btn, false);
        }
      });
    }
  }

  function resetOCR(shouldRender = true) {
    if (state.ocr.previewUrl) URL.revokeObjectURL(state.ocr.previewUrl);
    state.ocr = {
      file: null, previewUrl: null, scanning: false, progress: 0, status: '',
      rawText: '', reviewReady: false, amount: '', date: M.todayIST(),
      merchant: '', category: 'Other', syncPetrol: false
    };
    if (shouldRender && state.route === 'scanner') renderScanner();
  }

  async function runOCR(file) {
    try {
      // Wait briefly if deferred Tesseract script is still loading
      let attempts = 0;
      while (!window.Tesseract && attempts < 20) {
        await new Promise((r) => setTimeout(r, 250));
        attempts++;
      }
      if (!window.Tesseract) {
        throw new Error('OCR library failed to load. Check your internet connection.');
      }

      const result = await window.Tesseract.recognize(file, 'eng', {
        logger: (m) => {
          if (state.route !== 'scanner' || !state.ocr.scanning) return;
          if (typeof m.progress === 'number') state.ocr.progress = m.progress;
          if (m.status) state.ocr.status = m.status;
          const bar = $('.progress-fill');
          if (bar) bar.style.width = `${Math.round(state.ocr.progress * 100)}%`;
        }
      });

      const rawText = result?.data?.text || '';
      const parsed = parseReceiptText(rawText);

      state.ocr.scanning = false;
      state.ocr.progress = 1;
      state.ocr.rawText = rawText;
      state.ocr.amount = parsed.amount;
      state.ocr.date = parsed.date;
      state.ocr.merchant = parsed.merchant;
      state.ocr.category = parsed.category;
      state.ocr.syncPetrol = parsed.category === 'Petrol';
      state.ocr.reviewReady = true;

      if (state.route === 'scanner') renderScanner();
      toast('Scan complete — please review before saving.', 'info');
    } catch (err) {
      console.error('OCR error:', err);
      state.ocr.scanning = false;
      state.ocr.reviewReady = true; // Still let user enter fields manually & upload receipt
      if (state.route === 'scanner') renderScanner();
      toast('OCR could not read text cleanly. You can enter details manually.', 'error', 4500);
    }
  }

  // --- 6. Money Circles (List & Active Circle Workspace) ---
  function computeCircleBalances() {
    const { members, expenses, splits, settlements } = state.circleDetail;
    const net = {}; // user_id -> net balance (+ means others owe them, - means they owe others)

    members.forEach((m) => { net[m.user_id] = 0; });

    expenses.forEach((e) => {
      const amt = Number(e.amount) || 0;
      net[e.paid_by] = (net[e.paid_by] || 0) + amt;
    });

    splits.forEach((s) => {
      const share = Number(s.share_amount) || 0;
      net[s.user_id] = (net[s.user_id] || 0) - share;
    });

    // When A pays B in a settlement: A's debt decreases (+amt), B's credit decreases (-amt)
    settlements.forEach((st) => {
      const amt = Number(st.amount) || 0;
      net[st.from_user_id] = (net[st.from_user_id] || 0) + amt;
      net[st.to_user_id] = (net[st.to_user_id] || 0) - amt;
    });

    // Round tiny floating noise
    Object.keys(net).forEach((uid) => {
      net[uid] = M.round2(net[uid]);
      if (Math.abs(net[uid]) < 0.01) net[uid] = 0;
    });

    // Greedy min-cash-flow simplified settlements
    const debtors = [];
    const creditors = [];
    Object.entries(net).forEach(([uid, bal]) => {
      if (bal < -0.009) debtors.push({ uid, amt: -bal });
      else if (bal > 0.009) creditors.push({ uid, amt: bal });
    });
    debtors.sort((a, b) => b.amt - a.amt);
    creditors.sort((a, b) => b.amt - a.amt);

    const transfers = [];
    let i = 0;
    let j = 0;
    while (i < debtors.length && j < creditors.length) {
      const d = debtors[i];
      const c = creditors[j];
      const pay = M.round2(Math.min(d.amt, c.amt));
      if (pay >= 0.01) {
        transfers.push({ from: d.uid, to: c.uid, amount: pay });
      }
      d.amt = M.round2(d.amt - pay);
      c.amt = M.round2(c.amt - pay);
      if (d.amt < 0.01) i++;
      if (c.amt < 0.01) j++;
    }

    return { net, transfers };
  }

  function renderCircles() {
    if (!state.activeCircleId) {
      return renderCirclesList();
    }
    renderActiveCircle();
  }

  function renderCirclesList() {
    dom.headerSubtitle.textContent = 'Money Circles';
    dom.main.innerHTML = `
      <section class="page-header">
        <div>
          <h1 class="page-title">Money Circles</h1>
          <p class="muted-text">Independent shared expense groups with live sync.</p>
        </div>
        <button type="button" class="btn btn-primary btn-sm" id="circles-new-btn">+ New Circle</button>
      </section>

      ${state.circles.length === 0
        ? `<div class="empty-state">
             <div class="empty-icon">🤝</div>
             <div class="empty-title">No Money Circles yet</div>
             <p class="empty-desc">Create a circle for roommates, trips, or friends. Split bills equally, by custom amount, or by percentage.</p>
             <button type="button" class="btn btn-primary btn-sm" id="circles-empty-new">+ Create Your First Circle</button>
           </div>`
        : `<div class="item-list">
            ${state.circles.map((c) => `
              <div class="list-item" style="cursor:pointer;" data-enter-circle="${esc(c.id)}">
                <div class="member-avatar" style="width:42px;height:42px;font-size:14px;">${esc(M.initials(c.name))}</div>
                <div class="item-body">
                  <div class="item-title">${esc(c.name)}</div>
                  <div class="item-meta">
                    <span>${c.member_count} member${c.member_count === 1 ? '' : 's'}</span>
                    <span>•</span>
                    <span class="badge ${c.role === 'owner' ? 'badge-purple' : c.role === 'admin' ? 'badge-blue' : 'badge-muted'}">${esc(c.role)}</span>
                  </div>
                </div>
                <span style="color:var(--text-muted);font-size:20px;">›</span>
              </div>
            `).join('')}
          </div>`}
    `;

    $('#circles-new-btn').addEventListener('click', () => openCircleModal());
    const en = $('#circles-empty-new');
    if (en) en.addEventListener('click', () => openCircleModal());
    $$('[data-enter-circle]').forEach((el) => {
      el.addEventListener('click', () => openCircle(el.dataset.enterCircle));
    });
  }

  function renderActiveCircle() {
    const circle = state.circles.find((c) => c.id === state.activeCircleId);
    if (!circle) {
      state.activeCircleId = null;
      teardownRealtime();
      return renderCirclesList();
    }

    dom.headerSubtitle.textContent = circle.name;

    if (state.circleLoading) {
      dom.main.innerHTML = `<div class="loading-box"><div class="spinner"></div><span>Loading ${esc(circle.name)}...</span></div>`;
      return;
    }

    const { members, expenses, splits, settlements, invitations } = state.circleDetail;
    const myMembership = members.find((m) => m.user_id === state.user.id);
    const isOwner = myMembership?.role === 'owner';
    const isAdmin = isOwner || myMembership?.role === 'admin';
    const { net, transfers } = computeCircleBalances();
    const myNet = net[state.user.id] || 0;
    const totalCircleSpend = expenses.reduce((s, e) => s + Number(e.amount || 0), 0);

    let tabHtml = '';
    if (state.activeCircleTab === 'expenses') {
      tabHtml = renderCircleExpensesTab(expenses, splits, isAdmin);
    } else if (state.activeCircleTab === 'balances') {
      tabHtml = renderCircleBalancesTab(net, transfers, settlements, isAdmin);
    } else if (state.activeCircleTab === 'members') {
      tabHtml = renderCircleMembersTab(members, isOwner, isAdmin);
    } else if (state.activeCircleTab === 'invite') {
      tabHtml = renderCircleInviteTab(circle, invitations, isOwner, isAdmin);
    }

    dom.main.innerHTML = `
      <section style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
        <button type="button" class="btn btn-secondary btn-xs" id="back-circles-btn">← Circles</button>
        <span class="live-dot">Live</span>
      </section>

      <section class="card card-tight">
        <div class="section-header">
          <div style="min-width:0;">
            <h1 style="margin:0;font-size:19px;font-weight:800;">${esc(circle.name)}</h1>
            ${circle.description ? `<p class="tiny-text" style="margin:2px 0 0;">${esc(circle.description)}</p>` : ''}
          </div>
          <button type="button" class="btn btn-primary btn-sm" id="add-circle-exp-btn">+ Expense</button>
        </div>
        <div class="kpi-row" style="margin-top:12px;">
          <div class="kpi-card kpi-balance" style="padding:9px 8px;">
            <span class="kpi-label">Total</span>
            <span class="kpi-value accent" style="font-size:14.5px;">${esc(M.formatINRCompact(totalCircleSpend))}</span>
          </div>
          <div class="kpi-card ${myNet >= 0 ? 'kpi-income' : 'kpi-expense'}" style="padding:9px 8px;">
            <span class="kpi-label">Your Net</span>
            <span class="kpi-value ${myNet > 0 ? 'positive' : myNet < 0 ? 'negative' : ''}" style="font-size:14.5px;">${myNet > 0 ? '+' : ''}${esc(M.formatINRCompact(myNet))}</span>
          </div>
          <div class="kpi-card kpi-amber" style="padding:9px 8px;">
            <span class="kpi-label">Members</span>
            <span class="kpi-value amber" style="font-size:14.5px;">${members.length}</span>
          </div>
        </div>
      </section>

      <div class="segmented-control">
        <button type="button" class="seg-btn ${state.activeCircleTab === 'expenses' ? 'active' : ''}" data-ctab="expenses" style="font-size:12px;">Expenses</button>
        <button type="button" class="seg-btn ${state.activeCircleTab === 'balances' ? 'active' : ''}" data-ctab="balances" style="font-size:12px;">Balances</button>
        <button type="button" class="seg-btn ${state.activeCircleTab === 'members' ? 'active' : ''}" data-ctab="members" style="font-size:12px;">Members</button>
        <button type="button" class="seg-btn ${state.activeCircleTab === 'invite' ? 'active' : ''}" data-ctab="invite" style="font-size:12px;">${isAdmin ? 'Invite' : 'Info'}</button>
      </div>

      ${tabHtml}
    `;

    $('#back-circles-btn').addEventListener('click', () => {
      state.activeCircleId = null;
      teardownRealtime();
      renderCirclesList();
    });
    $('#add-circle-exp-btn').addEventListener('click', () => openCircleExpenseModal());
    $$('[data-ctab]').forEach((b) => b.addEventListener('click', () => {
      state.activeCircleTab = b.dataset.ctab;
      renderActiveCircle();
    }));

    bindActiveCircleTabEvents(circle, isOwner, isAdmin);
  }

  function renderCircleExpensesTab(expenses, splits, isAdmin) {
    if (expenses.length === 0) {
      return `<div class="empty-state">
        <div class="empty-icon">🧾</div>
        <div class="empty-title">No shared expenses yet</div>
        <p class="empty-desc">Add the first shared expense and split it equally, by custom amounts, or by percentage.</p>
      </div>`;
    }
    return `<div class="item-list">
      ${expenses.map((e) => {
        const expSplits = splits.filter((s) => s.expense_id === e.id);
        const mySplit = expSplits.find((s) => s.user_id === state.user.id);
        const canManage = isAdmin || e.created_by === state.user.id;
        return `
          <div class="list-item">
            <div class="item-icon blue">${esc(M.CATEGORY_ICONS[e.category] || '🧾')}</div>
            <div class="item-body">
              <div class="item-title">${esc(e.description)}</div>
              <div class="item-meta">
                <span>Paid by <strong>${esc(getUserShortName(e.paid_by))}</strong></span>
                <span>•</span>
                <span>${esc(M.formatDateIST(e.expense_date))}</span>
                <span class="badge badge-muted">${esc(e.split_method)}</span>
              </div>
              ${mySplit ? `<div class="tiny-text" style="margin-top:2px;">Your share: ${esc(M.formatINR(mySplit.share_amount))}</div>` : ''}
            </div>
            <div class="item-right">
              <div class="item-amount">${esc(M.formatINR(e.amount))}</div>
              ${canManage ? `
                <div class="item-actions">
                  <button type="button" class="icon-btn sm ghost" data-edit-cexp="${esc(e.id)}" title="Edit">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
                  </button>
                  <button type="button" class="icon-btn sm ghost danger" data-del-cexp="${esc(e.id)}" title="Delete">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
                  </button>
                </div>
              ` : ''}
            </div>
          </div>
        `;
      }).join('')}
    </div>`;
  }

  function renderCircleBalancesTab(net, transfers, settlements, isAdmin) {
    const netEntries = Object.entries(net).sort((a, b) => b[1] - a[1]);
    return `
      <section class="card form-stack">
        <h3 class="section-title">Simplified Settlements</h3>
        ${transfers.length === 0
          ? `<div class="badge badge-green" style="align-self:flex-start;padding:6px 12px;font-size:12.5px;">✓ All settled up!</div>`
          : transfers.map((t, idx) => `
              <div class="settlement-card">
                <div class="settlement-flow">
                  <strong>${esc(getUserShortName(t.from))}</strong>
                  <span style="color:var(--text-muted);"> pays </span>
                  <strong>${esc(getUserShortName(t.to))}</strong>
                  <div style="font-size:15px;font-weight:800;color:var(--amber);margin-top:2px;" class="tabular">${esc(M.formatINR(t.amount))}</div>
                </div>
                <button type="button" class="btn btn-success btn-xs" data-settle-idx="${idx}">Mark as Settled</button>
              </div>
            `).join('')}
      </section>

      <section class="card form-stack">
        <h3 class="section-title">Member Net Balances</h3>
        ${netEntries.map(([uid, bal]) => `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 0;border-bottom:1px solid var(--border);">
            <span style="font-size:13.5px;font-weight:500;">${esc(getUserName(uid))}</span>
            <span class="tabular" style="font-size:13.5px;font-weight:700;color:${bal > 0 ? 'var(--green)' : bal < 0 ? '#f87171' : 'var(--text-secondary)'};">
              ${bal > 0 ? `gets ${esc(M.formatINR(bal))}` : bal < 0 ? `owes ${esc(M.formatINR(-bal))}` : 'settled'}
            </span>
          </div>
        `).join('')}
      </section>

      <section class="card form-stack">
        <h3 class="section-title">Settlement History</h3>
        ${settlements.length === 0
          ? `<p class="tiny-text">No settlements recorded yet.</p>`
          : settlements.map((s) => `
              <div class="contrib-item">
                <div>
                  <div><strong>${esc(getUserShortName(s.from_user_id))}</strong> paid <strong>${esc(getUserShortName(s.to_user_id))}</strong> <span style="color:var(--green);font-weight:700;">${esc(M.formatINR(s.amount))}</span></div>
                  <div class="tiny-text">${esc(M.formatDateIST(s.settled_at))}${s.note ? ` • ${esc(s.note)}` : ''}</div>
                </div>
                ${(isAdmin || s.created_by === state.user.id) ? `
                  <button type="button" class="icon-btn sm ghost danger" data-del-settlement="${esc(s.id)}" title="Undo settlement">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                  </button>
                ` : ''}
              </div>
            `).join('')}
      </section>
    `;
  }

  function renderCircleMembersTab(members, isOwner, isAdmin) {
    return `<div class="item-list">
      ${members.map((m) => {
        const isMe = m.user_id === state.user.id;
        const canRemove = (isAdmin && m.role !== 'owner' && !isMe) || (isMe && m.role !== 'owner');
        const canToggleAdmin = isOwner && m.role !== 'owner';
        return `
          <div class="list-item">
            <div class="member-avatar">${esc(M.initials(getUserShortName(m.user_id)))}</div>
            <div class="item-body">
              <div class="item-title">${esc(getUserName(m.user_id))}</div>
              <div class="item-meta">
                <span class="badge ${m.role === 'owner' ? 'badge-purple' : m.role === 'admin' ? 'badge-blue' : 'badge-muted'}">${esc(m.role)}</span>
                <span>Joined ${esc(M.formatDateIST(m.joined_at))}</span>
              </div>
            </div>
            <div class="item-actions">
              ${canToggleAdmin ? `
                <button type="button" class="btn btn-secondary btn-xs" data-role-uid="${esc(m.user_id)}" data-role-next="${m.role === 'admin' ? 'member' : 'admin'}">
                  ${m.role === 'admin' ? 'Demote' : 'Make Admin'}
                </button>
              ` : ''}
              ${canRemove ? `
                <button type="button" class="btn btn-danger btn-xs" data-remove-uid="${esc(m.user_id)}">
                  ${isMe ? 'Leave' : 'Remove'}
                </button>
              ` : ''}
            </div>
          </div>
        `;
      }).join('')}
    </div>`;
  }

  function renderCircleInviteTab(circle, invitations, isOwner, isAdmin) {
    if (!isAdmin) {
      return `<section class="card form-stack">
        <h3 class="section-title">${esc(circle.name)}</h3>
        <p class="muted-text">${esc(circle.description || 'Shared Money Circle')}</p>
        <p class="tiny-text">Only circle admins and the owner can generate or revoke invite links, rename the circle, or remove members.</p>
      </section>`;
    }

    const activeInv = invitations.find((inv) => !inv.revoked && new Date(inv.expires_at) > new Date() && inv.uses_count < inv.max_uses);
    const inviteUrl = activeInv ? M.buildInviteUrl(activeInv.token) : '';
    const waText = activeInv
      ? `Join my "${circle.name}" Money Circle on MoneyOS to track and split expenses together:\n${inviteUrl}`
      : '';

    return `
      <section class="card form-stack">
        <div class="section-header">
          <h3 class="section-title">Invite Link</h3>
          ${activeInv ? `<span class="badge badge-green">Active</span>` : `<span class="badge badge-muted">None</span>`}
        </div>
        ${activeInv ? `
          <div class="invite-link-box" id="active-invite-url">${esc(inviteUrl)}</div>
          <div class="tiny-text">
            Uses: <strong>${activeInv.uses_count} / ${activeInv.max_uses}</strong> • Expires: ${esc(M.formatDateIST(activeInv.expires_at))}
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-primary btn-sm" id="copy-invite-btn">📋 Copy Link</button>
            <a class="btn btn-whatsapp btn-sm" href="https://wa.me/?text=${encodeURIComponent(waText)}" target="_blank" rel="noopener">💬 WhatsApp</a>
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-secondary btn-sm" id="regen-invite-btn">↻ Regenerate</button>
            <button type="button" class="btn btn-danger btn-sm" id="revoke-invite-btn">Revoke Link</button>
          </div>
        ` : `
          <p class="muted-text">Generate a secure invite link to add friends to <strong>${esc(circle.name)}</strong>.</p>
          <button type="button" class="btn btn-primary btn-block" id="create-invite-btn">+ Generate Invite Link</button>
        `}
      </section>

      <section class="card form-stack">
        <h3 class="section-title">Admin Settings</h3>
        <form id="circle-rename-form" class="form-stack">
          <div class="form-group">
            <label for="circle-edit-name">Circle Name</label>
            <input id="circle-edit-name" type="text" maxlength="60" value="${esc(circle.name)}" required />
          </div>
          <div class="form-group">
            <label for="circle-edit-desc">Description</label>
            <input id="circle-edit-desc" type="text" maxlength="160" value="${esc(circle.description || '')}" />
          </div>
          <button type="submit" class="btn btn-secondary btn-sm" id="circle-rename-btn">Save Circle Info</button>
        </form>
        ${isOwner ? `
          <div class="divider"></div>
          <div>
            <div class="tiny-text" style="margin-bottom:8px;">Danger Zone — Deleting a circle permanently removes all its expenses, splits, invites, and settlements.</div>
            <button type="button" class="btn btn-danger btn-sm" id="delete-circle-btn">Delete Circle</button>
          </div>
        ` : ''}
      </section>
    `;
  }

  function bindActiveCircleTabEvents(circle, isOwner, isAdmin) {
    // Expenses tab
    $$('[data-edit-cexp]').forEach((b) => b.addEventListener('click', () => {
      const exp = state.circleDetail.expenses.find((x) => x.id === b.dataset.editCexp);
      if (exp) openCircleExpenseModal(exp);
    }));
    $$('[data-del-cexp]').forEach((b) => b.addEventListener('click', async () => {
      const exp = state.circleDetail.expenses.find((x) => x.id === b.dataset.delCexp);
      if (!exp) return;
      const ok = await confirmDialog({
        title: 'Delete Shared Expense?',
        message: `Delete "${exp.description}" (${M.formatINR(exp.amount)}) from ${circle.name}?`,
        confirmText: 'Delete'
      });
      if (!ok) return;
      try {
        const { error } = await sb.from('circle_expenses').delete().eq('id', exp.id);
        if (error) throw error;
        toast('Expense deleted.', 'success');
        await loadCircleDetail(circle.id);
      } catch (err) {
        toast(err.message || 'Could not delete expense.', 'error');
      }
    }));

    // Balances tab
    const { transfers } = computeCircleBalances();
    $$('[data-settle-idx]').forEach((b) => b.addEventListener('click', async () => {
      const t = transfers[Number(b.dataset.settleIdx)];
      if (!t) return;
      const ok = await confirmDialog({
        title: 'Mark as Settled?',
        message: `Record that ${getUserShortName(t.from)} paid ${getUserShortName(t.to)} ${M.formatINR(t.amount)}?`,
        confirmText: 'Mark Settled',
        danger: false
      });
      if (!ok) return;
      try {
        const { error } = await sb.from('settlements').insert({
          circle_id: circle.id,
          from_user_id: t.from,
          to_user_id: t.to,
          amount: t.amount,
          note: 'Settled via MoneyOS',
          created_by: state.user.id
        });
        if (error) throw error;
        toast('Settlement recorded!', 'success');
        await loadCircleDetail(circle.id);
      } catch (err) {
        toast(err.message || 'Could not record settlement.', 'error');
      }
    }));

    $$('[data-del-settlement]').forEach((b) => b.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: 'Undo Settlement?',
        message: 'Remove this settlement record and recalculate balances?',
        confirmText: 'Remove'
      });
      if (!ok) return;
      try {
        const { error } = await sb.from('settlements').delete().eq('id', b.dataset.delSettlement);
        if (error) throw error;
        toast('Settlement removed.', 'success');
        await loadCircleDetail(circle.id);
      } catch (err) {
        toast(err.message || 'Could not remove settlement.', 'error');
      }
    }));

    // Members tab
    $$('[data-role-uid]').forEach((b) => b.addEventListener('click', async () => {
      const uid = b.dataset.roleUid;
      const nextRole = b.dataset.roleNext;
      try {
        const { error } = await sb.from('circle_members')
          .update({ role: nextRole })
          .eq('circle_id', circle.id)
          .eq('user_id', uid);
        if (error) throw error;
        toast(`Member role updated to ${nextRole}.`, 'success');
        await loadCircleDetail(circle.id);
      } catch (err) {
        toast(err.message || 'Could not update role.', 'error');
      }
    }));

    $$('[data-remove-uid]').forEach((b) => b.addEventListener('click', async () => {
      const uid = b.dataset.removeUid;
      const isMe = uid === state.user.id;
      const ok = await confirmDialog({
        title: isMe ? 'Leave Circle?' : 'Remove Member?',
        message: isMe
          ? `Leave "${circle.name}"? You will need a new invite link to rejoin.`
          : `Remove ${getUserShortName(uid)} from "${circle.name}"? Past expenses remain intact.`,
        confirmText: isMe ? 'Leave' : 'Remove'
      });
      if (!ok) return;
      try {
        const { error } = await sb.from('circle_members')
          .delete()
          .eq('circle_id', circle.id)
          .eq('user_id', uid);
        if (error) throw error;
        if (isMe) {
          toast(`Left "${circle.name}".`, 'info');
          state.activeCircleId = null;
          teardownRealtime();
          await loadCircles();
          renderCirclesList();
        } else {
          toast('Member removed.', 'success');
          await loadCircleDetail(circle.id);
        }
      } catch (err) {
        toast(err.message || 'Action failed.', 'error');
      }
    }));

    // Invite / Admin tab
    const copyBtn = $('#copy-invite-btn');
    if (copyBtn) {
      copyBtn.addEventListener('click', async () => {
        const url = $('#active-invite-url').textContent;
        try {
          await navigator.clipboard.writeText(url);
          toast('Invite link copied!', 'success');
        } catch {
          toast('Copy failed — please select and copy the link.', 'error');
        }
      });
    }

    const createInvBtn = $('#create-invite-btn');
    if (createInvBtn) {
      createInvBtn.addEventListener('click', () => regenerateInvite(circle.id, false));
    }
    const regenInvBtn = $('#regen-invite-btn');
    if (regenInvBtn) {
      regenInvBtn.addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: 'Regenerate Invite Link?',
          message: 'This will revoke the previous invite link and generate a new one.',
          confirmText: 'Regenerate',
          danger: false
        });
        if (ok) regenerateInvite(circle.id, true);
      });
    }
    const revokeInvBtn = $('#revoke-invite-btn');
    if (revokeInvBtn) {
      revokeInvBtn.addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: 'Revoke Invite Link?',
          message: 'Anyone using the current link will no longer be able to join.',
          confirmText: 'Revoke'
        });
        if (!ok) return;
        try {
          const { error } = await sb.from('circle_invitations')
            .update({ revoked: true })
            .eq('circle_id', circle.id)
            .eq('revoked', false);
          if (error) throw error;
          toast('Invite link revoked.', 'success');
          await loadCircleDetail(circle.id);
        } catch (err) {
          toast(err.message || 'Could not revoke link.', 'error');
        }
      });
    }

    const renameForm = $('#circle-rename-form');
    if (renameForm) {
      renameForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const name = $('#circle-edit-name').value.trim();
        const description = $('#circle-edit-desc').value.trim();
        if (!name) return toast('Circle name cannot be empty.', 'error');
        const btn = $('#circle-rename-btn');
        setButtonLoading(btn, true);
        try {
          const { error } = await sb.from('circles')
            .update({ name, description })
            .eq('id', circle.id);
          if (error) throw error;
          toast('Circle updated.', 'success');
          await loadCircles();
          renderActiveCircle();
        } catch (err) {
          toast(err.message || 'Could not update circle.', 'error');
          setButtonLoading(btn, false);
        }
      });
    }

    const delCircleBtn = $('#delete-circle-btn');
    if (delCircleBtn && isOwner) {
      delCircleBtn.addEventListener('click', async () => {
        const ok = await confirmDialog({
          title: 'Delete Circle Permanently?',
          message: `All shared expenses, splits, settlements, and invite links in "${circle.name}" will be permanently deleted.`,
          confirmText: 'Delete Circle',
          requireMatch: circle.name
        });
        if (!ok) return;
        try {
          const { error } = await sb.from('circles').delete().eq('id', circle.id);
          if (error) throw error;
          toast(`Deleted "${circle.name}".`, 'success');
          state.activeCircleId = null;
          teardownRealtime();
          await loadCircles();
          renderCirclesList();
        } catch (err) {
          toast(err.message || 'Could not delete circle.', 'error');
        }
      });
    }
  }

  async function regenerateInvite(circleId, revokeOld) {
    try {
      if (revokeOld) {
        await sb.from('circle_invitations')
          .update({ revoked: true })
          .eq('circle_id', circleId)
          .eq('revoked', false);
      }
      // Token is automatically generated in Postgres via default encode(extensions.gen_random_bytes(16), 'hex')
      const { error } = await sb.from('circle_invitations')
        .insert({ circle_id: circleId, created_by: state.user.id });
      if (error) throw error;
      toast('Fresh invite link ready!', 'success');
      await loadCircleDetail(circleId);
    } catch (err) {
      toast(err.message || 'Could not generate invite link.', 'error');
    }
  }

  function openCircleModal() {
    openModal('Create Money Circle', `
      <form id="new-circle-form" class="form-stack" novalidate>
        <div class="form-group">
          <label for="nc-name">Circle Name</label>
          <input id="nc-name" type="text" maxlength="60" placeholder="e.g. Goa Trip, Flat 302, Friends" required />
        </div>
        <div class="form-group">
          <label for="nc-desc">Description (optional)</label>
          <input id="nc-desc" type="text" maxlength="160" placeholder="Shared expenses for..." />
        </div>
        <div id="nc-error" class="form-error hidden"></div>
        <button type="submit" class="btn btn-primary btn-block" id="nc-save-btn">Create Circle</button>
      </form>
    `);

    $('#new-circle-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('#nc-name').value.trim();
      const description = $('#nc-desc').value.trim();
      const errEl = $('#nc-error');
      const btn = $('#nc-save-btn');
      showInlineError(errEl, '');
      if (!name) return showInlineError(errEl, 'Please enter a circle name.');

      setButtonLoading(btn, true, 'Creating...');
      try {
        const { data, error } = await sb.from('circles')
          .insert({ name, description, created_by: state.user.id })
          .select('id, name')
          .single();
        if (error) throw error;
        closeModal();
        toast(`Created "${data.name}"!`, 'success');
        await loadCircles();
        await openCircle(data.id);
      } catch (err) {
        showInlineError(errEl, err.message || 'Could not create circle.');
        setButtonLoading(btn, false);
      }
    });
  }

  function openCircleExpenseModal(existing = null) {
    const isEdit = Boolean(existing);
    const members = state.circleDetail.members;
    const existingSplits = isEdit
      ? state.circleDetail.splits.filter((s) => s.expense_id === existing.id)
      : [];
    const existingMap = {};
    existingSplits.forEach((s) => { existingMap[s.user_id] = s; });

    let method = existing?.split_method || 'equal';
    const paidBy = existing?.paid_by || state.user.id;

    const renderSplitRows = (m) => {
      return members.map((mem) => {
        const es = existingMap[mem.user_id];
        const checked = isEdit ? Boolean(es) : true;
        const val = m === 'percentage'
          ? (es?.share_percentage ?? (checked ? (100 / members.length).toFixed(2) : '0'))
          : (es?.share_amount ?? '');
        return `
          <div class="split-member-row">
            <label>
              <input type="checkbox" class="ce-part-cb" data-uid="${esc(mem.user_id)}" ${checked ? 'checked' : ''} />
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(getUserName(mem.user_id))}</span>
            </label>
            ${m === 'equal'
              ? `<span class="tiny-text tabular ce-eq-preview" data-eq-uid="${esc(mem.user_id)}">₹0</span>`
              : `<input type="number" step="0.01" min="0" class="ce-split-val" data-val-uid="${esc(mem.user_id)}" value="${esc(val)}" placeholder="${m === 'percentage' ? '%' : '₹'}" />`}
          </div>
        `;
      }).join('');
    };

    openModal(isEdit ? 'Edit Shared Expense' : 'Add Shared Expense', `
      <form id="ce-form" class="form-stack" novalidate>
        <div class="form-group">
          <label for="ce-desc">Description</label>
          <input id="ce-desc" type="text" maxlength="120" placeholder="e.g. Dinner, Electricity, Hotel" value="${existing ? esc(existing.description) : ''}" required />
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label for="ce-amount">Amount (₹)</label>
            <input id="ce-amount" type="number" step="0.01" min="0.01" placeholder="0.00" value="${existing ? esc(existing.amount) : ''}" required />
          </div>
          <div class="form-group">
            <label for="ce-date">Date</label>
            <input id="ce-date" type="date" value="${existing ? esc(existing.expense_date) : M.todayIST()}" required />
          </div>
        </div>
        <div class="form-row-2">
          <div class="form-group">
            <label for="ce-paidby">Paid By</label>
            <select id="ce-paidby">
              ${members.map((m) => `<option value="${esc(m.user_id)}" ${m.user_id === paidBy ? 'selected' : ''}>${esc(getUserName(m.user_id))}</option>`).join('')}
            </select>
          </div>
          <div class="form-group">
            <label for="ce-cat">Category</label>
            <select id="ce-cat">
              ${M.CATEGORIES.map((c) => `<option value="${esc(c)}" ${c === (existing?.category || 'Food') ? 'selected' : ''}>${esc(M.CATEGORY_ICONS[c] || '')} ${esc(c)}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="form-group">
          <label>Split Method</label>
          <div class="segmented-control">
            <button type="button" class="seg-btn ${method === 'equal' ? 'active' : ''}" data-smethod="equal">Equal</button>
            <button type="button" class="seg-btn ${method === 'custom' ? 'active' : ''}" data-smethod="custom">Custom ₹</button>
            <button type="button" class="seg-btn ${method === 'percentage' ? 'active' : ''}" data-smethod="percentage">Percent %</button>
          </div>
        </div>
        <div class="form-stack" id="ce-split-rows" style="gap:6px;">
          ${renderSplitRows(method)}
        </div>
        <div id="ce-split-summary" class="tiny-text" style="text-align:right;"></div>
        <div id="ce-error" class="form-error hidden"></div>
        <button type="submit" class="btn btn-primary btn-block" id="ce-save-btn">${isEdit ? 'Save Changes' : 'Add Expense'}</button>
      </form>
    `);

    const updateSplitPreview = () => {
      const total = M.round2(parseFloat($('#ce-amount').value) || 0);
      const selectedUids = $$('.ce-part-cb:checked').map((cb) => cb.dataset.uid);
      const sumEl = $('#ce-split-summary');
      if (selectedUids.length === 0) {
        sumEl.textContent = 'Select at least 1 participant.';
        sumEl.style.color = '#f87171';
        return;
      }

      if (method === 'equal') {
        const totalPaise = Math.round(total * 100);
        const base = Math.floor(totalPaise / selectedUids.length);
        let rem = totalPaise - base * selectedUids.length;
        $$('.ce-eq-preview').forEach((sp) => {
          const uid = sp.dataset.eqUid;
          if (!selectedUids.includes(uid)) {
            sp.textContent = '₹0';
          } else {
            const p = base + (rem > 0 ? 1 : 0);
            if (rem > 0) rem--;
            sp.textContent = M.formatINR(p / 100);
          }
        });
        sumEl.textContent = `Split equally across ${selectedUids.length} member${selectedUids.length === 1 ? '' : 's'}`;
        sumEl.style.color = 'var(--text-secondary)';
      } else if (method === 'custom') {
        let s = 0;
        selectedUids.forEach((uid) => {
          s += parseFloat($(`.ce-split-val[data-val-uid="${uid}"]`)?.value || 0) || 0;
        });
        s = M.round2(s);
        const diff = M.round2(total - s);
        sumEl.textContent = `Assigned: ${M.formatINR(s)} / ${M.formatINR(total)}${Math.abs(diff) >= 0.01 ? ` (diff ${M.formatINR(diff)})` : ' ✓'}`;
        sumEl.style.color = Math.abs(diff) < 0.01 ? 'var(--green)' : '#fbbf24';
      } else {
        let p = 0;
        selectedUids.forEach((uid) => {
          p += parseFloat($(`.ce-split-val[data-val-uid="${uid}"]`)?.value || 0) || 0;
        });
        p = M.round2(p);
        sumEl.textContent = `Total: ${p.toFixed(2)}% / 100%${Math.abs(100 - p) < 0.01 ? ' ✓' : ''}`;
        sumEl.style.color = Math.abs(100 - p) < 0.01 ? 'var(--green)' : '#fbbf24';
      }
    };

    const bindRowInputs = () => {
      $$('.ce-part-cb, .ce-split-val').forEach((el) => el.addEventListener('input', updateSplitPreview));
      updateSplitPreview();
    };

    $$('[data-smethod]').forEach((b) => {
      b.addEventListener('click', () => {
        method = b.dataset.smethod;
        $$('[data-smethod]').forEach((x) => x.classList.toggle('active', x === b));
        $('#ce-split-rows').innerHTML = renderSplitRows(method);
        bindRowInputs();
      });
    });
    $('#ce-amount').addEventListener('input', updateSplitPreview);
    bindRowInputs();

    $('#ce-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const description = $('#ce-desc').value.trim();
      const amount = M.round2(parseFloat($('#ce-amount').value));
      const expense_date = $('#ce-date').value;
      const paid_by = $('#ce-paidby').value;
      const category = $('#ce-cat').value;
      const selectedUids = $$('.ce-part-cb:checked').map((cb) => cb.dataset.uid);
      const errEl = $('#ce-error');
      const saveBtn = $('#ce-save-btn');
      showInlineError(errEl, '');

      if (!description) return showInlineError(errEl, 'Enter an expense description.');
      if (!Number.isFinite(amount) || amount <= 0) return showInlineError(errEl, 'Enter a valid amount > 0.');
      if (selectedUids.length === 0) return showInlineError(errEl, 'Select at least 1 participant.');

      // Compute exact splits summing to `amount`
      const splitRows = [];
      if (method === 'equal') {
        const totalPaise = Math.round(amount * 100);
        const base = Math.floor(totalPaise / selectedUids.length);
        let rem = totalPaise - base * selectedUids.length;
        selectedUids.forEach((uid) => {
          const p = base + (rem > 0 ? 1 : 0);
          if (rem > 0) rem--;
          splitRows.push({ user_id: uid, share_amount: p / 100, share_percentage: null });
        });
      } else if (method === 'custom') {
        let sum = 0;
        for (const uid of selectedUids) {
          const val = M.round2(parseFloat($(`.ce-split-val[data-val-uid="${uid}"]`)?.value || 0));
          if (!Number.isFinite(val) || val < 0) return showInlineError(errEl, 'Invalid custom split amount.');
          sum = M.round2(sum + val);
          splitRows.push({ user_id: uid, share_amount: val, share_percentage: null });
        }
        if (Math.abs(amount - sum) >= 0.01) {
          return showInlineError(errEl, `Custom splits sum to ${M.formatINR(sum)}, must equal ${M.formatINR(amount)}.`);
        }
      } else {
        let sumPct = 0;
        let runningPaise = 0;
        const totalPaise = Math.round(amount * 100);
        for (let idx = 0; idx < selectedUids.length; idx++) {
          const uid = selectedUids[idx];
          const pct = M.round2(parseFloat($(`.ce-split-val[data-val-uid="${uid}"]`)?.value || 0));
          if (!Number.isFinite(pct) || pct < 0 || pct > 100) return showInlineError(errEl, 'Invalid percentage value.');
          sumPct = M.round2(sumPct + pct);
          let paise;
          if (idx === selectedUids.length - 1) {
            paise = totalPaise - runningPaise;
          } else {
            paise = Math.round((totalPaise * pct) / 100);
            runningPaise += paise;
          }
          splitRows.push({ user_id: uid, share_amount: paise / 100, share_percentage: pct });
        }
        if (Math.abs(100 - sumPct) >= 0.01) {
          return showInlineError(errEl, `Percentages sum to ${sumPct.toFixed(2)}%, must equal 100%.`);
        }
      }

      setButtonLoading(saveBtn, true);
      try {
        let expenseId = existing?.id;
        if (isEdit) {
          const { error } = await sb.from('circle_expenses')
            .update({ description, amount, expense_date, paid_by, category, split_method: method })
            .eq('id', expenseId);
          if (error) throw error;
          await sb.from('expense_participants').delete().eq('expense_id', expenseId);
          await sb.from('expense_splits').delete().eq('expense_id', expenseId);
        } else {
          const { data: created, error } = await sb.from('circle_expenses')
            .insert({
              circle_id: state.activeCircleId,
              paid_by,
              created_by: state.user.id,
              amount,
              description,
              category,
              split_method: method,
              expense_date
            })
            .select('id')
            .single();
          if (error) throw error;
          expenseId = created.id;
        }

        const partInsert = selectedUids.map((uid) => ({ expense_id: expenseId, user_id: uid }));
        const splitInsert = splitRows.map((s) => ({
          expense_id: expenseId,
          circle_id: state.activeCircleId,
          user_id: s.user_id,
          share_amount: s.share_amount,
          share_percentage: s.share_percentage
        }));

        const [pRes, sRes] = await Promise.all([
          sb.from('expense_participants').insert(partInsert),
          sb.from('expense_splits').insert(splitInsert)
        ]);
        if (pRes.error) throw pRes.error;
        if (sRes.error) throw sRes.error;

        closeModal();
        toast(isEdit ? 'Expense updated!' : 'Shared expense added!', 'success');
        await loadCircleDetail(state.activeCircleId);
      } catch (err) {
        showInlineError(errEl, err.message || 'Could not save shared expense.');
        setButtonLoading(saveBtn, false);
      }
    });
  }

  // --- 7. Profile View ---
  function renderProfile() {
    const p = state.profile || {};
    dom.main.innerHTML = `
      <section class="page-header">
        <h1 class="page-title">Profile</h1>
        <button type="button" class="btn btn-secondary btn-sm" data-nav="dashboard">← Home</button>
      </section>

      <section class="card form-stack">
        <div style="display:flex;align-items:center;gap:14px;">
          <div class="member-avatar" style="width:54px;height:54px;font-size:20px;">${esc(M.initials(p.display_name))}</div>
          <div style="min-width:0;">
            <div style="font-size:17px;font-weight:700;">${esc(p.display_name)}</div>
            <div class="muted-text" style="word-break:break-all;">${esc(state.user?.email || '')}</div>
          </div>
        </div>
        <div class="divider"></div>
        <form id="profile-form" class="form-stack">
          <div class="form-group">
            <label for="prof-name">Display Name</label>
            <input id="prof-name" type="text" maxlength="60" value="${esc(p.display_name || '')}" required />
          </div>
          <button type="submit" class="btn btn-primary btn-block" id="prof-save-btn">Update Profile</button>
        </form>
      </section>

      <section class="card form-stack">
        <h3 class="section-title">Quick Stats</h3>
        <div class="kpi-row">
          <div class="kpi-card kpi-balance" style="padding:10px 8px;">
            <span class="kpi-label">Txns</span>
            <span class="kpi-value accent">${state.transactions.length}</span>
          </div>
          <div class="kpi-card kpi-income" style="padding:10px 8px;">
            <span class="kpi-label">Goals</span>
            <span class="kpi-value positive">${state.goals.length}</span>
          </div>
          <div class="kpi-card kpi-amber" style="padding:10px 8px;">
            <span class="kpi-label">Circles</span>
            <span class="kpi-value amber">${state.circles.length}</span>
          </div>
        </div>
        <button type="button" class="btn btn-secondary btn-block" data-nav="insights">📊 View Monthly Insights</button>
      </section>

      <section class="card form-stack">
        <button type="button" class="btn btn-secondary btn-block" id="prof-reset-pw-btn">Send Password Reset Email</button>
        <button type="button" class="btn btn-danger btn-block" id="logout-btn">Log Out</button>
      </section>
    `;

    $$('[data-nav]', dom.main).forEach((b) => b.addEventListener('click', () => navigate(b.dataset.nav)));

    $('#profile-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const display_name = $('#prof-name').value.trim();
      if (!display_name) return toast('Display name cannot be empty.', 'error');
      const btn = $('#prof-save-btn');
      setButtonLoading(btn, true);
      try {
        const { error } = await sb.from('profiles')
          .update({ display_name })
          .eq('id', state.user.id);
        if (error) throw error;
        state.profile.display_name = display_name;
        dom.headerAvatar.textContent = M.initials(display_name);
        toast('Profile updated!', 'success');
        renderProfile();
      } catch (err) {
        toast(err.message || 'Could not update profile.', 'error');
        setButtonLoading(btn, false);
      }
    });

    $('#prof-reset-pw-btn').addEventListener('click', async () => {
      try {
        const { error } = await sb.auth.resetPasswordForEmail(state.user.email, {
          redirectTo: window.location.origin + window.location.pathname
        });
        if (error) throw error;
        toast('Password reset link sent to your email.', 'success');
      } catch (err) {
        toast(err.message || 'Could not send reset email.', 'error');
      }
    });

    $('#logout-btn').addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: 'Log Out?',
        message: 'Sign out of MoneyOS on this device?',
        confirmText: 'Log Out',
        danger: false
      });
      if (!ok) return;
      teardownRealtime();
      await sb.auth.signOut();
      state.user = null;
      state.profile = null;
      state.transactions = [];
      state.petrolEntries = [];
      state.goals = [];
      state.contributions = [];
      state.circles = [];
      state.activeCircleId = null;
      toast('Logged out.', 'info');
    });
  }

  // --------------------------------------------------------------------------
  // Global Event Wiring & Initialization
  // --------------------------------------------------------------------------
  function bindShellEvents() {
    dom.modalCloseBtn.addEventListener('click', closeModal);
    dom.modalRoot.addEventListener('click', (e) => {
      if (e.target === dom.modalRoot) closeModal();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !dom.modalRoot.classList.contains('hidden')) closeModal();
    });

    $$('.bottom-nav [data-nav]').forEach((btn) => {
      btn.addEventListener('click', () => navigate(btn.dataset.nav));
    });
    $('.header-brand').addEventListener('click', () => navigate('dashboard'));
    $('#btn-open-insights').addEventListener('click', () => navigate('insights'));
    $('#btn-open-profile').addEventListener('click', () => navigate('profile'));
  }

  async function boot() {
    captureInviteFromUrl();
    bindAuthEvents();
    bindShellEvents();

    // Listen for auth state transitions (login, logout, password recovery)
    sb.auth.onAuthStateChange((event, session) => {
      if (event === 'PASSWORD_RECOVERY') {
        state.user = session?.user || null;
        showAuthScreen('recovery');
        return;
      }
      if (event === 'SIGNED_OUT' || !session?.user) {
        teardownRealtime();
        state.user = null;
        showAuthScreen('login');
        return;
      }
      if (event === 'SIGNED_IN' && session?.user) {
        // Avoid double init if already loaded for same user
        if (!state.user || state.user.id !== session.user.id) {
          initAuthenticatedUser(session.user);
        }
      }
    });

    // Check existing session on page load
    const { data, error } = await sb.auth.getSession();
    if (error) console.error('getSession error:', error);

    if (data?.session?.user) {
      await initAuthenticatedUser(data.session.user);
    } else {
      showAuthScreen('login');
    }
  }

  boot();
})();
