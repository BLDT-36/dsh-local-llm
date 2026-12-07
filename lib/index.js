/**
 * 插件入口（宿主侧）。
 *
 * 挂载方式：DSH 的 Loader 读到本包后调用 `apply(ctx, config)`；
 * `inject = ['tools']` 保证 `ctx.reflect.get('tools')` 拿得到工具注册表。
 *
 * ⚠️ 血泪经验（dsh-comfyui-image 与 dsh-pr-desk 都撞过，照抄）：
 * 插件里**不要 import 任何 `@deepseek-ai/*` 宿主包**。link 安装时 Node 从物理路径
 * 往上找 node_modules，必然 ERR_MODULE_NOT_FOUND。`tools.register()` 接受普通对象，
 * 不需要类型导入。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    createStatusTool, createVisionTool, createCodeTool, createSummaryTool
} from './tools.js';
import { OLLAMA_BASE, DEFAULT_VISION_MODEL, DEFAULT_CODE_MODEL, DEFAULT_TEXT_MODEL } from './ollama.js';

/** 插件名（同时是 loader entry 的默认 id）。 */
export const name = 'dsh-local-llm';

/** 依赖的工具注册表服务。 */
export const inject = ['tools'];

/** 版本号从 package.json 读，不在代码里写死（写死过一次，排查时白找半天）。 */
function readVersion() {
    try {
        const here = path.dirname(fileURLToPath(import.meta.url));
        const pkg = JSON.parse(readFileSync(path.join(here, '..', 'package.json'), 'utf8'));
        return String(pkg.version ?? '0.0.0');
    } catch {
        return '0.0.0';
    }
}

export const VERSION = readVersion();

/** 取工具注册表；拿不到返回 undefined（插件不该因此把 DSH 拖垮）。 */
function getToolRegistry(ctx) {
    const candidates = [];
    if (typeof ctx.reflect?.get === 'function') {
        candidates.push(ctx.reflect.get('tools', false));
        candidates.push(ctx.reflect.get('tools'));
    }
    if (typeof ctx.get === 'function') candidates.push(ctx.get('tools'));
    for (const c of candidates) {
        if (c && typeof c.register === 'function') return c;
    }
    return undefined;
}

/**
 * 插件主体。
 *
 * @param ctx    宿主上下文
 * @param config 插件配置（cordis.patch.yml 里 `config:` 的内容，可为空）
 */
export function apply(ctx, config = {}) {
    const tools = getToolRegistry(ctx);
    if (!tools) {
        console.warn('[dsh-local-llm] 拿不到 tools 服务，四个工具均未注册（请检查 profile 依赖）。');
        return;
    }
    const registered = [];
    const factories = [
        ['status', () => createStatusTool(config)],
        ['vision', () => createVisionTool(config)],
        ['code', () => createCodeTool(config)],
        ['summary', () => createSummaryTool(config)]
    ];
    for (const [label, make] of factories) {
        let tool;
        try {
            tool = make();
            tools.register(tool);
            registered.push(tool.name);
        } catch (e) {
            console.warn(`[dsh-local-llm] 注册 ${label} 工具失败：${e && e.message ? e.message : e}`);
        }
    }
    // 启动时只打一行摘要：**不**在加载阶段 ping ollama（会拖慢 DSH 启动，而且服务没起时必然报错）。
    console.log(
        `[dsh-local-llm] v${VERSION} 已就绪，注册 ${registered.length} 个工具：${registered.join(' / ')}；` +
        `ollama ${OLLAMA_BASE}；默认模型 视觉=${DEFAULT_VISION_MODEL} 代码=${DEFAULT_CODE_MODEL} 文本=${DEFAULT_TEXT_MODEL}`
    );
}

/* ─────────────── 给本地测试用的再导出（不启动 DSH 也能单测） ─────────────── */
export {
    OLLAMA_BASE, DEFAULT_VISION_MODEL, DEFAULT_CODE_MODEL, DEFAULT_TEXT_MODEL,
    ping, generate, listModels, runningModels, perfNote, clampInt
} from './ollama.js';
export { loadImage, probeSize, isImagePath, MAX_IMAGE_BYTES } from './image.js';
export {
    STATUS_TOOL_NAME, VISION_TOOL_NAME, CODE_TOOL_NAME, SUMMARY_TOOL_NAME,
    createStatusTool, createVisionTool, createCodeTool, createSummaryTool, chunkText
} from './tools.js';
