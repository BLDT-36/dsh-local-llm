/**
 * 四个工具的定义。契约放一处，执行细节在 ollama.js / image.js。
 *
 * ⚠️ 两条硬约束（跟 pr-desk / comfyui-image 核对过的，不是猜的）：
 *   1. `parameters` 必须是**原始 JSON Schema**；DSH 只支持 JSON Schema 子集，
 *      `minimum` / `maximum` / `format` 这类会被直接拒绝 —— 范围写进 description。
 *   2. 工具对象是普通 JS 对象 `{ name, description, parameters, output, execute }`，
 *      不 import 任何 `@deepseek-ai/*` 类型。
 */
import {
    generate, perfNote, listModels, runningModels, ping, clampInt,
    DEFAULT_VISION_MODEL, DEFAULT_CODE_MODEL, DEFAULT_TEXT_MODEL, OLLAMA_BASE
} from './ollama.js';
import { loadImage, MAX_IMAGE_BYTES } from './image.js';

/* ─────────────── 共用：把结果折成工具返回体 ─────────────── */

function ok(text, extra = {}) {
    return { text, ...extra };
}

function err(e) {
    const msg = e && e.message ? e.message : String(e);
    return { text: `出错了：${msg}`, error: msg };
}

/* ═══════════════════ 工具 1：状态 ═══════════════════ */

export const STATUS_TOOL_NAME = 'local_llm_status';

const STATUS_DESCRIPTION = [
    '看本机 ollama 是否在跑、装了哪些模型、哪个正占着显存。',
    '',
    '零 API 花费。调用本地模型前想知道「现在能不能用、冷加载会不会很久」时先看它。',
    '`ollama ps` 那一栏的 processor 字段最关键：显示 `100% GPU` 说明全在显卡上（快），',
    '`47%/53% CPU/GPU` 说明显存不够、一半在 CPU 上跑（慢 3～5 倍）。'
].join('\n');

const STATUS_SCHEMA = {
    type: 'object',
    properties: {
        probe: {
            type: 'boolean',
            description: 'true = 额外做一次真实推理（约 3～20 秒，冷加载更久），确认链路真的能出字。默认 false 只查服务与清单。'
        }
    }
};

const STATUS_OUTPUT_SCHEMA = {
    type: 'object',
    properties: {
        text: { type: 'string', description: '给人看的报告' },
        online: { type: 'boolean', description: '服务是否可达' },
        models: { type: 'array', items: { type: 'string' }, description: '已装模型名' }
    }
};

export function createStatusTool() {
    return {
        name: STATUS_TOOL_NAME,
        description: STATUS_DESCRIPTION,
        parameters: STATUS_SCHEMA,
        output: {
            schema: STATUS_OUTPUT_SCHEMA,
            render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }]
        },
        async execute(args = {}) {
            const lines = [];
            let online = false;
            let models = [];
            try {
                const p = await ping();
                online = true;
                lines.push(`服务：在线 @ ${p.base}（ollama ${p.version}）`);
            } catch (e) {
                lines.push(`服务：**不可达** —— ${e.message}`);
                return { text: lines.join('\n'), online: false, models: [] };
            }

            try {
                const list = await listModels();
                models = list.map((m) => m.name);
                lines.push('');
                lines.push(`已装 ${list.length} 个模型：`);
                for (const m of list.sort((a, b) => b.sizeGB - a.sizeGB)) {
                    lines.push(`  ${m.name.padEnd(22)} ${m.sizeGB.toFixed(1).padStart(5)} GB  ${m.params} ${m.quant}`);
                }
            } catch (e) {
                lines.push(`（读模型清单失败：${e.message}）`);
            }

            try {
                const running = await runningModels();
                lines.push('');
                if (!running.length) {
                    lines.push('当前没有模型驻留显存（下次调用是冷加载，第一次会慢）。');
                } else {
                    lines.push('正在占用显存：');
                    for (const r of running) {
                        const warn = /CPU/.test(r.processor) && !/^100%\s*GPU/.test(r.processor)
                            ? '  ← 显存不够，部分在 CPU 上跑，会慢'
                            : '';
                        lines.push(`  ${r.name.padEnd(22)} ${r.sizeGB.toFixed(1)} GB  [${r.processor}]  ctx=${r.context ?? '?'}${warn}`);
                    }
                }
            } catch { /* ps 失败不影响主流程 */ }

            lines.push('');
            lines.push(`默认模型：视觉 ${DEFAULT_VISION_MODEL} / 代码 ${DEFAULT_CODE_MODEL} / 文本 ${DEFAULT_TEXT_MODEL}`);

            if (args.probe) {
                lines.push('');
                lines.push('探针：真的要一次字……');
                try {
                    const r = await generate({ model: DEFAULT_TEXT_MODEL, prompt: '只回答两个字：在的', numPredict: 400, temperature: 0 });
                    if (r.text) {
                        lines.push(`  回复「${r.text}」 ${perfNote(r)}`);
                    } else {
                        lines.push(`  ⚠️ 正文为空（done_reason=${r.doneReason}，思考 ${r.thinkingChars} 字）—— 这个模型的思考吃光了预算，实际调用时本插件会自动抬预算重试。`);
                    }
                } catch (e) {
                    lines.push(`  失败：${e.message}`);
                }
            }

            return { text: lines.join('\n'), online, models };
        }
    };
}

/* ═══════════════════ 工具 2：看图 ═══════════════════ */

export const VISION_TOOL_NAME = 'local_vision';

const VISION_DESCRIPTION = [
    '用**本机**的视觉模型看图，零 API 花费。',
    '',
    '什么时候用它而不是我自己的视觉：',
    '  - 只是想认字、认布局、读截图里的按钮和字段 —— 本地 4b 够用，且不花钱',
    '  - 要批量过几十张图，先让本地筛一遍，只把难的挑出来',
    '  - 不想把图传到外面去',
    '',
    '什么时候别用它：需要**推理**、需要判断美感、需要看懂复杂图表关系 —— 本地 4b 只会「看」不会「想」，',
    '它的中文表达也比云端模型差一个量级。那种情况直接自己看。',
    '',
    '实测（RTX 3060 Laptop 6GB，qwen3-vl:4b 全 GPU）：一张 1024×768 截图约 79 秒出 300 字描述。',
    '图片上限 8 MB。'
].join('\n');

const VISION_SCHEMA = {
    type: 'object',
    properties: {
        image: {
            type: 'string',
            description: '图片的绝对路径（png / jpg / jpeg / webp / gif / bmp）。相对路径按当前工作目录解析。'
        },
        prompt: {
            type: 'string',
            description: '要它看图回答什么。不传则用「描述这张图，包括所有可见文字」。问得越具体越准。'
        },
        model: {
            type: 'string',
            description: `模型名。默认 ${DEFAULT_VISION_MODEL}（6GB 显存下全 GPU，最快）。` +
                '要更强可以传 qwen3-vl:8b，但它一半会跑在 CPU 上，慢 4 倍左右。'
        },
        numPredict: {
            type: 'number',
            description: '最多生成多少 token，默认 700（够 300～400 字中文描述）。范围 128～8000。' +
                '⚠️ qwen3-vl 会把预算先花在「思考」上，给小了正文会是空的 —— 本工具会自动检测并抬预算重试，但多花一次时间。'
        },
        maxChars: {
            type: 'number',
            description: '返回文本截断到多少字符，默认 4000。防止一次塞太多进上下文。'
        }
    },
    required: ['image']
};

const VISION_OUTPUT_SCHEMA = {
    type: 'object',
    properties: {
        text: { type: 'string', description: '模型对图片的描述/回答，末尾附性能脚注' },
        model: { type: 'string', description: '实际用的模型' },
        elapsedMs: { type: 'number', description: '总耗时（毫秒）' },
        tokPerSec: { type: 'number', description: '生成速度' },
        imageBytes: { type: 'number', description: '图片大小（字节）' },
        error: { type: 'string', description: '出错时的原因' }
    }
};

export function createVisionTool(config = {}) {
    const defaultModel = String(config.visionModel || DEFAULT_VISION_MODEL);
    return {
        name: VISION_TOOL_NAME,
        description: VISION_DESCRIPTION,
        parameters: VISION_SCHEMA,
        output: {
            schema: VISION_OUTPUT_SCHEMA,
            render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }]
        },
        async execute(args = {}) {
            try {
                if (!args.image) throw new Error('要给 image（图片路径）。');
                const img = await loadImage(args.image);
                const prompt = String(args.prompt || '描述这张图里有什么，包括所有可见的文字。按从上到下、从左到右的顺序说。');
                const model = String(args.model || defaultModel);
                const numPredict = clampInt(args.numPredict, 128, 8000, 700);
                const maxChars = clampInt(args.maxChars, 200, 40000, 4000);

                const r = await generate({
                    model,
                    prompt,
                    images: [img.base64],
                    numPredict,
                    temperature: 0.1,
                    numCtx: 8192
                });

                if (!r.text) {
                    return {
                        text: `本地模型没出正文（done_reason=${r.doneReason}，思考 ${r.thinkingChars} 字）。\n` +
                            `这张图可能太复杂，或思考把预算吃光了。换个问法、或把 numPredict 调到 2000 再试。\n${perfNote(r)}`,
                        model: r.model, elapsedMs: r.elapsedMs, tokPerSec: r.tokPerSec,
                        imageBytes: img.bytes
                    };
                }

                const sizeNote = img.size && img.size.w
                    ? `${img.size.w}×${img.size.h} ${img.size.format} ${(img.bytes / 1024).toFixed(0)} KB`
                    : `${(img.bytes / 1024).toFixed(0)} KB`;
                const body = r.text.length > maxChars
                    ? `${r.text.slice(0, maxChars)}\n…（截断，原文 ${r.text.length} 字）`
                    : r.text;

                return {
                    text: `【${img.name}｜${sizeNote}】\n${body}\n\n${perfNote(r)}`,
                    model: r.model,
                    elapsedMs: r.elapsedMs,
                    tokPerSec: r.tokPerSec,
                    imageBytes: img.bytes
                };
            } catch (e) {
                return err(e);
            }
        }
    };
}

/* ═══════════════════ 工具 3：代码草稿 ═══════════════════ */

export const CODE_TOOL_NAME = 'local_code';

const CODE_DESCRIPTION = [
    '让**本机**的代码模型出一版草稿，零 API 花费。',
    '',
    '定位是「先出个能跑的毛坯」：函数骨架、正则、一次性脚本、样板代码、把伪代码翻译成真代码。',
    '',
    '⚠️ 它只有 7B，**不要拿它的输出直接交付**。实测它可以正确写出「返回第二大且不重复值」这种小题，',
    '但遇到需要读整个仓库上下文的改动会瞎编 API。正确的用法是：让它给出草稿 → 你审查 → 你改。',
    '',
    '速度参考（RTX 3060 Laptop 6GB，qwen2.5-coder:7b）：13～34 tok/s，一个 30 行的函数约 20 秒。',
    '它**没有 thinking**，不像 qwen3-vl 那样会吃光预算。'
].join('\n');

const CODE_SCHEMA = {
    type: 'object',
    properties: {
        task: {
            type: 'string',
            description: '要它写什么。写清语言、输入输出、边界条件。越具体越好。'
        },
        language: {
            type: 'string',
            description: '语言，例如 python / javascript / typescript / powershell / go / rust / sql。不传则从 task 里推断。'
        },
        context: {
            type: 'string',
            description: '可选的上下文：已有代码片段、要调用的函数签名、报错信息。有就传，能显著提高准确率。'
        },
        model: {
            type: 'string',
            description: `模型名。默认 ${DEFAULT_CODE_MODEL}。`
        },
        numPredict: {
            type: 'number',
            description: '最多生成多少 token，默认 1200（约 60～80 行代码）。范围 128～8000。'
        }
    },
    required: ['task']
};

const CODE_OUTPUT_SCHEMA = {
    type: 'object',
    properties: {
        text: { type: 'string', description: '模型给出的代码与说明，末尾附性能脚注' },
        model: { type: 'string', description: '实际用的模型' },
        elapsedMs: { type: 'number', description: '总耗时（毫秒）' },
        tokPerSec: { type: 'number', description: '生成速度' },
        error: { type: 'string', description: '出错时的原因' }
    }
};

export function createCodeTool(config = {}) {
    const defaultModel = String(config.codeModel || DEFAULT_CODE_MODEL);
    return {
        name: CODE_TOOL_NAME,
        description: CODE_DESCRIPTION,
        parameters: CODE_SCHEMA,
        output: {
            schema: CODE_OUTPUT_SCHEMA,
            render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }]
        },
        async execute(args = {}) {
            try {
                const task = String(args.task || '').trim();
                if (!task) throw new Error('要给 task（要它写什么）。');
                const language = String(args.language || '').trim();
                const context = String(args.context || '').trim();
                const model = String(args.model || defaultModel);
                const numPredict = clampInt(args.numPredict, 128, 8000, 1200);

                const system = [
                    '你是一个写代码的助手。只输出代码和必要的简短说明。',
                    '不要写「好的，我来帮你」这类开场白。',
                    '代码必须完整可运行，不要用注释省略中间部分。',
                    language ? `语言：${language}。` : ''
                ].filter(Boolean).join('\n');

                const prompt = context
                    ? `任务：${task}\n\n已有上下文：\n${context}`
                    : `任务：${task}`;

                const r = await generate({
                    model, prompt, system, numPredict,
                    temperature: 0.1,
                    numCtx: 8192
                });

                if (!r.text) {
                    return {
                        text: `本地模型没出正文（done_reason=${r.doneReason}）。把 numPredict 调大再试。\n${perfNote(r)}`,
                        model: r.model, elapsedMs: r.elapsedMs, tokPerSec: r.tokPerSec
                    };
                }

                return {
                    text: `${r.text}\n\n${perfNote(r)}`,
                    model: r.model,
                    elapsedMs: r.elapsedMs,
                    tokPerSec: r.tokPerSec
                };
            } catch (e) {
                return err(e);
            }
        }
    };
}

/* ═══════════════════ 工具 4：长文本压缩 ═══════════════════ */

export const SUMMARY_TOOL_NAME = 'local_summary';

const SUMMARY_DESCRIPTION = [
    '用本机模型压缩一段长文本（日志、报错、文档、聊天记录），零 API 花费。',
    '',
    '典型用法：一堆几百行的构建日志 / 抓下来的网页正文 / 上百条评论 —— 先让本地模型压成要点，',
    '你只看要点。省的是**你的上下文**，比省钱更值钱。',
    '',
    '⚠️ 本地 4b 的摘要质量有限：它能挑出明显的关键句，但会漏掉需要推理才能看出的因果。',
    '所以它适合「筛掉噪声」，不适合「代替判断」。压缩完的结论仍要你自己核。',
    '',
    '长文本会自动切块（默认 6000 字符一块）分别压缩再合并，避免超出上下文窗口。'
].join('\n');

const SUMMARY_SCHEMA = {
    type: 'object',
    properties: {
        text: {
            type: 'string',
            description: '要压缩的正文。也可以给 file 让它自己读，两者二选一。'
        },
        file: {
            type: 'string',
            description: '从文件读正文（绝对路径）。文本文件，上限 4 MB。'
        },
        focus: {
            type: 'string',
            description: '只关心什么？例如「报错原因」「谁说了什么」「有哪些数字」。不传则做通用摘要。'
        },
        style: {
            type: 'string',
            enum: ['bullets', 'paragraph', 'json'],
            description: '输出形态：bullets 要点列表（默认）/ paragraph 一段话 / json 结构化字段。'
        },
        model: {
            type: 'string',
            description: `模型名。默认 ${DEFAULT_TEXT_MODEL}。`
        },
        maxChars: {
            type: 'number',
            description: '返回文本截断到多少字符，默认 3000。'
        }
    }
};

const SUMMARY_OUTPUT_SCHEMA = {
    type: 'object',
    properties: {
        text: { type: 'string', description: '压缩结果，末尾附性能脚注' },
        chunks: { type: 'number', description: '切成了几块' },
        inputChars: { type: 'number', description: '输入多少字符' },
        model: { type: 'string', description: '实际用的模型' },
        elapsedMs: { type: 'number', description: '总耗时（毫秒）' },
        error: { type: 'string', description: '出错时的原因' }
    }
};

/** 按字符数切块，尽量切在换行处（别把一句话劈两半）。 */
export function chunkText(text, chunkChars, maxChunks) {
    const s = String(text ?? '');
    if (s.length <= chunkChars) return [s];
    const out = [];
    let i = 0;
    while (i < s.length && out.length < maxChunks) {
        let end = Math.min(i + chunkChars, s.length);
        if (end < s.length) {
            const nl = s.lastIndexOf('\n', end);
            if (nl > i + chunkChars * 0.5) end = nl + 1;
        }
        out.push(s.slice(i, end));
        i = end;
    }
    return out;
}

export function createSummaryTool(config = {}) {
    const defaultModel = String(config.textModel || DEFAULT_TEXT_MODEL);
    const chunkChars = clampInt(config.chunkChars, 1000, 30000, 6000);
    const maxChunks = clampInt(config.maxChunks, 1, 40, 8);

    return {
        name: SUMMARY_TOOL_NAME,
        description: SUMMARY_DESCRIPTION,
        parameters: SUMMARY_SCHEMA,
        output: {
            schema: SUMMARY_OUTPUT_SCHEMA,
            render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }]
        },
        async execute(args = {}) {
            try {
                const model = String(args.model || defaultModel);
                const focus = String(args.focus || '').trim();
                const style = ['bullets', 'paragraph', 'json'].includes(String(args.style))
                    ? String(args.style) : 'bullets';
                const maxChars = clampInt(args.maxChars, 200, 40000, 3000);
                const started = Date.now();

                let body = String(args.text || '');
                if (!body && args.file) {
                    const { promises: fsp } = await import('node:fs');
                    const p = String(args.file);
                    const stat = await fsp.stat(p);
                    if (stat.size > 4 * 1024 * 1024) throw new Error(`文件太大（${(stat.size / 1024 / 1024).toFixed(1)} MB，上限 4 MB）：${p}`);
                    body = await fsp.readFile(p, 'utf8');
                }
                body = body.trim();
                if (!body) throw new Error('要给 text 或 file（二选一）。');

                const styleHint = {
                    bullets: '用要点列表输出，每条一行，以「- 」开头。',
                    paragraph: '用一段连贯的话输出，不要分点。',
                    json: '只输出一个 JSON 对象，不要任何解释文字、不要 markdown 代码围栏。'
                }[style];

                const system = [
                    '你是一个压缩工具，不是聊天助手。',
                    '不要复述原文，不要加开场白，不要说「好的」。',
                    focus ? `只关心：${focus}。与此无关的内容全部丢掉。` : '抓住关键信息：谁、做了什么、结果、数字、报错。',
                    styleHint
                ].join('\n');

                const parts = chunkText(body, chunkChars, maxChunks);
                const truncatedInput = body.length > parts.join('').length;

                let out;
                let totalTok = 0;
                let tokPerSec = 0;
                let evalCount = 0;

                if (parts.length === 1) {
                    const r = await generate({
                        model, prompt: parts[0], system,
                        numPredict: 900, temperature: 0.1, numCtx: 8192
                    });
                    out = r.text;
                    totalTok = r.elapsedMs;
                    tokPerSec = r.tokPerSec;
                    evalCount = r.evalCount;
                    if (!out) {
                        return {
                            text: `本地模型没出正文（done_reason=${r.doneReason}，思考 ${r.thinkingChars} 字）。\n${perfNote(r)}`,
                            chunks: 1, inputChars: body.length, model: r.model,
                            elapsedMs: Date.now() - started
                        };
                    }
                } else {
                    // 多块：逐块压成要点，再把要点二次压缩成一段。
                    const briefs = [];
                    for (let i = 0; i < parts.length; i++) {
                        const r = await generate({
                            model,
                            prompt: `第 ${i + 1}/${parts.length} 段：\n\n${parts[i]}`,
                            system,
                            numPredict: 700, temperature: 0.1, numCtx: 8192
                        });
                        totalTok += r.elapsedMs;
                        evalCount += r.evalCount;
                        briefs.push(r.text || `（第 ${i + 1} 段没出内容）`);
                        tokPerSec = r.tokPerSec;
                    }
                    const merged = briefs.join('\n\n');
                    const r2 = await generate({
                        model,
                        prompt: `下面是同一份长文本分 ${parts.length} 段压缩后的要点，请合并去重成最终结果：\n\n${merged}`,
                        system,
                        numPredict: 900, temperature: 0.1, numCtx: 8192
                    });
                    totalTok += r2.elapsedMs;
                    out = r2.text || merged;
                    tokPerSec = r2.tokPerSec;
                }

                const clipped = out.length > maxChars
                    ? `${out.slice(0, maxChars)}\n…（截断，原文 ${out.length} 字）`
                    : out;

                const head = parts.length > 1
                    ? `【${parts.length} 块｜输入 ${body.length} 字${truncatedInput ? '（超出上限，只压了前部分）' : ''}】\n`
                    : `【输入 ${body.length} 字】\n`;

                return {
                    text: head + clipped + `\n\n— ${model} · ${evalCount} tok · ${(totalTok / 1000).toFixed(1)}s`,
                    chunks: parts.length,
                    inputChars: body.length,
                    model,
                    elapsedMs: Date.now() - started
                };
            } catch (e) {
                return err(e);
            }
        }
    };
}

export { MAX_IMAGE_BYTES, OLLAMA_BASE };
