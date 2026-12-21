/**
 * CapSolver API solver (alternativa/fallback a la extension OMO Captcha).
 * Docs: https://docs.capsolver.com/en/guide/captcha/ReCaptchaV2/
 *
 * Env: CAPSOLVER_API_KEY (obligatoria), CAPSOLVER_API_URL (opcional, default https://api.capsolver.com)
 */
import axios from 'axios';
import logger from '../utils/logger.js';

const POLL_INTERVAL_MS = 2000;
const DEFAULT_TIMEOUT_MS = 180000;

const apiBase = () => (process.env.CAPSOLVER_API_URL || 'https://api.capsolver.com').replace(/\/+$/, '');
const apiKey = () => process.env.CAPSOLVER_API_KEY || '';

export function isCapSolverEnabled() {
    return !!apiKey();
}

/** Devuelve el saldo de la cuenta CapSolver: { errorId, balance, ... } */
export async function getCapSolverBalance() {
    if (!apiKey()) throw new Error('CAPSOLVER_API_KEY is not set');
    const response = await axios.post(`${apiBase()}/getBalance`, { clientKey: apiKey() }, { timeout: 20000 });
    return response.data;
}

/**
 * Resuelve un reCAPTCHA v2 (checkbox / invisible) con CapSolver y devuelve el token gRecaptchaResponse.
 */
export async function solveRecaptcha({ sitekey, pageurl, invisible = false, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    if (!apiKey()) throw new Error('CAPSOLVER_API_KEY is not set');
    if (!sitekey) throw new Error('reCAPTCHA sitekey not found');
    if (!pageurl) throw new Error('pageurl is required');

    const task = { type: 'ReCaptchaV2TaskProxyLess', websiteURL: pageurl, websiteKey: sitekey };
    if (invisible) task.isInvisible = true;

    const createResp = await axios.post(`${apiBase()}/createTask`, { clientKey: apiKey(), task }, { timeout: 30000 });
    const created = createResp.data || {};
    if (Number(created.errorId) !== 0 || !created.taskId) {
        throw new Error(`CapSolver createTask error: ${created.errorCode || 'unknown'} ${created.errorDescription || ''}`.trim());
    }
    const taskId = created.taskId;
    logger.info('CapSolver task created', { taskId, invisible });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        const resResp = await axios.post(`${apiBase()}/getTaskResult`, { clientKey: apiKey(), taskId }, { timeout: 30000 });
        const data = resResp.data || {};
        if (data.status === 'ready' && data.solution && data.solution.gRecaptchaResponse) {
            logger.info('CapSolver solved', { taskId });
            return data.solution.gRecaptchaResponse;
        }
        if (data.status === 'failed' || Number(data.errorId) !== 0) {
            throw new Error(`CapSolver error: ${data.errorCode || 'failed'} ${data.errorDescription || ''}`.trim());
        }
        // status === 'processing' -> seguir consultando
    }
    throw new Error('CapSolver timeout waiting for solution');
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
 * Si hay un reCAPTCHA en la pagina, lo resuelve con CapSolver y lo inyecta.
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
        logger.info('CapSolver token injected', { injectedFields: injected, invisible: info.invisible });
        return 'solved';
    } catch (error) {
        logger.warn('CapSolver could not solve reCAPTCHA', { error: error.message });
        return 'failed';
    }
}

export default {
    isCapSolverEnabled,
    getCapSolverBalance,
    solveRecaptcha,
    findRecaptcha,
    injectRecaptchaToken,
    solveRecaptchaIfPresent
};
