/**
 * 图片读取。给 local_vision 用。
 *
 * 只做三件事：判断路径是否像图、读成 base64、给出尺寸提示。
 * 不引任何图像库（sharp/canvas 都要编译原生模块，装在插件里太重），
 * 尺寸只读取文件头——够用来提醒「这图太大，本地模型会很慢」。
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';

/** ollama 认的图片格式。 */
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

/**
 * 单张图的大小上限（字节）。
 * 实测：1024×768 的 PNG 约 200KB，本地 4b 识图 79 秒。
 * 超过 8MB 的图在 6GB 显存上会明显拖慢甚至把上下文挤爆，直接拒掉比跑到一半失败好。
 */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export function isImagePath(p) {
    return IMAGE_EXT.has(path.extname(String(p)).toLowerCase());
}

/** 从文件头取宽高。认不出的格式返回 null，不抛错。 */
export function probeSize(buf) {
    try {
        // PNG：\x89PNG 之后 IHDR 里第 16~24 字节是大端宽高
        if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
            return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), format: 'png' };
        }
        // GIF：6 字节签名后小端宽高
        if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'GIF') {
            return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8), format: 'gif' };
        }
        // BMP
        if (buf.length > 26 && buf.toString('ascii', 0, 2) === 'BM') {
            return { w: buf.readInt32LE(18), h: Math.abs(buf.readInt32LE(22)), format: 'bmp' };
        }
        // JPEG：扫 SOFn 段
        if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
            let i = 2;
            while (i < buf.length - 9) {
                if (buf[i] !== 0xff) { i++; continue; }
                const marker = buf[i + 1];
                const len = buf.readUInt16BE(i + 2);
                // C0-CF 里的 SOF（排除 C4 DHT / C8 JPG / CC DAC）
                if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                    return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7), format: 'jpeg' };
                }
                i += 2 + len;
            }
            return { w: 0, h: 0, format: 'jpeg' };
        }
    } catch { /* 头部畸形就当认不出 */ }
    return null;
}

/**
 * 读一张图 → { base64, bytes, size, name }。
 * 路径不存在、不是图、太大，都抛**能看懂**的错（把路径写进错误里，别让人猜是哪张）。
 */
export async function loadImage(filePath) {
    const abs = path.resolve(String(filePath));
    if (!isImagePath(abs)) {
        throw new Error(`不是图片文件：${abs}\n支持 ${[...IMAGE_EXT].join(' / ')}。`);
    }
    let stat;
    try {
        stat = await fsp.stat(abs);
    } catch {
        throw new Error(`找不到这个文件：${abs}`);
    }
    if (!stat.isFile()) throw new Error(`不是一个文件：${abs}`);
    if (stat.size > MAX_IMAGE_BYTES) {
        throw new Error(
            `图太大（${(stat.size / 1024 / 1024).toFixed(1)} MB，上限 ${MAX_IMAGE_BYTES / 1024 / 1024} MB）：${abs}\n` +
            `本机 6GB 显存，大图会明显变慢。先缩一下再喂（比如用系统的「照片」另存小尺寸，或 PIL/ffmpeg 缩放）。`
        );
    }
    const buf = await fsp.readFile(abs);
    const size = probeSize(buf);
    return {
        base64: buf.toString('base64'),
        bytes: stat.size,
        size,
        name: path.basename(abs),
        path: abs
    };
}
