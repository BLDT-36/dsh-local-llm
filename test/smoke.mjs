/**
 * 冒烟测试：不启动 DSH，直接 import lib/ 里的模块，验证
 *   ① 工具都能构造出来，schema 是合法 JSON Schema
 *   ② 真实能调通 ollama（服务没起就跳过，不算失败）
 *   ③ 四个工具各跑一小轮（要服务在线）
 *
 * 跑法：node test/smoke.mjs
 */
import assert from 'node:assert/strict';
import {
    ping, listModels, runningModels, generate, clampInt, perfNote,
    createStatusTool, createVisionTool, createCodeTool, createSummaryTool,
    chunkText, probeSize, isImagePath, OLLAMA_BASE
} from '../lib/index.js';

let pass = 0, fail = 0, skip = 0;
const ok = (name) => { pass++; console.log(`  ✓ ${name}`); };
const bad = (name, e) => { fail++; console.log(`  ✗ ${name}\n      ${e && e.message ? e.message : e}`); };
const skipped = (name, why) => { skip++; console.log(`  - ${name}（跳过：${why}）`); };

function check(name, fn) {
    try { fn(); ok(name); } catch (e) { bad(name, e); }
}

console.log('\n[1] 纯函数');

check('clampInt 夹值', () => {
    assert.equal(clampInt(50, 128, 800, 700), 128);
    assert.equal(clampInt(9999, 128, 800, 700), 800);
    assert.equal(clampInt('abc', 128, 800, 700), 700);
    assert.equal(clampInt(undefined, 128, 800, 700), 700);
    assert.equal(clampInt(300.9, 128, 800, 700), 300);
});

check('chunkText 切块不劈开行', () => {
    const text = 'a'.repeat(50) + '\n' + 'b'.repeat(50) + '\n' + 'c'.repeat(50);
    const parts = chunkText(text, 60, 10);
    assert.ok(parts.length >= 2, '应切成多块');
    assert.equal(parts.join('').length, text.length, '拼起来要等长');
    for (const p of parts) assert.ok(!p.startsWith('b') || p.startsWith('b'.repeat(50)), '不能从行中间切');
});

check('chunkText 短文本不切', () => {
    assert.deepEqual(chunkText('hello', 100, 10), ['hello']);
});

check('chunkText 尊重 maxChunks', () => {
    const text = 'x'.repeat(1000);
    assert.equal(chunkText(text, 100, 3).length, 3);
});

check('isImagePath 认扩展名', () => {
    assert.equal(isImagePath('a.PNG'), true);
    assert.equal(isImagePath('a.jpeg'), true);
    assert.equal(isImagePath('a.txt'), false);
});

check('probeSize 读 PNG 头', () => {
    // 造一个最小 PNG 头：89 50 4E 47 + 4 字节长度 + 'IHDR' + 宽高
    const b = Buffer.alloc(32);
    b[0] = 0x89; b[1] = 0x50; b[2] = 0x4e; b[3] = 0x47;
    b.writeUInt32BE(1024, 16);
    b.writeUInt32BE(768, 20);
    const s = probeSize(b);
    assert.equal(s.w, 1024);
    assert.equal(s.h, 768);
    assert.equal(s.format, 'png');
});

check('probeSize 认不出返回 null', () => {
    assert.equal(probeSize(Buffer.from('not an image at all')), null);
});

console.log('\n[2] 工具契约');

const tools = [
    ['local_llm_status', createStatusTool],
    ['local_vision', createVisionTool],
    ['local_code', createCodeTool],
    ['local_summary', createSummaryTool]
];

for (const [expectName, make] of tools) {
    check(`${expectName} 构造正常`, () => {
        const t = make();
        assert.equal(t.name, expectName);
        assert.ok(typeof t.description === 'string' && t.description.length > 20, '描述要有内容');
        assert.ok(t.parameters && t.parameters.type === 'object', 'parameters 必须是 JSON Schema');
        assert.ok(t.output && t.output.schema && typeof t.output.render === 'function', 'output 要有 schema 与 render');
        assert.ok(typeof t.execute === 'function', 'execute 必须是函数');
        // DSH 只支持 JSON Schema 子集：minimum/maximum/format 会被拒
        const raw = JSON.stringify(t.parameters);
        for (const banned of ['"minimum"', '"maximum"', '"exclusiveMinimum"', '"format"']) {
            assert.ok(!raw.includes(banned), `parameters 里不能有 ${banned}`);
        }
    });
}

check('description 里没有写死的数字范围被塞进 schema', () => {
    const v = createVisionTool();
    assert.ok(v.parameters.properties.numPredict.description.includes('128'), '范围要写在 description 里');
});

console.log('\n[3] 真实链路');

let online = false;
try {
    const p = await ping(4000);
    online = true;
    ok(`ollama 在线 ${p.base} v${p.version}`);
} catch (e) {
    skipped('ollama 在线', e.message.split('\n')[0]);
}

if (online) {
    try {
        const list = await listModels();
        ok(`模型清单 ${list.length} 个：${list.map((m) => m.name).join(', ')}`);
    } catch (e) { bad('模型清单', e); }

    try {
        const run = await runningModels();
        ok(`驻留模型 ${run.length} 个`);
    } catch (e) { bad('驻留模型', e); }

    // 代码模型：没有 thinking，最稳的一条探针
    try {
        const r = await generate({ model: 'qwen2.5-coder:7b', prompt: '写一行 python：打印 1 到 3', numPredict: 200, temperature: 0 });
        assert.ok(r.text.length > 0, '正文不能为空');
        assert.equal(r.thinkingChars, 0, 'coder 不该有 thinking');
        ok(`代码模型出字：${r.text.length} 字 @ ${r.tokPerSec} tok/s ${r.elapsedMs}ms`);
    } catch (e) { bad('代码模型生成', e); }

    // 视觉模型：验证「思考吃预算」的兜底逻辑真的生效
    try {
        const r = await generate({ model: 'qwen3-vl:4b', prompt: '一句话说明什么是 HTTP 404', numPredict: 200, temperature: 0 });
        // 预算 200 应该被思考吃光 → 自动抬到 4000 → 出正文
        assert.ok(r.text.length > 0, '抬预算后必须出正文');
        assert.equal(r.retried, true, '应该走了重试路径');
        ok(`视觉模型重试兜底生效：thinking=${r.thinkingChars} 字，最终 ${r.text.length} 字 @ ${r.tokPerSec} tok/s`);
    } catch (e) { bad('视觉模型生成', e); }

    // 摘要工具端到端：默认模型必须是**无 thinking** 的那个。
    // 理由（实测）：qwen3-vl:4b 做摘要 11.2s、thinking 1676 字、正文空；
    //              qwen2.5-coder:7b 9.7s、thinking 0、四条干净要点。
    try {
        const t = createSummaryTool();
        const res = await t.execute({
            text: '服务器返回 500。日志里说连接池耗尽。重试三次都失败。最后发现是 max_connections 设成了 5。',
            focus: '根因',
            style: 'bullets'
        });
        assert.ok(!res.error, `不该报错：${res.error}`);
        assert.equal(res.model, 'qwen2.5-coder:7b', '摘要默认模型应是无 thinking 的 coder');
        assert.equal(res.chunks, 1, '56 字不该切块');
        assert.equal(res.inputChars, 56);
        const body = res.text.split('— ')[0].replace(/【.*?】/, '').trim();
        assert.ok(body.length >= 6, `摘要正文太短：${JSON.stringify(body)}`);
        assert.ok(!/^（第 \d+ 段没出内容）$/.test(body), '不该是空块占位');
        ok(`摘要工具：${res.chunks} 块，输出 ${body.length} 字，${(res.elapsedMs / 1000).toFixed(1)}s`);
        console.log(`      输出：${body.replace(/\n/g, ' ⏎ ').slice(0, 160)}`);
    } catch (e) { bad('摘要工具', e); }
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败 / ${skip} 跳过`);
process.exit(fail > 0 ? 1 : 0);
