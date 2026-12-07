/**
 * 跟本地 ollama 说话的那一层。
 *
 * 为什么单独一层：三个工具（视觉/代码/摘要）都是「发一段 prompt，拿一段文本」，
 * 差别只在模型、图片、token 预算。把这层抽出来，工具定义那边就只剩参数校验和文案。
 *
 * ⚠️ 实测踩出来的两个坑（2026-12-07 在本机 3060 6GB 上验的，不是推测）：
 *
 *   1. **qwen3-vl 系列默认走 thinking，而且 thinking 会吃光 num_predict。**
 *      num_predict=20/30/60/120/200 全部 response=""、done_reason=length，
 *      正文一个字都没有，全被思考填满。给到 2000 才出正文
 *      （那时 thinking≈1500 字符，正文正常）。
 *      ⇒ 本模块的做法：**先按调用方给的预算跑，若正文为空且被截断，自动抬预算重试一次**。
 *        抬到 4000 是实测的安全值，不是拍的。
 *
 *   2. **think:false 和 /no_think 对 qwen3-vl 无效。**
 *      /api/generate 与 /api/chat 都试过，thinking 照样跑（长度 52～231 字符不等）。
 *      ⇒ 不要指望关掉它，只能给足预算 + 把 thinking 从结果里剥掉。
 *        thinking 正文对调用方没用（那是模型的草稿纸），但**耗时是真的**，
 *        所以返回值里带上 thinkingChars，让上层能看出这次值不值。
 *
 * 另外：qwen2.5-coder 没有 thinking（thinking=0），正常出正文。
 */

/** ollama 服务地址。可用 DSH_LOCAL_LLM_URL 覆盖（换成远程推理机时用得上）。 */
export const OLLAMA_BASE = (process.env.DSH_LOCAL_LLM_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');

/** 默认模型。选型理由见 README：6GB 显存下 4b 全 GPU、8b 一半跑 CPU。 */
export const DEFAULT_VISION_MODEL = process.env.DSH_LOCAL_LLM_VISION || 'qwen3-vl:4b';
export const DEFAULT_CODE_MODEL = process.env.DSH_LOCAL_LLM_CODE || 'qwen2.5-coder:7b';

/**
 * 摘要默认用 coder，**不用** qwen3-vl。
 * 同一个摘要任务实测（2026-12-07，本机）：
 *   qwen3-vl:4b      11.2s  thinking 1676 字  正文**空**（900 预算全被思考吃掉）
 *   qwen2.5-coder:7b  9.7s  thinking 0      干净的四条要点
 *   qwen35-4b:32k    19.0s  thinking 0      把思考过程当正文吐出来，成垃圾
 * ⇒ 摘要这种「短输入短输出」的任务，thinking 是纯亏。选无 thinking 的 coder。
 * 要用 qwen3-vl 摘要也可以，但得把 numPredict 给到 2000 以上（见 generate 的重试逻辑）。
 */
export const DEFAULT_TEXT_MODEL = process.env.DSH_LOCAL_LLM_TEXT || 'qwen2.5-coder:7b';

/** 正文被截断时的重试预算。实测 2000 出正文，4000 留余量。 */
const RETRY_BUDGET = 4000;

/** 单次请求的墙钟上限（毫秒）。本地首次加载模型可能要几十秒，给足。 */
const DEFAULT_TIMEOUT_MS = 10 * 60_000;

/** 带超时与更好错误信息的 fetch。 */
async function fetchJson(url, init = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
        const res = await fetch(url, { ...init, signal: ctl.signal });
        const text = await res.text();
        if (!res.ok) {
            // ollama 的错误体是 {"error":"..."}，把原文透出去比吞掉有用得多。
            let detail = text;
            try {
                const j = JSON.parse(text);
                if (j && j.error) detail = j.error;
            } catch { /* 不是 JSON 就用原文 */ }
            throw new Error(`ollama ${res.status}：${detail}`);
        }
        return JSON.parse(text);
    } catch (e) {
        if (e && e.name === 'AbortError') {
            throw new Error(`等 ollama 超时（${Math.round(timeoutMs / 1000)} 秒）。模型可能在冷加载，或显存不够在走 CPU。`);
        }
        // 连接被拒 = 服务没起，这个提示比 ECONNREFUSED 好懂。
        if (e && (e.code === 'ECONNREFUSED' || /fetch failed/i.test(String(e.message)))) {
            throw new Error(`连不上 ollama（${OLLAMA_BASE}）。先确认它在跑：\n  ollama serve\n或检查 DSH_LOCAL_LLM_URL。`);
        }
        throw e;
    } finally {
        clearTimeout(timer);
    }
}

/** 服务是否活着 + 版本。 */
export async function ping(timeoutMs = 5000) {
    const j = await fetchJson(`${OLLAMA_BASE}/api/version`, {}, timeoutMs);
    return { ok: true, version: String(j.version ?? '?'), base: OLLAMA_BASE };
}

/** 本地有哪些模型。 */
export async function listModels(timeoutMs = 10_000) {
    const j = await fetchJson(`${OLLAMA_BASE}/api/tags`, {}, timeoutMs);
    const models = Array.isArray(j.models) ? j.models : [];
    return models.map((m) => ({
        name: String(m.name ?? m.model ?? '?'),
        sizeGB: Number(m.size ?? 0) / 1e9,
        family: m.details?.family ?? '',
        params: m.details?.parameter_size ?? '',
        quant: m.details?.quantization_level ?? '',
        modifiedAt: m.modified_at ?? ''
    }));
}

/** 正在占用显存的模型（ollama ps）。判断「这次会不会冷加载」用得到。 */
export async function runningModels(timeoutMs = 10_000) {
    const j = await fetchJson(`${OLLAMA_BASE}/api/ps`, {}, timeoutMs);
    const models = Array.isArray(j.models) ? j.models : [];
    return models.map((m) => ({
        name: String(m.name ?? '?'),
        sizeGB: Number(m.size ?? 0) / 1e9,
        processor: String(m.processor ?? ''),   // 形如 "100% GPU" 或 "47%/53% CPU/GPU"
        context: m.context_length ?? m.context ?? null,
        expiresAt: m.expires_at ?? ''
    }));
}

/**
 * 跑一次生成。
 *
 * @param {object} opts
 * @param {string} opts.model
 * @param {string} opts.prompt
 * @param {string[]} [opts.images]      base64 字符串数组（不带 data: 前缀）
 * @param {number} [opts.numPredict]
 * @param {number} [opts.temperature]
 * @param {number} [opts.numCtx]
 * @param {string} [opts.system]
 * @param {boolean} [opts.retryOnEmpty] 正文空且被截断时是否自动抬预算重试（默认 true）
 * @returns {Promise<{text:string, thinkingChars:number, model:string, evalCount:number, tokPerSec:number, elapsedMs:number, retried:boolean, truncated:boolean, doneReason:string}>}
 */
export async function generate(opts = {}) {
    const model = String(opts.model || DEFAULT_TEXT_MODEL);
    const prompt = String(opts.prompt ?? '');
    const images = Array.isArray(opts.images) ? opts.images.filter(Boolean) : [];
    const numPredict = clampInt(opts.numPredict, 256, 32000, 1200);
    const temperature = typeof opts.temperature === 'number' ? opts.temperature : 0.2;
    const numCtx = clampInt(opts.numCtx, 2048, 131072, 8192);
    const retryOnEmpty = opts.retryOnEmpty !== false;

    const one = async (budget) => {
        const body = {
            model,
            prompt,
            stream: false,
            options: { num_predict: budget, temperature, num_ctx: numCtx }
        };
        if (opts.system) body.system = String(opts.system);
        if (images.length) body.images = images;

        const started = Date.now();
        const j = await fetchJson(`${OLLAMA_BASE}/api/generate`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body)
        });
        const elapsedMs = Date.now() - started;
        const evalCount = Number(j.eval_count ?? 0);
        const evalNs = Number(j.eval_duration ?? 0);
        return {
            text: String(j.response ?? ''),
            thinkingChars: String(j.thinking ?? '').length,
            model: String(j.model ?? model),
            evalCount,
            tokPerSec: evalNs > 0 ? evalCount / (evalNs / 1e9) : 0,
            elapsedMs,
            doneReason: String(j.done_reason ?? ''),
            loadMs: Number(j.load_duration ?? 0) / 1e6
        };
    };

    let r = await one(numPredict);
    let retried = false;

    // 坑 1 的兜底：正文空 + 被截断 = 钱全花在思考上了。抬预算再来一次。
    if (retryOnEmpty && !r.text.trim() && r.doneReason === 'length' && numPredict < RETRY_BUDGET) {
        r = await one(RETRY_BUDGET);
        retried = true;
    }

    return {
        text: r.text.trim(),
        thinkingChars: r.thinkingChars,
        model: r.model,
        evalCount: r.evalCount,
        tokPerSec: Number(r.tokPerSec.toFixed(1)),
        elapsedMs: r.elapsedMs,
        loadMs: Math.round(r.loadMs),
        retried,
        truncated: r.doneReason === 'length' && !r.text.trim(),
        doneReason: r.doneReason
    };
}

/** 把整数夹在范围内；非法值回落到默认。 */
export function clampInt(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(Math.max(Math.trunc(n), min), max);
}

/**
 * 把耗时与吞吐折成一行脚注，附在每次结果末尾。
 * 存在的理由：本地模型的速度差异极大（4b 65 tok/s vs 8b 11 tok/s），
 * 不标出来，调用方会误以为「刚才那下卡了」。
 */
export function perfNote(r) {
    const bits = [`${r.model}`, `${r.tokPerSec} tok/s`, `${(r.elapsedMs / 1000).toFixed(1)}s`];
    if (r.loadMs > 500) bits.push(`冷加载 ${(r.loadMs / 1000).toFixed(1)}s`);
    if (r.thinkingChars > 0) bits.push(`思考 ${r.thinkingChars} 字（已丢弃）`);
    if (r.retried) bits.push('正文空→已自动抬预算重试');
    if (r.truncated) bits.push('⚠️ 预算仍不足，正文被截断');
    return `— ${bits.join(' · ')}`;
}
