// ==UserScript==
// @name         StarPets - Панель аккаунтов (AM + MM2)
// @namespace    http://tampermonkey.net/
// @version      48.0
// @description  Панель starpets.gg: AM + MM2, перевыставление через PATCH (быстро)
// @author       You
// @match        https://starpets.gg/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const API_RATIO      = 0.78; // −22% (обычный случай)
    const API_RATIO_MIN  = 0.80; // −20% (только когда витрина ровно = minPriceThreshold)

    const CONFIG = {
        profileUrl:   'https://users.apineural.com/api/user/profile',
        ratingUrl:    'https://market.apineural.com/api/user/store/rating',

        games: {
            am: {
                key: 'am',
                name: 'Adopt Me',
                accountsUrl:  'https://market.apineural.com/api/lnkd-rbx-accounts?withItemsCount=1',
                inventoryUrl: (id) => `https://market.apineural.com/api/v3/inventory/items/${id}`,
                storeUrl:     (id) => `https://market.apineural.com/api/v3/store/items/u/${id}`,
                addUrl:       'https://market.apineural.com/api/v2/store/items/add',
                removeUrl:    'https://market.apineural.com/api/store/items/remove',
                updateUrl:    'https://market.apineural.com/api/v2/store/items/update',
            },
            mm2: {
                key: 'mm2',
                name: 'Murder Mystery 2',
                accountsUrl:  'https://mm2-market.apineural.com/api/lnkd-rbx-accounts?withItemsCount=1',
                inventoryUrl: (id) => `https://mm2-market.apineural.com/api/v3/inventory/items/${id}`,
                storeUrl:     (id) => `https://mm2-market.apineural.com/api/v3/store/items/u/${id}`,
                addUrl:       'https://mm2-market.apineural.com/api/v2/store/items/add',
                removeUrl:    'https://mm2-market.apineural.com/api/store/items/remove',
                updateUrl:    'https://mm2-market.apineural.com/api/v2/store/items/update',
            },
        },

        pollMs:              180000,
        maxParallel:         1,
        retries:             0,

        // батчи
        batchSize:           10,
        batchDelayMs:        300,

        // попытки на предмет (только одиночные операции)
        itemMaxAttempts:     2,
        itemRetryDelayMs:    1200,
        verifyDelayMs:       500,
        verifyAttempts:      1,

        retryPasses:         0,
        retryPassDelayMs:    5000,

        rateLimitRetryMs:    15000,
        rateLimitMaxWait:    120000,
        hardStopAfter429:    2,

        minPriceThreshold:   2,
        reevalEpsilon:       0.005,
        reevalDelayMs:       500,
    };

    function detectGameFromUrl() {
        const p = location.pathname.toLowerCase();
        if (p.includes('/mm2/')) return 'mm2';
        return 'am';
    }

    const state = {
        token: null,
        panel: null,
        data: null,
        loading: false,
        timer: null,
        visible: false,
        openAccs: new Set(),
        openTabs: new Map(),
        lastHash: null,
        toasts: null,
        busyAccs: new Set(),
        cancelFlags: new Map(),
        rateLimitedUntil: 0,
        rateLimitStreak: 0,
        _currentAccId: null,
        autoPaused: false,
        game: detectGameFromUrl(),
        toggleBtn: null,
    };

    function G() { return CONFIG.games[state.game]; }

    // ---------- token ----------
    function getCookie(name) {
        for (let p of document.cookie.split(';')) {
            p = p.trim();
            const i = p.indexOf('=');
            if (i === -1) continue;
            if (p.slice(0, i).trim() === name) return p.slice(i + 1);
        }
        return null;
    }
    function getAccessToken() {
        const raw = getCookie('jwtStateV2') || localStorage.getItem('jwtStateV2');
        if (!raw) return null;
        try {
            const d = decodeURIComponent(raw);
            const p = JSON.parse(d);
            if (!p.accessToken || p.accessToken === 'null') return null;
            return p.accessToken;
        } catch { return null; }
    }
    function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
    function isHardStopped() { return state.autoPaused === true; }

    async function waitIfRateLimited() {
        const now = Date.now();
        if (state.rateLimitedUntil > now) await sleep(state.rateLimitedUntil - now);
    }
    function markRateLimit() {
        state.rateLimitStreak++;
        state.rateLimitedUntil = Date.now() + CONFIG.rateLimitRetryMs;
        if (state.rateLimitStreak >= CONFIG.hardStopAfter429 && !state.autoPaused) {
            state.autoPaused = true;
            const mins = Math.ceil(CONFIG.rateLimitMaxWait / 60000);
            toast(`🛑 Превышен лимит запросов — скрипт остановлен.\nПодожди ${mins} мин и перезагрузи страницу.`, 'err');
        }
    }

    // ---------- API ----------
    async function apiGet(url, token) {
        if (isHardStopped()) return { ok: false, stopped: true };
        await waitIfRateLimited();
        try {
            const ctrl = new AbortController();
            const timeoutId = setTimeout(() => ctrl.abort(), 12000);
            const res = await fetch(url, {
                method: 'GET',
                headers: { 'Accept': '*/*', 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
                signal: ctrl.signal,
            });
            clearTimeout(timeoutId);
            if (res.status === 429) { markRateLimit(); return { ok: false, status: 429, rateLimited: true }; }
            if (!res.ok) return { ok: false, status: res.status };
            const text = await res.text();
            const t = text.trim();
            let data = null;
            if (t.startsWith('[')) data = JSON.parse(t);
            else if (t.startsWith('{')) {
                if (t.indexOf('\n{') !== -1) data = t.split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l));
                else data = JSON.parse(t);
            } else data = t;
            state.rateLimitStreak = 0;
            return { ok: true, status: res.status, data };
        } catch (e) { return { ok: false, error: e.message }; }
    }

    async function apiSend(method, url, token, body) {
        if (isHardStopped()) return { ok: false, stopped: true };
        await waitIfRateLimited();
        try {
            const opts = { method, headers: { 'Accept': '*/*', 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' } };
            if (body !== undefined) opts.body = JSON.stringify(body);
            const res = await fetch(url, opts);
            if (res.status === 429) { markRateLimit(); return { ok: false, status: 429, rateLimited: true }; }
            const text = await res.text();
            let data = null;
            try { data = JSON.parse(text); } catch { data = text; }
            state.rateLimitStreak = 0;
            return { ok: res.ok, status: res.status, data };
        } catch (e) { return { ok: false, error: e.message }; }
    }

    function extractItems(data) {
        if (!data) return [];
        if (Array.isArray(data)) return data;
        if (data.id) return [data];
        if (data.items && Array.isArray(data.items)) return data.items;
        return [];
    }

    // ---------- утилиты ----------
    function esc(s) {
        return String(s ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
    }
    function priceRub(item, type) {
        if (!item || !item.price) return 0;
        const p = item.price[type];
        if (p == null) return 0;
        if (typeof p === 'number') return p;
        if (typeof p === 'object') {
            if (typeof p.rub === 'number') return p.rub;
            if (typeof p.value === 'number') return p.value;
            if (typeof p.current === 'number') return p.current;
        }
        return 0;
    }
    function priceCurrent(item) {
        if (!item) return 0;
        const p = item.price;
        if (p == null) return 0;
        if (typeof p === 'number') return p;
        if (typeof p !== 'object') return 0;
        if (typeof p.current === 'number') return p.current;
        if (typeof p.current === 'object' && p.current && typeof p.current.rub === 'number') return p.current.rub;
        if (typeof p.rub === 'number') return p.rub;
        if (typeof p.value === 'number') return p.value;
        if (typeof p.recommended === 'number') return p.recommended;
        if (p.recommended && typeof p.recommended.rub === 'number') return p.recommended.rub;
        if (typeof p.minimum === 'number') return p.minimum;
        if (p.minimum && typeof p.minimum.rub === 'number') return p.minimum.rub;
        return 0;
    }
    function priceForListing(item) {
        const min = priceRub(item, 'minimum');
        const rec = priceRub(item, 'recommended');
        const thr = CONFIG.minPriceThreshold;
        if (min >= thr) return min;
        if (rec >= thr) return rec;
        return 0;
    }
    function ratioForDisplay(display) {
        // для ровно минимального порога (2 ₽) оставляем 20%, иначе 22%
        return Math.abs(display - CONFIG.minPriceThreshold) < 0.001
            ? API_RATIO_MIN
            : API_RATIO;
    }
    function apiPriceForListing(item) {
        const display = priceForListing(item);
        if (display <= 0) return 0;
        return Math.round(display * ratioForDisplay(display) * 100) / 100;
    }
    function displayFromApi(apiPrice) {
        if (!apiPrice || apiPrice <= 0) return 0;
        const minApi = CONFIG.minPriceThreshold * API_RATIO_MIN; // = 1.6
        if (Math.abs(apiPrice - minApi) < 0.01) return CONFIG.minPriceThreshold;
        return Math.round((apiPrice / API_RATIO) * 100) / 100;
    }

    function getItemImage(it) { return it.imageUri || it.imageUrl || it.image || it.icon || it.thumbnail || ''; }
    function getPetAbbr(item) {
        let a = '';
        if (item.pumping === 'mega_neon') a += 'M';
        else if (item.pumping === 'neon') a += 'N';
        if (item.flyable) a += 'F';
        if (item.rideable) a += 'R';
        return a;
    }
    function fmtRub(n) { return Number(n || 0).toLocaleString('ru-RU', { maximumFractionDigits: 2 }) + ' ₽'; }
    function linkedState(s) { return s === 2 ? '✅ Привязан' : s === 1 ? '⏳ Ожидание' : '❌ Нет'; }
    function isCancelled() { return state.cancelFlags.get(String(state._currentAccId)) === true; }
    function requestCancel(accId) { state.cancelFlags.set(String(accId), true); toast(`⏹ Остановка…`, 'warn'); }
    function clearCancel(accId) { state.cancelFlags.delete(String(accId)); }

    function dataHash(d) {
        if (!d) return '';
        const accs = d.accounts?.accounts || [];
        let h = state.game + '|' + accs.length + '|';
        for (const a of accs) {
            const ia = d.itemsByAcc[String(a.id)] || {};
            h += a.id + ':' + (ia.inv?.length || 0) + ':' + (ia.store?.length || 0) + '|';
            h += (ia.store || []).map(i => i.id + ':' + priceCurrent(i)).join(',') + ';';
            h += (ia.inv || []).map(i => i.id).join(',') + ';';
        }
        h += JSON.stringify(d.profile?.balance || {});
        h += JSON.stringify(d.rating?.rating || {});
        return h;
    }

    function chunk(arr, size) {
        const out = [];
        for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
        return out;
    }

    // ---------- toasts ----------
    function ensureToasts() {
        if (state.toasts) return state.toasts;
        const wrap = document.createElement('div');
        wrap.id = 'sp-toasts';
        wrap.style.cssText = `
            position:fixed;top:20px;right:20px;z-index:2147483700;
            display:flex;flex-direction:column;gap:8px;
            font-family:-apple-system,Arial,sans-serif;font-size:13px;
            pointer-events:none;max-height:100vh;overflow:hidden;
        `;
        document.body.appendChild(wrap);
        state.toasts = wrap;
        return wrap;
    }
    function toast(text, type) {
        const colors = {
            ok:   { bg: '#0f2a1a', bd: '#2a6a3a', fg: '#8be28b' },
            err:  { bg: '#2a0f0f', bd: '#6a2a2a', fg: '#ff9a9a' },
            info: { bg: '#0f1a2a', bd: '#2a4a6a', fg: '#8bb8d8' },
            warn: { bg: '#2a1f0f', bd: '#6a4a2a', fg: '#ffd93c' },
        };
        const c = colors[type] || colors.info;
        const el = document.createElement('div');
        el.style.cssText = `
            background:${c.bg};border:1px solid ${c.bd};color:${c.fg};
            padding:9px 14px;border-radius:8px;max-width:360px;
            box-shadow:0 8px 24px rgba(0,0,0,.6);
            opacity:0;transform:translateX(20px);
            transition:all .25s ease;pointer-events:auto;
            word-break:break-word;font-size:12.5px;line-height:1.3;
            white-space:pre-line;
        `;
        el.textContent = text;
        const wrap = ensureToasts();
        wrap.appendChild(el);
        requestAnimationFrame(() => { el.style.opacity = '1'; el.style.transform = 'translateX(0)'; });
        const lifetime = type === 'info' ? 60000 : (type === 'ok' ? 1800 : 3500);
        const to = setTimeout(() => {
            el.style.opacity = '0';
            el.style.transform = 'translateX(20px)';
            setTimeout(() => el.remove(), 250);
        }, lifetime);
        return { el, close: () => { clearTimeout(to); el.remove(); } };
    }

    function offerReload() {
        if (!/\/profile/.test(location.pathname)) return;
        if (document.getElementById('sp-reload-suggest')) return;
        const wrap = document.createElement('div');
        wrap.id = 'sp-reload-suggest';
        wrap.style.cssText = `
            position:fixed;bottom:24px;right:24px;z-index:2147483700;
            background:#0f1a2a;border:1px solid #2a4a6a;color:#8bb8d8;
            padding:12px 16px;border-radius:10px;
            box-shadow:0 8px 24px rgba(0,0,0,.5);
            font-family:-apple-system,Arial,sans-serif;font-size:13px;
            display:flex;gap:12px;align-items:center;
        `;
        wrap.innerHTML = `
            <span>Данные могли устареть.</span>
            <button id="sp-reload-yes" style="background:#2a6cff;color:#fff;border:none;padding:6px 12px;border-radius:6px;cursor:pointer;font-size:12px">Обновить</button>
            <button id="sp-reload-no" style="background:transparent;color:#8bb8d8;border:1px solid #2a4a6a;padding:6px 12px;border-radius:6px;cursor:pointer;font-size:12px">Позже</button>
        `;
        document.body.appendChild(wrap);
        wrap.querySelector('#sp-reload-yes').onclick = () => location.reload();
        wrap.querySelector('#sp-reload-no').onclick = () => wrap.remove();
        setTimeout(() => { if (wrap.parentElement) wrap.remove(); }, 20000);
    }

    // ---------- процессор (для add/remove) ----------
    let _verifyBatchFn = null;
    let _verifySingleFn = null;

    async function processOperation({ items, action, batchAction, logOk, logFail, label, progressToast }) {
        const okList = [];
        const failList = [];

        const batches = chunk(items, CONFIG.batchSize);
        for (let i = 0; i < batches.length; i++) {
            if (isCancelled() || isHardStopped()) break;
            const batch = batches[i];

            if (progressToast && progressToast.el) {
                progressToast.el.textContent = `${label}: батч ${i + 1}/${batches.length} (ok ${okList.length}, ошибок ${failList.length})…`;
            }

            const res = await batchAction(batch);
            if (res.stopped || isHardStopped()) break;

            if (res.rateLimited) {
                toast(`⏸ 429 — пауза ${CONFIG.rateLimitRetryMs / 1000}с`, 'warn');
                await sleep(CONFIG.rateLimitRetryMs);
                if (isHardStopped()) break;
                i--;
                continue;
            }

            if (res.ok) {
                await sleep(CONFIG.verifyDelayMs);
                const verify = await _verifyBatchFn(batch);
                if (verify.rateLimited) {
                    for (const it of batch) { okList.push(it); logOk(it); }
                } else {
                    for (const it of batch) {
                        if (verify.missing.has(String(it.id))) { okList.push(it); logOk(it); }
                        else failList.push(it);
                    }
                }
            } else {
                for (const it of batch) failList.push(it);
            }

            if (i < batches.length - 1 && !isHardStopped()) await sleep(CONFIG.batchDelayMs);
        }

        if (!isHardStopped()) {
            const pending = failList.slice();
            failList.length = 0;

            for (const item of pending) {
                if (isCancelled() || isHardStopped()) break;
                let success = false;

                for (let attempt = 1; attempt <= CONFIG.itemMaxAttempts; attempt++) {
                    if (isCancelled() || isHardStopped()) break;
                    const res = await action(item);
                    if (res.stopped || isHardStopped()) break;

                    if (res.rateLimited) {
                        toast(`⏸ 429 — пауза`, 'warn');
                        await sleep(CONFIG.rateLimitRetryMs);
                        if (isHardStopped()) break;
                        attempt--;
                        continue;
                    }

                    if (res.ok) {
                        await sleep(CONFIG.verifyDelayMs);
                        const verify = await _verifySingleFn(item);
                        if (verify.rateLimited) { success = true; break; }
                        if (verify.gone) { success = true; break; }
                    }
                    if (attempt < CONFIG.itemMaxAttempts) await sleep(CONFIG.itemRetryDelayMs);
                }

                if (success) { okList.push(item); logOk(item); }
                else { failList.push(item); logFail(item); }
            }
        }

        return { okList, failList };
    }

    // ---------- загрузка ----------
    async function loadData(silent) {
        if (state.loading) return;
        if (isHardStopped()) { renderError('🛑 Скрипт остановлен из-за rate-limit.'); return; }
        state.loading = true;
        if (!silent) renderStatus('Загрузка…');

        const token = getAccessToken();
        if (!token) { state.loading = false; renderError('Токен jwtStateV2 не найден.'); return; }
        state.token = token;

        const gameKey = state.game;
        const g = CONFIG.games[gameKey];

        const accRes = await apiGet(g.accountsUrl, token);
        if (accRes.rateLimited) {
            state.loading = false;
            renderError('⏸ Rate limit. Пауза 20 сек…');
            await sleep(20000);
            state.loading = false;
            return;
        }
        await sleep(400);
        const profRes = await apiGet(CONFIG.profileUrl, token);
        await sleep(400);
        const ratRes = await apiGet(CONFIG.ratingUrl, token);

        const errs = [];
        if (!accRes.ok) errs.push('Аккаунты: fail');
        if (!profRes.ok) errs.push('Профиль: fail');
        if (!ratRes.ok)  errs.push('Рейтинг: fail');

        const accs = accRes.ok ? (accRes.data?.accounts || []) : [];
        const itemsByAcc = {};

        for (const a of accs) {
            if (isHardStopped()) break;
            if (state.game !== gameKey) { state.loading = false; return; }

            const invRes = await apiGet(g.inventoryUrl(a.id), token);
            if (invRes.rateLimited) await sleep(CONFIG.rateLimitRetryMs);
            await sleep(500);
            const storeRes = await apiGet(g.storeUrl(a.id), token);
            if (storeRes.rateLimited) await sleep(CONFIG.rateLimitRetryMs);
            itemsByAcc[String(a.id)] = { inv: extractItems(invRes.data), store: extractItems(storeRes.data) };
            await sleep(500);
        }

        if (state.game !== gameKey) { state.loading = false; return; }

        const newData = {
            game: gameKey,
            accounts: accRes.ok ? accRes.data : null,
            profile:  profRes.ok ? profRes.data : null,
            rating:   ratRes.ok ? ratRes.data : null,
            itemsByAcc,
            errs,
            ts: Date.now(),
        };
        state.data = newData;
        state.loading = false;

        const h = dataHash(state.data);
        if (h !== state.lastHash) {
            state.lastHash = h;
            renderPanel();
        } else {
            const tsEl = state.panel?.content?.querySelector('[data-ts]');
            if (tsEl) tsEl.textContent = new Date(state.data.ts).toLocaleTimeString();
            if (!silent) renderStatus('');
        }
    }

    function switchGame(newGame) {
        if (newGame === state.game) return;
        if (state.busyAccs.size > 0) { toast('⏳ Дождись окончания операции', 'warn'); return; }
        state.game = newGame;
        state.data = null;
        state.lastHash = null;
        state.openAccs.clear();
        state.openTabs.clear();
        renderPanel();
        toast(`🎮 ${CONFIG.games[newGame].name}`, 'info');
        loadData();
    }

    // ---------- ВЫСТАВЛЕНИЕ ----------
    async function listAll(accId) {
        const token = getAccessToken();
        if (!token) { toast('Нет токена', 'err'); return; }
        if (isHardStopped()) { toast('🛑 Скрипт остановлен', 'err'); return; }
        if (state.busyAccs.has(String(accId))) { toast('Уже идёт операция', 'warn'); return; }
        const acc = state.data.itemsByAcc[String(accId)];
        if (!acc || !acc.inv.length) { toast('Инвентарь пуст', 'warn'); return; }

        const gameKey = state.game;
        const g = CONFIG.games[gameKey];

        const sorted = acc.inv.slice().sort((a, b) => priceForListing(b) - priceForListing(a));
        const queue = [];
        let skipped = 0;
        for (const it of sorted) {
            const displayPrice = priceForListing(it);
            const apiPrice = apiPriceForListing(it);
            if (displayPrice > 0 && apiPrice > 0) {
                queue.push({
                    id: String(it.id),
                    productId: it.productId,
                    price: apiPrice,
                    displayPrice,
                    name: it.name || '—',
                    abbr: getPetAbbr(it),
                });
            } else skipped++;
        }
        if (!queue.length) { toast(`Нет предметов с ценой ≥ ${CONFIG.minPriceThreshold} ₽`, 'warn'); return; }

        clearCancel(accId);
        state.busyAccs.add(String(accId));
        state._currentAccId = String(accId);
        renderPanel();

        const total = queue.length;
        toast(`▶ Выставление (${g.name}): ${total} шт.`, 'info');
        const progressToast = toast(`Выставление: 0 / ${total}…`, 'info');

        _verifyBatchFn = async (batch) => {
            const r = await apiGet(g.inventoryUrl(accId), token);
            if (r.rateLimited) return { rateLimited: true, missing: new Set() };
            const ids = new Set(extractItems(r.data).map(x => String(x.id)));
            const missing = new Set();
            for (const it of batch) if (!ids.has(String(it.id))) missing.add(String(it.id));
            return { missing };
        };
        _verifySingleFn = async (item) => {
            const r = await apiGet(g.inventoryUrl(accId), token);
            if (r.rateLimited) return { rateLimited: true };
            const ids = new Set(extractItems(r.data).map(x => String(x.id)));
            return { gone: !ids.has(String(item.id)) };
        };

        const batchAction = async (batch) => {
            const r = await apiSend('POST', g.addUrl, token, {
                linkedRobloxAccountId: String(accId),
                items: batch.map(x => ({ id: x.id, price: x.price })),
                currency: 'rub',
            });
            return { ok: r.ok && r.data && r.data.status, rateLimited: r.rateLimited, stopped: r.stopped };
        };
        const action = async (item) => {
            const r = await apiSend('POST', g.addUrl, token, {
                linkedRobloxAccountId: String(accId),
                items: [{ id: item.id, price: item.price }],
                currency: 'rub',
            });
            return { ok: r.ok && r.data && r.data.status, rateLimited: r.rateLimited, stopped: r.stopped };
        };

        const result = await processOperation({
            items: queue, action, batchAction,
            logOk: (it) => toast(`✅ Выставлено: ${it.name}${it.abbr ? ' ('+it.abbr+')' : ''} — ${fmtRub(it.displayPrice)}`, 'ok'),
            logFail: (it) => toast(`❌ ${it.name} — не выставилось`, 'err'),
            label: 'Выставление', progressToast,
        });

        if (progressToast) progressToast.close();
        await refreshAcc(accId);
        state.busyAccs.delete(String(accId));
        clearCancel(accId);
        renderPanel();

        const failCount = result.failList.length;
        if (failCount === 0) toast(`✅ Выставлено всё: ${result.okList.length} шт.${skipped ? ` (пропущено ${skipped})` : ''}`, 'ok');
        else toast(`Выставлено ${result.okList.length} / не удалось ${failCount}`, 'warn');
        offerReload();
    }

    // ---------- СНЯТИЕ ----------
    async function removeAll(accId) {
        const token = getAccessToken();
        if (!token) { toast('Нет токена', 'err'); return; }
        if (isHardStopped()) { toast('🛑 Скрипт остановлен', 'err'); return; }
        if (state.busyAccs.has(String(accId))) { toast('Уже идёт операция', 'warn'); return; }
        const acc = state.data.itemsByAcc[String(accId)];
        if (!acc || !acc.store.length) { toast('Нет товаров', 'warn'); return; }

        const gameKey = state.game;
        const g = CONFIG.games[gameKey];

        const sorted = acc.store.slice().sort((a, b) => priceCurrent(b) - priceCurrent(a));
        const queue = sorted.map(it => ({ id: String(it.id), productId: it.productId, name: it.name || '—', abbr: getPetAbbr(it), price: priceCurrent(it) }));

        clearCancel(accId);
        state.busyAccs.add(String(accId));
        state._currentAccId = String(accId);
        renderPanel();

        const total = queue.length;
        toast(`▶ Снятие (${g.name}): ${total} шт.`, 'info');
        const progressToast = toast(`Снятие: 0 / ${total}…`, 'info');

        _verifyBatchFn = async (batch) => {
            const r = await apiGet(g.storeUrl(accId), token);
            if (r.rateLimited) return { rateLimited: true, missing: new Set() };
            const ids = new Set(extractItems(r.data).map(x => String(x.id)));
            const missing = new Set();
            for (const it of batch) if (!ids.has(String(it.id))) missing.add(String(it.id));
            return { missing };
        };
        _verifySingleFn = async (item) => {
            const r = await apiGet(g.storeUrl(accId), token);
            if (r.rateLimited) return { rateLimited: true };
            const ids = new Set(extractItems(r.data).map(x => String(x.id)));
            return { gone: !ids.has(String(item.id)) };
        };

        const batchAction = async (batch) => {
            const r = await apiSend('DELETE', g.removeUrl, token, { items: batch.map(x => x.id) });
            return { ok: r.ok && r.data && r.data.status, rateLimited: r.rateLimited, stopped: r.stopped };
        };
        const action = async (item) => {
            const r = await apiSend('DELETE', g.removeUrl, token, { items: [item.id] });
            return { ok: r.ok && r.data && r.data.status, rateLimited: r.rateLimited, stopped: r.stopped };
        };

        const result = await processOperation({
            items: queue, action, batchAction,
            logOk: (it) => toast(`✅ Снято: ${it.name}${it.abbr ? ' ('+it.abbr+')' : ''}${it.price > 0 ? ' — было ' + fmtRub(displayFromApi(it.price)) : ''}`, 'ok'),
            logFail: (it) => toast(`❌ ${it.name} — не снято`, 'err'),
            label: 'Снятие', progressToast,
        });

        if (progressToast) progressToast.close();
        await refreshAcc(accId);
        state.busyAccs.delete(String(accId));
        clearCancel(accId);
        renderPanel();

        const failCount = result.failList.length;
        if (failCount === 0) toast(`✅ Снято всё: ${result.okList.length} шт.`, 'ok');
        else toast(`Снято ${result.okList.length} / не удалось ${failCount}`, 'warn');
        offerReload();
    }

    // ---------- ПЕРЕВЫСТАВЛЕНИЕ через PATCH ----------
    async function updateItemsBatch(accId, items) {
        const token = getAccessToken();
        const g = CONFIG.games[state.game];
        return await apiSend('PATCH', g.updateUrl, token, {
            items: items.map(x => ({ id: String(x.id), price: Number(x.newApi) })),
            currency: 'rub',
        });
    }

    async function relistItem(accId, itemId) {
        const token = getAccessToken();
        if (!token) { toast('Нет токена', 'err'); return false; }
        if (isHardStopped()) { toast('🛑 Скрипт остановлен', 'err'); return false; }

        const acc = state.data?.itemsByAcc?.[String(accId)];
        const item = acc?.store?.find(x => String(x.id) === String(itemId));
        if (!item) { toast('Товар не найден', 'err'); return false; }

        const g = CONFIG.games[state.game];
        const label = `${item.name || '—'}${getPetAbbr(item) ? ' ('+getPetAbbr(item)+')' : ''}`;
        const curApi = priceCurrent(item);
        const curDisplay = displayFromApi(curApi);
        const newDisplay = priceForListing(item);
        const newApi = apiPriceForListing(item);

        if (newDisplay <= 0) { toast(`❌ ${label} — нет цены ≥ ${CONFIG.minPriceThreshold} ₽`, 'err'); return false; }
        if (Math.abs(newApi - curApi) < CONFIG.reevalEpsilon) { toast(`⏸ ${label} — цена не изменилась (${fmtRub(curDisplay)})`, 'info'); return false; }

        const res = await apiSend('PATCH', g.updateUrl, token, {
            items: [{ id: String(itemId), price: newApi }],
            currency: 'rub',
        });

        if (res.rateLimited) { toast(`⏸ 429`, 'warn'); await sleep(CONFIG.rateLimitRetryMs); return false; }
        if (!res.ok || !res.data?.status) {
            const err = JSON.stringify(res.data || res.error).slice(0, 120);
            toast(`❌ ${label} — ${err}`, 'err');
            return false;
        }

        await refreshAcc(accId);
        toast(`🔄 ${label} — ${fmtRub(curDisplay)} → ${fmtRub(newDisplay)}`, 'ok');
        offerReload();
        return true;
    }

    async function relistAll(accId) {
        const token = getAccessToken();
        if (!token) { toast('Нет токена', 'err'); return; }
        if (isHardStopped()) { toast('🛑 Скрипт остановлен', 'err'); return; }
        if (state.busyAccs.has(String(accId))) { toast('Уже идёт операция', 'warn'); return; }
        const acc = state.data.itemsByAcc[String(accId)];
        if (!acc || !acc.store.length) { toast('Нет товаров', 'warn'); return; }

        const g = CONFIG.games[state.game];

        // 1) отбираем только те, где цена отличается
        const toUpdate = [];
        let skipped = 0;
        for (const it of acc.store) {
            const curApi = priceCurrent(it);
            const newDisplay = priceForListing(it);
            const newApi = apiPriceForListing(it);
            if (newDisplay <= 0) { skipped++; continue; }
            if (Math.abs(newApi - curApi) < CONFIG.reevalEpsilon) { skipped++; continue; }
            toUpdate.push({
                id: String(it.id),
                name: it.name || '—',
                abbr: getPetAbbr(it),
                curApi: curApi,
                curDisplay: displayFromApi(curApi),
                newApi: newApi,
                newDisplay: newDisplay,
            });
        }

        if (!toUpdate.length) {
            toast(`Все цены актуальны${skipped ? ` (${skipped} пропущено)` : ''}`, 'info');
            return;
        }

        // сортировка: дорогие первыми
        toUpdate.sort((a, b) => b.newApi - a.newApi);

        clearCancel(accId);
        state.busyAccs.add(String(accId));
        state._currentAccId = String(accId);
        renderPanel();

        const total = toUpdate.length;
        toast(`▶ Перевыставление (${g.name}): ${total} шт.`, 'info');
        const progressToast = toast(`Перевыставление: 0 / ${total}…`, 'info');

        // батчи по 10
        const batches = chunk(toUpdate, CONFIG.batchSize);
        let totalOk = 0;
        const failed = [];

        for (let i = 0; i < batches.length; i++) {
            if (isCancelled() || isHardStopped()) break;
            const batch = batches[i];

            if (progressToast && progressToast.el) {
                progressToast.el.textContent = `Перевыставление: ${totalOk}/${total} (батч ${i + 1}/${batches.length})…`;
            }

            const res = await updateItemsBatch(accId, batch);

            if (res.rateLimited) {
                toast(`⏸ 429 — пауза ${CONFIG.rateLimitRetryMs / 1000}с`, 'warn');
                await sleep(CONFIG.rateLimitRetryMs);
                if (isHardStopped()) break;
                i--;  // повторить батч
                continue;
            }

            if (res.ok && res.data?.status) {
                for (const it of batch) {
                    totalOk++;
                    toast(`🔄 ${it.name}${it.abbr ? ' ('+it.abbr+')' : ''} — ${fmtRub(it.curDisplay)} → ${fmtRub(it.newDisplay)}`, 'ok');
                }
            } else {
                // весь батч упал — пробуем по одному
                for (const it of batch) {
                    if (isCancelled() || isHardStopped()) break;
                    const single = await updateItemsBatch(accId, [it]);
                    if (single.rateLimited) {
                        await sleep(CONFIG.rateLimitRetryMs);
                        // если 429 — вернём в failed
                        failed.push(it);
                        continue;
                    }
                    if (single.ok && single.data?.status) {
                        totalOk++;
                        toast(`🔄 ${it.name}${it.abbr ? ' ('+it.abbr+')' : ''} — ${fmtRub(it.curDisplay)} → ${fmtRub(it.newDisplay)}`, 'ok');
                    } else {
                        failed.push(it);
                        toast(`❌ ${it.name} — не обновилось`, 'err');
                    }
                    await sleep(CONFIG.itemRetryDelayMs);
                }
            }

            if (i < batches.length - 1 && !isHardStopped()) await sleep(CONFIG.batchDelayMs);
        }

        if (progressToast) progressToast.close();
        await refreshAcc(accId);
        state.busyAccs.delete(String(accId));
        clearCancel(accId);
        renderPanel();

        if (isHardStopped()) toast(`🛑 Прервано из-за rate-limit`, 'err');
        else if (failed.length === 0) {
            toast(`✅ Перевыставлено ${totalOk} шт.${skipped ? ` (пропущено ${skipped})` : ''}`, 'ok');
        } else {
            toast(`Перевыставлено ${totalOk} / ошибок ${failed.length}`, 'warn');
            const names = failed.slice(0, 15).map(f => f.name).join(', ');
            if (names) toast(`Не удалось: ${names}`, 'err');
        }
        offerReload();
    }

    async function refreshAcc(accId) {
        if (isHardStopped()) return;
        const token = getAccessToken();
        const g = CONFIG.games[state.game];
        const invRes = await apiGet(g.inventoryUrl(accId), token);
        await sleep(400);
        const storeRes = await apiGet(g.storeUrl(accId), token);
        if (state.data?.itemsByAcc) {
            state.data.itemsByAcc[String(accId)] = { inv: extractItems(invRes.data), store: extractItems(storeRes.data) };
            state.lastHash = dataHash(state.data);
            renderPanel();
        }
    }

    // ---------- рендер ----------
    function buildPanel() {
        const wrap = document.createElement('div');
        wrap.id = 'sp-panel';
        wrap.style.cssText = `
            position:fixed;inset:0;z-index:2147483600;
            background:rgba(0,0,0,.7);
            display:none;align-items:flex-start;justify-content:center;
            padding:30px;font-family:-apple-system,Arial,sans-serif;font-size:13px;
            backdrop-filter: blur(2px);
        `;
        wrap.addEventListener('click', (e) => { if (e.target === wrap) togglePanel(false); });

        const inner = document.createElement('div');
        inner.style.cssText = `
            width:100%;max-width:1100px;max-height:calc(100vh - 60px);
            background:#0f1115;color:#e6e6e6;
            border:1px solid #232833;border-radius:14px;
            box-shadow:0 20px 60px rgba(0,0,0,.7);
            display:flex;flex-direction:column;overflow:hidden;
        `;

        const header = document.createElement('div');
        header.style.cssText = 'padding:14px 18px;border-bottom:1px solid #232833;display:flex;align-items:center;gap:10px;background:#13161c';
        header.innerHTML = `
            <div style="font-weight:600;color:#7ec8ff;font-size:15px">StarPets</div>
            <div id="sp-game-tabs" style="display:flex;gap:4px"></div>
            <div id="sp-status" style="color:#8b93a3;font-size:11px;flex:1;margin-left:8px"></div>
            <div style="color:#8b93a3;font-size:11px">Shift — закрыть</div>
            <button id="sp-refresh" style="background:#2a6cff;color:#fff;border:none;padding:6px 12px;border-radius:6px;cursor:pointer;font-size:12px">↻</button>
        `;
        inner.appendChild(header);

        const content = document.createElement('div');
        content.id = 'sp-content';
        content.style.cssText = 'flex:1;overflow:auto;padding:16px 18px';
        inner.appendChild(content);

        wrap.appendChild(inner);
        document.body.appendChild(wrap);
        wrap.querySelector('#sp-refresh').onclick = () => loadData();

        state.panel = { wrap, content, status: wrap.querySelector('#sp-status'), gameTabs: wrap.querySelector('#sp-game-tabs') };
        renderGameTabs();
    }

    function buildToggleButton() {
        if (document.getElementById('sp-toggle')) return;
        const btn = document.createElement('button');
        btn.id = 'sp-toggle';
        btn.innerHTML = '🎮';
        btn.title = 'StarPets (Shift — открыть/закрыть)';
        btn.style.cssText = `
            position:fixed;bottom:22px;right:22px;z-index:2147483600;
            width:52px;height:52px;border-radius:50%;
            background:linear-gradient(135deg,#2a6cff,#7ec8ff);color:#fff;
            border:2px solid #1a3d80;cursor:pointer;
            font-size:22px;line-height:1;
            box-shadow:0 6px 20px rgba(0,0,0,.5);
            display:flex;align-items:center;justify-content:center;
            transition:transform .15s ease, box-shadow .15s ease, opacity .2s ease;
            font-family:-apple-system,Arial,sans-serif;
            padding:0;
        `;
        btn.onmouseenter = () => {
            btn.style.transform = 'scale(1.08)';
            btn.style.boxShadow = '0 8px 28px rgba(42,108,255,.65)';
        };
        btn.onmouseleave = () => {
            btn.style.transform = 'scale(1)';
            btn.style.boxShadow = '0 6px 20px rgba(0,0,0,.5)';
        };
        btn.onclick = (e) => {
            e.stopPropagation();
            togglePanel();
            if (!state.data && !state.loading && !isHardStopped()) loadData();
        };
        document.body.appendChild(btn);
        state.toggleBtn = btn;
    }

    function renderGameTabs() {
        if (!state.panel?.gameTabs) return;
        const tabs = state.panel.gameTabs;
        tabs.innerHTML = '';
        for (const key of ['am', 'mm2']) {
            const g = CONFIG.games[key];
            const btn = document.createElement('button');
            const active = state.game === key;
            btn.textContent = g.name;
            btn.style.cssText = `
                background:${active ? '#2a6cff' : 'transparent'};
                color:${active ? '#fff' : '#8b93a3'};
                border:1px solid ${active ? '#2a6cff' : '#232833'};
                padding:5px 12px;border-radius:6px;cursor:pointer;font-size:11px;font-weight:600;
            `;
            btn.onclick = () => switchGame(key);
            tabs.appendChild(btn);
        }
    }

    function togglePanel(open) {
        if (!state.panel) return;
        const w = state.panel.wrap;
        const shouldOpen = open === undefined ? !state.visible : open;
        state.visible = shouldOpen;
        w.style.display = shouldOpen ? 'flex' : 'none';
        if (state.toggleBtn) {
            state.toggleBtn.style.opacity = shouldOpen ? '0' : '1';
            state.toggleBtn.style.pointerEvents = shouldOpen ? 'none' : 'auto';
        }
    }

    function renderStatus(text) { if (state.panel) state.panel.status.textContent = text; }
    function renderError(text) {
        if (!state.panel) return;
        state.panel.content.innerHTML = `<div style="color:#ff9a9a;background:#3a1a1a;border:1px solid #6a2a2a;padding:16px;border-radius:8px;font-size:14px;white-space:pre-line">${esc(text)}</div>`;
    }

    function renderPanel() {
        if (!state.panel) return;
        renderGameTabs();

        if (!state.data) {
            state.panel.content.innerHTML = `<div style="color:#8b93a3;text-align:center;padding:40px;font-size:14px">Загрузка ${esc(G().name)}…</div>`;
            return;
        }
        const d = state.data;
        const accs = d.accounts?.accounts || [];
        const p = d.profile || {};
        const r = d.rating?.rating || {};
        const g = G();

        state.panel.content.querySelectorAll('.acc').forEach(el => {
            const id = el.dataset.acc;
            const body = el.querySelector('.acc-body');
            if (body && body.style.display === 'block') state.openAccs.add(id);
            else state.openAccs.delete(id);
        });

        const enriched = accs.map(a => {
            const inv   = d.itemsByAcc[String(a.id)]?.inv   || [];
            const store = d.itemsByAcc[String(a.id)]?.store || [];
            const invSumMin   = inv.reduce((s, i) => s + priceRub(i, 'minimum'), 0);
            const invSumRec   = inv.reduce((s, i) => s + priceRub(i, 'recommended'), 0);
            const storeSumCur = store.reduce((s, i) => s + displayFromApi(priceCurrent(i)), 0);
            return { acc: a, inv, store, invSumMin, invSumRec, storeSumCur };
        }).sort((x, y) => (y.invSumRec + y.storeSumCur) - (x.invSumRec + x.storeSumCur));

        const totalInv = enriched.reduce((s, e) => s + e.inv.length, 0);
        const totalStore = enriched.reduce((s, e) => s + e.store.length, 0);
        const totalInvSumMin = enriched.reduce((s, e) => s + e.invSumMin, 0);
        const totalInvSumRec = enriched.reduce((s, e) => s + e.invSumRec, 0);
        const totalStoreCur  = enriched.reduce((s, e) => s + e.storeSumCur, 0);

        const rows = enriched.map((e) => {
            const a = e.acc;
            const busy = a.isBusy ? '🔴' : '🟢';
            const vis  = a.isRobloxAccountVisible ? '👁' : '🚫';
            const isBusyAcc = state.busyAccs.has(String(a.id));

            const invRows = e.inv.slice().sort((x, y) => priceForListing(y) - priceForListing(x)).map(it => renderItemRow(a.id, it, false)).join('');
            const storeRows = e.store.slice().sort((x, y) => priceCurrent(y) - priceCurrent(x)).map(it => renderItemRow(a.id, it, true)).join('');

            const isOpen = state.openAccs.has(String(a.id));
            const activeTab = state.openTabs.get(String(a.id)) || 'inv';

            return `
                <div class="acc" data-acc="${esc(a.id)}" style="background:#171a21;border:1px solid #232833;border-radius:10px;margin-bottom:12px;overflow:hidden">
                    <div class="acc-head" style="padding:12px 14px;display:grid;grid-template-columns:44px 1.4fr 60px 60px 1.2fr 1.2fr;gap:10px;align-items:center;cursor:pointer">
                        <img src="${esc(a.robloxAccountAvatarUrl)}" width="36" height="36" style="border-radius:50%">
                        <div><b>${esc(a.robloxAccountName)}</b>${isBusyAcc ? ' <span style="color:#ff9a3c;font-size:11px">⏳ операция…</span>' : ''}<br><small style="color:#8b93a3">ID: ${esc(a.robloxAccountId)} · ${busy} ${vis} ${linkedState(a.stateOfLinked)}</small></div>
                        <div style="text-align:center"><div style="font-size:10px;color:#8b93a3">ИНВ</div><b>${e.inv.length}</b></div>
                        <div style="text-align:center"><div style="font-size:10px;color:#8b93a3">ПРОД</div><b>${e.store.length}</b></div>
                        <div><div style="font-size:10px;color:#8b93a3">ИНВ (мин/рек)</div><span style="color:#8be28b">${fmtRub(e.invSumMin)}</span> / <span style="color:#ffd93c">${fmtRub(e.invSumRec)}</span></div>
                        <div><div style="font-size:10px;color:#8b93a3">ВЫСТАВЛЕНО (витрина)</div><span style="color:#ff9a3c;font-weight:600">${fmtRub(e.storeSumCur)}</span></div>
                    </div>
                    <div class="acc-body" style="display:${isOpen ? 'block' : 'none'};padding:0 14px 14px">
                        <div style="display:flex;gap:6px;margin:10px 0 8px;align-items:center;flex-wrap:wrap">
                            <button data-action="tab" data-acc="${esc(a.id)}" data-tab="inv"
                                    style="background:${activeTab === 'inv' ? '#2a6cff' : 'transparent'};color:${activeTab === 'inv' ? '#fff' : '#8b93a3'};border:1px solid ${activeTab === 'inv' ? '#2a6cff' : '#232833'};padding:6px 14px;border-radius:8px;cursor:pointer;font-size:12px;font-weight:500">
                                🎒 Инвентарь (${e.inv.length})
                            </button>
                            <button data-action="tab" data-acc="${esc(a.id)}" data-tab="store"
                                    style="background:${activeTab === 'store' ? '#2a6cff' : 'transparent'};color:${activeTab === 'store' ? '#fff' : '#8b93a3'};border:1px solid ${activeTab === 'store' ? '#2a6cff' : '#232833'};padding:6px 14px;border-radius:8px;cursor:pointer;font-size:12px;font-weight:500">
                                🏷 На продаже (${e.store.length})
                            </button>
                            <div style="flex:1"></div>
                            <button data-action="list-all" data-acc="${esc(a.id)}" ${isBusyAcc || state.autoPaused ? 'disabled' : ''}
                                    style="background:#2a6cff;color:#fff;border:none;padding:6px 14px;border-radius:6px;cursor:${isBusyAcc || state.autoPaused ? 'not-allowed' : 'pointer'};font-size:11px;opacity:${isBusyAcc || state.autoPaused ? .5 : 1};display:${activeTab === 'inv' ? '' : 'none'}">
                                Выставить всё
                            </button>
                            <button data-action="remove-all" data-acc="${esc(a.id)}" ${isBusyAcc || state.autoPaused ? 'disabled' : ''}
                                    style="background:#6a2a2a;color:#fff;border:none;padding:6px 14px;border-radius:6px;cursor:${isBusyAcc || state.autoPaused ? 'not-allowed' : 'pointer'};font-size:11px;opacity:${isBusyAcc || state.autoPaused ? .5 : 1};display:${activeTab === 'store' ? '' : 'none'}">
                                Снять всё
                            </button>
                            <button data-action="relist-all" data-acc="${esc(a.id)}" ${isBusyAcc || state.autoPaused ? 'disabled' : ''}
                                    style="background:#7a4a00;color:#fff;border:none;padding:6px 14px;border-radius:6px;cursor:${isBusyAcc || state.autoPaused ? 'not-allowed' : 'pointer'};font-size:11px;opacity:${isBusyAcc || state.autoPaused ? .5 : 1};display:${activeTab === 'store' ? '' : 'none'}">
                                🔄 Перевыставить всё
                            </button>
                            <button data-action="stop" data-acc="${esc(a.id)}" ${isBusyAcc ? '' : 'disabled'}
                                    style="background:#8a1010;color:#fff;border:none;padding:6px 14px;border-radius:6px;cursor:${isBusyAcc ? 'pointer' : 'not-allowed'};font-size:11px;display:${isBusyAcc ? '' : 'none'};font-weight:600">
                                ⏹ Стоп
                            </button>
                        </div>
                        <div data-tab-content="inv" style="display:${activeTab === 'inv' ? 'block' : 'none'}">
                            <div style="font-size:11px;color:#8be28b;margin:4px 0 6px">По мин. цене ↓ (порог ≥ ${CONFIG.minPriceThreshold} ₽)</div>
                            ${invRows ? `<table style="width:100%;border-collapse:collapse">${invRows}</table>` : '<div style="color:#8b93a3">Пусто</div>'}
                        </div>
                        <div data-tab-content="store" style="display:${activeTab === 'store' ? 'block' : 'none'}">
                            <div style="font-size:11px;color:#ffd93c;margin:4px 0 6px">Выставленные товары ↓</div>
                            ${storeRows ? `<table style="width:100%;border-collapse:collapse">${storeRows}</table>` : '<div style="color:#8b93a3">Пусто</div>'}
                        </div>
                    </div>
                </div>
            `;
        }).join('');

        state.panel.content.innerHTML = `
            ${state.autoPaused ? `
            <div style="background:#3a1a1a;border:1px solid #6a2a2a;color:#ff9a9a;padding:16px;border-radius:8px;margin-bottom:14px;font-size:14px;text-align:center">
                🛑 <b>Скрипт остановлен из-за rate-limit.</b><br>
                Подожди 2–5 минут и перезагрузи страницу.
            </div>` : ''}
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:14px">
                <div style="background:#171a21;border:1px solid #232833;border-radius:10px;padding:12px"><div style="font-size:10px;color:#8b93a3">ИГРА</div><div style="font-size:16px;color:#7ec8ff">${esc(g.name)}</div></div>
                <div style="background:#171a21;border:1px solid #232833;border-radius:10px;padding:12px"><div style="font-size:10px;color:#8b93a3">АККАУНТОВ</div><div style="font-size:20px;color:#7ec8ff">${enriched.length}</div></div>
                <div style="background:#171a21;border:1px solid #232833;border-radius:10px;padding:12px"><div style="font-size:10px;color:#8b93a3">В ИНВЕНТАРЕ</div><div style="font-size:20px;color:#7ec8ff">${totalInv}</div></div>
                <div style="background:#171a21;border:1px solid #232833;border-radius:10px;padding:12px"><div style="font-size:10px;color:#8b93a3">НА ПРОДАЖЕ</div><div style="font-size:20px;color:#ffd93c">${totalStore}</div></div>
                <div style="background:#171a21;border:1px solid #232833;border-radius:10px;padding:12px"><div style="font-size:10px;color:#8b93a3">ИНВ (мин)</div><div style="font-size:18px;color:#8be28b">${fmtRub(totalInvSumMin)}</div></div>
                <div style="background:#171a21;border:1px solid #232833;border-radius:10px;padding:12px"><div style="font-size:10px;color:#8b93a3">ИНВ (рек)</div><div style="font-size:18px;color:#ffd93c">${fmtRub(totalInvSumRec)}</div></div>
                <div style="background:#171a21;border:1px solid #232833;border-radius:10px;padding:12px"><div style="font-size:10px;color:#8b93a3">ВЫСТАВЛЕНО (витрина)</div><div style="font-size:18px;color:#ff9a3c">${fmtRub(totalStoreCur)}</div></div>
                <div style="background:#171a21;border:1px solid #232833;border-radius:10px;padding:12px"><div style="font-size:10px;color:#8b93a3">РЕЙТИНГ S/B</div><div style="font-size:15px;color:#ffd93c">${r.seller?.rating ?? '—'} / ${r.buyer?.rating ?? '—'}</div></div>
            </div>
            <div style="background:#171a21;border:1px solid #232833;border-radius:10px;padding:12px;margin-bottom:14px;font-size:12px;color:#8b93a3">
                <b style="color:#7ec8ff">${esc(p.username) || 'Профиль'}</b> · ${esc(p.email) || ''} · Баланс: <span style="color:#8be28b">${p.balance?.rub ?? 0} ₽</span> / ${p.balance?.usd ?? 0} $ / ${p.balance?.eur ?? 0} €
                ${d.errs.length ? ` · <span style="color:#ff9a9a">Ошибки: ${esc(d.errs.join(', '))}</span>` : ''}
                · обновлено: <span data-ts>${new Date(d.ts).toLocaleTimeString()}</span>
            </div>
            ${rows || '<div style="color:#8b93a3">Нет аккаунтов</div>'}
        `;

        state.panel.content.querySelectorAll('.acc-head').forEach(el => {
            el.onclick = () => {
                const accEl = el.parentElement;
                const id = accEl.dataset.acc;
                const body = accEl.querySelector('.acc-body');
                const isOpen = body.style.display === 'block';
                body.style.display = isOpen ? 'none' : 'block';
                if (isOpen) state.openAccs.delete(id); else state.openAccs.add(id);
            };
        });

        state.panel.content.querySelectorAll('[data-action="tab"]').forEach(btn => {
            btn.onclick = (ev) => {
                ev.stopPropagation();
                const accId = btn.dataset.acc;
                const tab = btn.dataset.tab;
                state.openTabs.set(accId, tab);
                const accEl = btn.closest('.acc');
                accEl.querySelectorAll('[data-action="tab"]').forEach(b => {
                    const on = b.dataset.tab === tab;
                    b.style.background = on ? '#2a6cff' : 'transparent';
                    b.style.color = on ? '#fff' : '#8b93a3';
                    b.style.borderColor = on ? '#2a6cff' : '#232833';
                });
                accEl.querySelectorAll('[data-tab-content]').forEach(c => { c.style.display = c.dataset.tabContent === tab ? 'block' : 'none'; });
                const listAllBtn = accEl.querySelector('[data-action="list-all"]');
                const removeAllBtn = accEl.querySelector('[data-action="remove-all"]');
                const relistAllBtn = accEl.querySelector('[data-action="relist-all"]');
                if (listAllBtn) listAllBtn.style.display = tab === 'inv' ? '' : 'none';
                if (removeAllBtn) removeAllBtn.style.display = tab === 'store' ? '' : 'none';
                if (relistAllBtn) relistAllBtn.style.display = tab === 'store' ? '' : 'none';
            };
        });

        state.panel.content.querySelectorAll('[data-action="list"]').forEach(btn => {
            btn.onclick = async (ev) => {
                ev.stopPropagation();
                const accId = btn.dataset.acc;
                const itemId = btn.dataset.item;
                const displayPrice = Number(btn.dataset.price || 0);
                if (!displayPrice) return;
                const token = getAccessToken();
                const g2 = CONFIG.games[state.game];
                const apiPrice = Math.round((displayPrice * ratioForDisplay(displayPrice)) * 100) / 100;
                const acc = state.data?.itemsByAcc?.[String(accId)];
                const item = acc?.inv?.find(x => String(x.id) === String(itemId));
                const label = item ? `${item.name}${getPetAbbr(item) ? ' ('+getPetAbbr(item)+')' : ''}` : `#${itemId}`;
                const res = await apiSend('POST', g2.addUrl, token, { linkedRobloxAccountId: String(accId), items: [{ id: String(itemId), price: apiPrice }], currency: 'rub' });
                if (res.rateLimited) { toast(`⏸ 429`, 'warn'); return; }
                if (res.ok && res.data?.status) {
                    await refreshAcc(accId);
                    toast(`✅ Выставлено: ${label} — ${fmtRub(displayPrice)}`, 'ok');
                    offerReload();
                } else toast(`❌ ${label} — ошибка`, 'err');
            };
        });

        state.panel.content.querySelectorAll('[data-action="remove"]').forEach(btn => {
            btn.onclick = async (ev) => {
                ev.stopPropagation();
                const accId = btn.dataset.acc;
                const itemId = btn.dataset.item;
                const token = getAccessToken();
                const g2 = CONFIG.games[state.game];
                const acc = state.data?.itemsByAcc?.[String(accId)];
                const item = acc?.store?.find(x => String(x.id) === String(itemId));
                const label = item ? `${item.name}${getPetAbbr(item) ? ' ('+getPetAbbr(item)+')' : ''}` : `#${itemId}`;
                const res = await apiSend('DELETE', g2.removeUrl, token, { items: [String(itemId)] });
                if (res.rateLimited) { toast(`⏸ 429`, 'warn'); return; }
                if (res.ok && res.data?.status) {
                    await refreshAcc(accId);
                    toast(`✅ Снято: ${label}`, 'ok');
                    offerReload();
                } else toast(`❌ ${label} — ошибка снятия`, 'err');
            };
        });

        state.panel.content.querySelectorAll('[data-action="relist"]').forEach(btn => {
            btn.onclick = async (ev) => {
                ev.stopPropagation();
                const t = btn.textContent;
                btn.disabled = true; btn.textContent = '…';
                const ok = await relistItem(btn.dataset.acc, btn.dataset.item);
                if (!ok) { btn.disabled = false; btn.textContent = t; }
            };
        });

        state.panel.content.querySelectorAll('[data-action="list-all"]').forEach(btn => {
            btn.onclick = async (ev) => {
                ev.stopPropagation();
                const accId = btn.dataset.acc;
                const cnt = state.data.itemsByAcc[String(accId)]?.inv.length || 0;
                if (!confirm(`Выставить ${cnt} предметов в ${G().name}?`)) return;
                await listAll(accId);
            };
        });

        state.panel.content.querySelectorAll('[data-action="remove-all"]').forEach(btn => {
            btn.onclick = async (ev) => {
                ev.stopPropagation();
                const accId = btn.dataset.acc;
                const cnt = state.data.itemsByAcc[String(accId)]?.store.length || 0;
                if (!confirm(`Снять ${cnt} товаров в ${G().name}?`)) return;
                await removeAll(accId);
            };
        });

        state.panel.content.querySelectorAll('[data-action="relist-all"]').forEach(btn => {
            btn.onclick = async (ev) => {
                ev.stopPropagation();
                const accId = btn.dataset.acc;
                const acc = state.data.itemsByAcc[String(accId)];
                let needRelist = 0;
                for (const it of (acc?.store || [])) {
                    const curApi = priceCurrent(it);
                    const newApi = apiPriceForListing(it);
                    if (newApi > 0 && Math.abs(newApi - curApi) >= CONFIG.reevalEpsilon) needRelist++;
                }
                if (!needRelist) { toast('Все цены актуальны', 'info'); return; }
                if (!confirm(`Перевыставить ${needRelist} товаров в ${G().name}?\n(через PATCH, без снятия)`)) return;
                await relistAll(accId);
            };
        });

        state.panel.content.querySelectorAll('[data-action="stop"]').forEach(btn => {
            btn.onclick = (ev) => { ev.stopPropagation(); requestCancel(btn.dataset.acc); };
        });

        state.panel.content.querySelectorAll('.acc').forEach(el => {
            const id = el.dataset.acc;
            if (state.openAccs.has(id)) {
                const body = el.querySelector('.acc-body');
                if (body) body.style.display = 'block';
            }
        });
    }

    function renderItemRow(accId, it, isStore) {
        const name = it.name || '—';
        const img  = getItemImage(it);
        const minP = priceRub(it, 'minimum');
        const recP = priceRub(it, 'recommended');
        const curApi = priceCurrent(it);
        const curDisplay = displayFromApi(curApi);
        const listP = priceForListing(it);
        const apiP = apiPriceForListing(it);
        const abbr = getPetAbbr(it);

        let btn;
        if (!isStore) {
            btn = listP > 0
                ? `<button data-action="list" data-acc="${esc(accId)}" data-item="${esc(it.id)}" data-price="${listP}" title="В API уйдёт ${fmtRub(apiP)}" style="background:#2a6cff;color:#fff;border:none;padding:4px 10px;border-radius:6px;cursor:pointer;font-size:11px">Выставить за ${fmtRub(listP)}</button>`
                : `<span title="мин и рек < ${CONFIG.minPriceThreshold} ₽" style="color:#8b93a3;font-size:11px">мало цены</span>`;
        } else {
            const canRelist = listP > 0 && Math.abs(apiP - curApi) >= CONFIG.reevalEpsilon;
            const diff = listP - curDisplay;
            const diffColor = diff > 0 ? '#8be28b' : '#ff9a9a';
            const diffText = canRelist ? ` <small style="color:${diffColor}">(${diff > 0 ? '+' : ''}${diff.toFixed(2)})</small>` : '';
            const relistBtn = canRelist
                ? `<button data-action="relist" data-acc="${esc(accId)}" data-item="${esc(it.id)}" title="Перевыставить за ${fmtRub(listP)}" style="background:#7a4a00;color:#fff;border:none;padding:4px 10px;border-radius:6px;cursor:pointer;font-size:11px;margin-right:6px">🔄 → ${fmtRub(listP)}</button>`
                : '';
            btn = `
                ${relistBtn}
                <span style="color:#ff9a3c;font-weight:600;margin-right:8px">${fmtRub(curDisplay)}${diffText}</span>
                <button data-action="remove" data-acc="${esc(accId)}" data-item="${esc(it.id)}" style="background:#6a2a2a;color:#fff;border:none;padding:4px 10px;border-radius:6px;cursor:pointer;font-size:11px">Снять</button>
            `;
        }

        return `
            <tr style="border-bottom:1px solid #232833">
                <td style="padding:6px 4px;width:44px">${img ? `<img src="${esc(img)}" width="36" height="36" style="object-fit:contain;background:#0f131a;border-radius:6px">` : ''}</td>
                <td style="padding:6px 4px"><b>${esc(name)}</b>${abbr ? ` <span style="color:#7ec8ff">${abbr}</span>` : ''}</td>
                <td style="padding:6px 4px;text-align:right;color:#8be28b">${fmtRub(minP)}</td>
                <td style="padding:6px 4px;text-align:right;color:#ffd93c">${fmtRub(recP)}</td>
                <td style="padding:6px 4px;text-align:right;width:340px;white-space:nowrap">${btn}</td>
            </tr>
        `;
    }

    function attachShiftHandler() {
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Shift' && !e.repeat) {
                const tag = (document.activeElement?.tagName || '').toLowerCase();
                if (tag === 'input' || tag === 'textarea' || document.activeElement?.isContentEditable) return;
                e.preventDefault();
                togglePanel();
                if (!state.data && !state.loading && !isHardStopped()) loadData();
            }
        }, true);
    }

    function startPolling() {
        if (state.timer) clearInterval(state.timer);
        state.timer = setInterval(() => {
            if (document.hidden) return;
            if (state.loading) return;
            if (!state.visible) return;
            if (state.busyAccs.size > 0) return;
            if (isHardStopped()) return;
            if (Date.now() < state.rateLimitedUntil) return;
            loadData(true);
        }, CONFIG.pollMs);
    }

    function watchToken() {
        setInterval(() => {
            if (isHardStopped()) return;
            const t = getAccessToken();
            if (t && t !== state.token && !state.loading) {
                toast('Токен обновлён, перезагружаю…', 'info');
                loadData(true);
            }
        }, 30000);
    }

    function init() {
        if (document.getElementById('sp-panel')) return;
        ensureToasts();
        buildPanel();
        buildToggleButton();
        attachShiftHandler();
        watchToken();
        startPolling();
        setTimeout(() => { if (!isHardStopped()) loadData(true); }, 4000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();