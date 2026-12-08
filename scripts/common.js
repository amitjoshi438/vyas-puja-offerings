// ============================================
// Shared helpers (exposed as window.VP)
// Data loading, normalisation, header, reveal-on-scroll
// ============================================
(function () {
    'use strict';

    const config = window.VYASA_CONFIG || { years: [], limits: {} };
    const years = (config.years || []).slice().sort((a, b) => b.year - a.year);
    const yearCache = new Map();
    const LIVE_TIMEOUT_MS = 15000;

    // ---------- Formatting ----------
    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function ordinal(n) {
        const s = ['th', 'st', 'nd', 'rd'];
        const v = n % 100;
        return n + (s[(v - 20) % 10] || s[v] || s[0]);
    }

    function formatNumber(n) {
        return Number(n || 0).toLocaleString('en-US');
    }

    function cleanLine(value) {
        return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    }

    function cleanText(value) {
        return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
    }

    function formatLocation(offering) {
        return [offering.city, offering.country].filter(Boolean).join(', ');
    }

    // ---------- Years ----------
    function getYear(year) {
        return years.find(y => y.year === Number(year)) || null;
    }

    function currentYear() {
        return getYear(config.currentYear) || years[0] || null;
    }

    function isSubmissionOpen(yearConfig) {
        if (!yearConfig || !yearConfig.submissionsOpen) return false;
        if (!yearConfig.closesOn) return true;
        const closes = new Date(yearConfig.closesOn + 'T23:59:59');
        return !isNaN(closes) && Date.now() <= closes.getTime();
    }

    function hasEndpoint() {
        return typeof config.submissionEndpoint === 'string' && /^https:\/\//.test(config.submissionEndpoint.trim());
    }

    // ---------- Data ----------
    // Accepts both the legacy Google-Form shape ("Your Name", "Your Offering ", ...)
    // and the clean shape returned by the Apps Script ({ id, name, city, country, offering }).
    function normalizeOffering(raw, year, fallbackId) {
        if (!raw || typeof raw !== 'object') return null;
        const pick = (keys, cleaner) => {
            for (const key of keys) {
                const v = cleaner(raw[key]);
                if (v) return v;
            }
            return '';
        };
        const name = pick(['name', 'Your Name'], cleanLine);
        const text = pick(['offering', 'text', 'Your Offering ', 'Your Offering'], cleanText);
        if (!name && !text) return null;

        return {
            id: raw.id ? String(raw.id) : fallbackId,
            name: name || 'Anonymous',
            city: pick(['city', 'Name of City you are from'], cleanLine),
            country: pick(['country', 'Country'], cleanLine),
            text,
            year: Number(year),
            submittedAt: raw.submittedAt || null,
            hasImage: raw.hasImage === true
        };
    }

    // ---------- Handwritten offerings (images) ----------
    // The image is fetched from the Apps Script only when someone opens that offering, and kept for next time.
    const imageCache = new Map();

    function loadOfferingImage(offering) {
        if (!offering || !offering.hasImage || !hasEndpoint()) return Promise.reject(new Error('No image'));
        if (imageCache.has(offering.id)) return imageCache.get(offering.id);
        const url = `${config.submissionEndpoint.trim()}?action=image&id=${encodeURIComponent(offering.id)}`;
        const pending = fetchJson(url, { timeout: 45000 }).then(data => {
            if (!data || data.ok !== true || typeof data.data !== 'string') throw new Error((data && data.error) || 'Unexpected response');
            const bin = atob(data.data);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            return URL.createObjectURL(new Blob([bytes], { type: data.mime || 'image/jpeg' }));
        });
        imageCache.set(offering.id, pending);
        // A failed attempt must not be remembered, so the reader can try again.
        pending.catch(() => imageCache.delete(offering.id));
        return pending;
    }

    function compareByName(a, b) {
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    }

    async function fetchJson(url, options = {}) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), options.timeout || 30000);
        try {
            const res = await fetch(url, { ...options, signal: controller.signal });
            if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
            return await res.json();
        } finally {
            clearTimeout(timer);
        }
    }

    async function loadStatic(yearConfig) {
        if (!yearConfig.dataFile) return [];
        const data = await fetchJson(yearConfig.dataFile);
        // Either a bare array, or a saved `?action=list` response ({ ok, offerings: [...] }).
        const list = Array.isArray(data) ? data : (data && Array.isArray(data.offerings) ? data.offerings : null);
        if (!list) throw new Error(`${yearConfig.dataFile} has no offerings array`);
        return list
            .map((raw, i) => normalizeOffering(raw, yearConfig.year, `${yearConfig.year}-${i}`))
            .filter(Boolean);
    }

    async function loadLive(yearConfig) {
        if (!yearConfig.live || !hasEndpoint()) return [];
        const url = `${config.submissionEndpoint.trim()}?action=list&year=${encodeURIComponent(yearConfig.year)}`;
        const data = await fetchJson(url, { timeout: LIVE_TIMEOUT_MS });
        if (!data || data.ok !== true || !Array.isArray(data.offerings)) {
            throw new Error((data && data.error) || 'Unexpected response from submission endpoint');
        }
        return data.offerings
            .map((raw, i) => normalizeOffering(raw, yearConfig.year, `${yearConfig.year}-live-${i}`))
            .filter(Boolean);
    }

    function loadYear(year) {
        const yearConfig = getYear(year);
        if (!yearConfig) return Promise.resolve({ year: Number(year), offerings: [], errors: ['Unknown year'] });
        if (yearCache.has(yearConfig.year)) return yearCache.get(yearConfig.year);

        const promise = Promise.allSettled([loadStatic(yearConfig), loadLive(yearConfig)]).then(results => {
            const errors = [];
            const seen = new Set();
            const offerings = [];
            results.forEach(r => {
                if (r.status === 'rejected') {
                    console.warn(`[Offerings] Could not load part of ${yearConfig.year}:`, r.reason);
                    errors.push(String(r.reason && r.reason.message || r.reason));
                    return;
                }
                r.value.forEach(o => {
                    if (seen.has(o.id)) return;
                    seen.add(o.id);
                    offerings.push(o);
                });
            });
            offerings.sort(compareByName);
            return { year: yearConfig.year, offerings, errors };
        });

        yearCache.set(yearConfig.year, promise);
        return promise;
    }

    function loadAllYears() {
        return Promise.all(years.map(y => loadYear(y.year)));
    }

    function offeringUrl(offering) {
        return `offerings.html?year=${offering.year}#o=${encodeURIComponent(offering.id)}`;
    }

    function prefersReducedMotion() {
        return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }

    // ---------- Header ----------
    function initHeader() {
        const header = document.querySelector('.site-header');
        if (!header) return;
        const toggle = header.querySelector('.nav-toggle');
        const nav = header.querySelector('.site-nav');

        if (toggle && nav) {
            const setOpen = open => {
                header.classList.toggle('nav-open', open);
                toggle.setAttribute('aria-expanded', String(open));
            };
            toggle.addEventListener('click', () => setOpen(!header.classList.contains('nav-open')));
            nav.addEventListener('click', e => { if (e.target.closest('a')) setOpen(false); });
            document.addEventListener('keydown', e => { if (e.key === 'Escape') setOpen(false); });
        }

        const onScroll = () => header.classList.toggle('is-scrolled', window.scrollY > 8);
        onScroll();
        window.addEventListener('scroll', onScroll, { passive: true });
    }

    // ---------- Announcement band (`announcement` in config.js) ----------
    const ANNOUNCE_KEY = 'vp-announcement-closed';

    // Closing is remembered per wording, so a new notice shows again to everyone.
    function announcementId(a) {
        const s = `${cleanLine(a.title)}|${cleanLine(a.text)}`;
        let h = 0;
        for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
        return String(h >>> 0);
    }

    function initAnnouncement() {
        const a = config.announcement;
        const header = document.querySelector('.site-header');
        if (!a || !header || !cleanLine(a.title)) return;
        if (a.until) {
            const end = new Date(a.until + 'T23:59:59');
            if (!isNaN(end) && Date.now() > end.getTime()) return;
        }
        let href = '';
        if (cleanLine(a.link)) {
            let target = null;
            try { target = new URL(cleanLine(a.link), location.href); } catch (_) { /* bad link: show without it */ }
            if (target && target.pathname === location.pathname) return;   // already on that page
            if (target && /^https?:$/.test(target.protocol)) href = cleanLine(a.link);
        }
        const id = announcementId(a);
        try {
            if (localStorage.getItem(ANNOUNCE_KEY) === id) return;
        } catch (_) { /* storage blocked: show it */ }

        const title = cleanLine(a.title);
        const text = cleanLine(a.text);
        const arrowSvg = cls => `<svg class="announce-arrow${cls}" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4 10h11M11 5l5 5-5 5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
        // Keep the arrow on the same line as the last word.
        const withArrow = (s, cls) => {
            if (!href) return escapeHtml(s);
            const cut = s.lastIndexOf(' ') + 1;
            return `${escapeHtml(s.slice(0, cut))}<span class="announce-nowrap">${escapeHtml(s.slice(cut))}${arrowSvg(cls)}</span>`;
        };
        // On phones the second line is hidden, so the title then carries its own arrow.
        const body = text
            ? `<strong class="announce-title">${withArrow(title, ' announce-arrow--phone')}</strong> <span class="announce-text">${withArrow(text, '')}</span>`
            : `<strong class="announce-title">${withArrow(title, '')}</strong>`;

        const band = document.createElement('aside');
        band.className = 'announce';
        band.setAttribute('aria-label', 'Announcement');
        band.innerHTML = `
            <div class="announce-wrap">
                <div class="container announce-inner">
                    <div class="announce-center">
                        <span class="announce-flowers" aria-hidden="true"><i></i><i></i><i></i></span>
                        ${href
                            ? `<a class="announce-message" href="${escapeHtml(href)}">${body}</a>`
                            : `<p class="announce-message">${body}</p>`}
                    </div>
                    <button class="announce-close" type="button" aria-label="Close this notice">
                        <svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M5.5 5.5l9 9M14.5 5.5l-9 9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
                    </button>
                </div>
            </div>`;

        band.querySelector('.announce-close').addEventListener('click', () => {
            try { localStorage.setItem(ANNOUNCE_KEY, id); } catch (_) { /* closes for this visit only */ }
            const brand = header.querySelector('a, button');
            if (brand) brand.focus({ preventScroll: true });
            let removed = false;
            const remove = () => { if (!removed) { removed = true; band.remove(); } };
            band.addEventListener('transitionend', e => {
                if (e.target === band && e.propertyName === 'grid-template-rows') remove();
            });
            setTimeout(remove, 700);
            band.classList.add('is-closing');
        });

        header.parentNode.insertBefore(band, header);
    }

    // ---------- Reveal on scroll ----------
    function initReveal(root = document) {
        const items = root.querySelectorAll('[data-reveal]:not(.is-visible)');
        if (!items.length) return;
        if (!('IntersectionObserver' in window) || prefersReducedMotion()) {
            items.forEach(el => el.classList.add('is-visible'));
            return;
        }
        const io = new IntersectionObserver(entries => {
            entries.forEach(entry => {
                if (entry.isIntersecting) {
                    entry.target.classList.add('is-visible');
                    io.unobserve(entry.target);
                }
            });
        }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
        items.forEach(el => io.observe(el));
    }

    // ---------- Year text bindings ----------
    function bindYearText() {
        const cy = currentYear();
        if (!cy) return;
        document.querySelectorAll('[data-current-year]').forEach(el => { el.textContent = cy.year; });
        document.querySelectorAll('[data-current-edition]').forEach(el => { el.textContent = ordinal(cy.edition); });
    }

    window.VP = {
        config,
        years,
        getYear,
        currentYear,
        isSubmissionOpen,
        hasEndpoint,
        normalizeOffering,
        loadYear,
        loadAllYears,
        offeringUrl,
        loadOfferingImage,
        escapeHtml,
        ordinal,
        formatNumber,
        formatLocation,
        prefersReducedMotion,
        initReveal
    };

    // While this year's form is closed, `.open-only` elements hide and `.closed-only` ones show (see main.css).
    document.documentElement.classList.toggle('offers-closed', !isSubmissionOpen(currentYear()));

    // Added straight away (this script sits at the end of <body>) so the page doesn't jump.
    if (document.querySelector('.site-header')) initAnnouncement();
    else document.addEventListener('DOMContentLoaded', initAnnouncement);

    document.addEventListener('DOMContentLoaded', () => {
        bindYearText();
        initHeader();
        initReveal();
    });
})();
