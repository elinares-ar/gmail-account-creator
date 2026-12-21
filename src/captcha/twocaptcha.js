/**
 * 2Captcha API solver (alternativa/fallback a la extension OMO Captcha).
 * Docs: https://2captcha.com/api-docs/recaptcha-v2
 *
 * Env: TWOCAPTCHA_API_KEY (obligatoria), TWOCAPTCHA_API_URL (opcional, default https://2captcha.com)
 */
import axios from 'axios';
import logger from '../utils/logger.js';

const POLL_INTERVAL_MS = 5000;
const DEFAULT_TIMEOUT_MS = 180000;

const apiBase = () => (process.env.TWOCAPTCHA_API_URL || 'https://2captcha.com').replace(/\/+$/, '');
const apiKey = () => process.env.TWOCAPTCHA_API_KEY || '';

function parseResponse(data) {
    if (typeof data === 'string') {
        try {
            return JSON.parse(data);
        } catch {
            return { status: 0, request: data.trim() };
        }
    }
    return data || {};
}

export function is2CaptchaEnabled() {
    return !!apiKey();
}

/** Devuelve el saldo de la cuenta 2Captcha: { status, request } */
export async function get2CaptchaBalance() {
    if (!apiKey()) throw new Error('TWOCAPTCHA_API_KEY is not set');
    const response = await axios.post(`${apiBase()}/res.php`, new URLSearchParams({
        key: apiKey(), action: 'getbalance', json: '1'
    }), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 20000 });
    return parseResponse(response.data);
}

/**
 * Resuelve un reCAPTCHA (v2 checkbox / invisible) con 2Captcha y devuelve el token.
 */
export async function solveRecaptcha({ sitekey, pageurl, invisible = false, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    if (!apiKey()) throw new Error('TWOCAPTCHA_API_KEY is not set');
    if (!sitekey) throw new Error('reCAPTCHA sitekey not found');
    if (!pageurl) throw new Error('pageurl is required');

    const params = { key: apiKey(), method: 'userrecaptcha', googlekey: sitekey, pageurl, json: '1' };
    if (invisible) params.invisible = '1';

    const inResp = await axios.post(`${apiBase()}/in.php`, new URLSearchParams(params), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 30000
    });
    const inData = parseResponse(inResp.data);
    if (String(inData.status) !== '1' || !inData.request) {
        throw new Error(`2Captcha in.php error: ${inData.request || JSON.stringify(inData)}`);
    }
    const taskId = inData.request;
    logger.info('2Captcha task created', { taskId, invisible });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        const resResp = await axios.post(`${apiBase()}/res.php`, new URLSearchParams({
            key: apiKey(), action: 'get', id: taskId, json: '1'
        }), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 30000 });
        const resData = parseResponse(resResp.data);
        if (String(resData.status) === '1' && resData.request) {
            logger.info('2Captcha solved', { taskId });
            return resData.request;
        }
        const msg = String(resData.request || '');
        if (msg === 'CAPCHA_NOT_READY' || msg === 'CAPTCHA_NOT_READY') continue;
        if (msg.startsWith('ERROR_')) throw new Error(`2Captcha error: ${msg}`);
    }
    throw new Error('2Captcha timeout waiting for solution');
}

/** Busca en la pagina un reCAPTCHA (data-sitekey o iframe de recaptcha). Devuelve {sitekey, invisible} o null. */
export async function findRecaptcha(page) {
    return await page.evaluate(() => {
        const candidates = [];
        document.querySelectorAll('[data-sitekey]').forEach((el) => {
            candidates.push({ sitekey: el.getAttribute('data-sitekey'), size: el.getAttribute('data-size') || '' });
        });
        document.querySelectorAll('iframe[src*="/recaptcha/"]').forEach((fr) => {
            try {
                const u = new URL(fr.src, location.href);
                const k = u.searchParams.get('k');
                if (k) candidates.push({ sitekey: k, size: u.searchParams.get('size') || '' });
            } catch (e) { /* ignore */ }
        });
        const valid = candidates.find((c) => c.sitekey && /^[A-Za-z0-9_-]{20,}$/.test(c.sitekey));
        if (!valid) return null;
        return { sitekey: valid.sitekey, invisible: valid.size === 'invisible' };
    });
}

/** Inyecta el token en los textarea g-recaptcha-response y dispara los callbacks de grecaptcha. */
export async function injectRecaptchaToken(page, token) {
    return await page.evaluate((tk) => {
        let count = 0;
        const setValue = (el) => {
            if (!el) return;
            try {
                const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value');
                if (desc && desc.set) desc.set.call(el, tk); else el.value = tk;
            } catch { el.value = tk; }
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            count++;
        };
        document.querySelectorAll('textarea[name="g-recaptcha-response"], #g-recaptcha-response, [name="g-recaptcha-response"]').forEach(setValue);
        try {
            const cfg = window.___grecaptcha_cfg;
            if (cfg && cfg.clients) {
                const seen = new Set();
                const stack = Object.values(cfg.clients);
                while (stack.length) {
                    const o = stack.pop();
                    if (!o || typeof o !== 'object' || seen.has(o)) continue;
                    seen.add(o);
                    if (typeof o.callback === 'function') {
                        try { o.callback(tk); count++; } catch (e) { /* ignore */ }
                    }
                    if (seen.size < 400) {
                        for (const k of Object.keys(o)) {
                            const v = o[k];
                            if (v && typeof v === 'object') stack.push(v);
                        }
                    }
                }
            }
        } catch (e) { /* ignore */ }
        return count;
    }, token);
}

/**
 * Si hay un reCAPTCHA en la pagina, lo resuelve con 2Captcha y lo inyecta.
 * Devuelve: 'solved' | 'not_present' | 'no_key' | 'failed'
 */
export async function solveRecaptchaIfPresent(page, options = {}) {
    if (!apiKey()) return 'no_key';
    let info = null;
    const attempts = options.detectAttempts ?? 1;
    for (let i = 0; i < attempts; i++) {
        try { info = await findRecaptcha(page); } catch { info = null; }
        if (info) break;
        if (i < attempts - 1) await page.waitForTimeout(options.detectIntervalMs ?? 1000);
    }
    if (!info) return 'not_present';
    try {
        const token = await solveRecaptcha({
            sitekey: info.sitekey, pageurl: page.url(), invisible: info.invisible, timeoutMs: options.timeoutMs
        });
        const injected = await injectRecaptchaToken(page, token);
        logger.info('2Captcha token injected', { injectedFields: injected, invisible: info.invisible });
        return 'solved';
    } catch (error) {
        logger.warn('2Captcha could not solve reCAPTCHA', { error: error.message });
        return 'failed';
    }
}

export default {
    is2CaptchaEnabled,
    get2CaptchaBalance,
    solveRecaptcha,
    findRecaptcha,
    injectRecaptchaToken,
    solveRecaptchaIfPresent
};
