import { Capacitor, registerPlugin } from "@capacitor/core";
import type { IPlatformService, SaveFileRequest, SaveFileResult } from "@zcode/shared";

/**
 * 分块保存协议（与 apps/android 原生 BlobSavePlugin 配套）：
 * begin 选定目标文档 → append 逐块写入 → finish 收尾；任一步失败 abort 关闭原生流。
 * 修复旧实现整串 base64 过桥导致的峰值内存问题（JS join 巨型字符串 + 原生整块 decode）。
 */
interface ZCodeFileSavePlugin {
  begin(options: {
    suggestedName: string;
    totalBytes: number;
  }): Promise<{ streamId?: string; canceled?: boolean }>;
  append(options: { streamId: string; base64: string }): Promise<{ written: number }>;
  finish(options: { streamId: string }): Promise<SaveFileResult>;
  abort(options: { streamId: string }): Promise<void>;
}

const fileSave = registerPlugin<ZCodeFileSavePlugin>("ZCodeFileSave");

/** 单次桥接分块 512KB（base64 约 700KB）：消息足够小、大文件调用次数足够少。 */
const CHUNK_BYTES = 512 * 1024;
/** String.fromCharCode 展开参数量的安全上限，超出会栈溢出。 */
const BINARY_SLICE_BYTES = 8192;
/** 与原生侧 MAX_FILE_BYTES 一致：512MB。 */
const MAX_FILE_BYTES = 512 * 1024 * 1024;

function encodeBase64Chunk(bytes: Uint8Array, start: number, end: number): string {
  let binary = "";
  for (let offset = start; offset < end; offset += BINARY_SLICE_BYTES) {
    binary += String.fromCharCode(
      ...bytes.subarray(offset, Math.min(offset + BINARY_SLICE_BYTES, end)),
    );
  }
  return btoa(binary);
}

async function saveAndroidFile(payload: SaveFileRequest): Promise<SaveFileResult> {
  if (!payload.data) {
    // 网络资源继续走 WebView 的下载监听器，保留 Cookie 与跨域图片的原有路径。
    return { success: false, error: "source_url_not_supported" };
  }
  if (payload.data.byteLength > MAX_FILE_BYTES) {
    return { success: false, error: "file_too_large" };
  }
  const bytes = new Uint8Array(payload.data);
  let streamId: string | undefined;
  try {
    const begin = await fileSave.begin({
      suggestedName: payload.suggestedName,
      totalBytes: bytes.byteLength,
    });
    if (begin.canceled || !begin.streamId) {
      // 用户在系统保存对话框取消：与旧行为一致，不写文件。
      return { success: false, canceled: true };
    }
    streamId = begin.streamId;
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      await fileSave.append({
        streamId,
        base64: encodeBase64Chunk(bytes, offset, Math.min(offset + CHUNK_BYTES, bytes.length)),
      });
    }
    return await fileSave.finish({ streamId });
  } catch (error) {
    if (streamId) {
      try {
        await fileSave.abort({ streamId });
      } catch {
        // 原生流可能已随失败关闭；中止失败不掩盖原始错误。
      }
    }
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function withAndroidFileSave(platform: IPlatformService): IPlatformService {
  return Capacitor.getPlatform() === "android"
    ? { ...platform, saveFile: saveAndroidFile }
    : platform;
}
