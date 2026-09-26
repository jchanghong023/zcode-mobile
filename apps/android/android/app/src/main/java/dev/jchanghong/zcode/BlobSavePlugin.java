package dev.jchanghong.zcode;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.util.Base64;
import android.util.Log;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;

/**
 * WebView 内存中的 Blob 不能交给 DownloadManager；由用户选定文件后写入该文档 URI。
 *
 * 分块保存协议（修复整串 base64 过桥的问题）：
 * 旧实现把整个文件编码成单个 base64 字符串走一次桥接调用——JS 侧 join 出与文件等长的
 * 巨型字符串、Java 侧 Base64.decode 再整块占用同等内存，大文件（百 MB 级导出）峰值内存
 * 约为文件体积的 3~4 倍且桥接消息不可控。新协议：
 * - begin({suggestedName, totalBytes})：弹出系统保存对话框；确认后打开输出流并返回 streamId。
 * - append({streamId, base64})：逐块解码写入同一条输出流（复用 begin 阶段已打开的
 *   ParcelFileDescriptor，不再重复弹窗/重新打开）。
 * - finish({streamId})：关闭流并返回保存结果（success/path）。
 * - abort({streamId})：JS 侧异常或放弃时关闭流，防止 fd 泄漏。
 * 行为与旧实现等价：保存到用户通过 ACTION_CREATE_DOCUMENT 选择的文档 URI；
 * 用户取消不创建文件（begin 返回 canceled）。
 */
@CapacitorPlugin(name = "ZCodeFileSave")
public class BlobSavePlugin extends Plugin {

    private static final String TAG = "ZCodeFileSave";
    /** 单文件大小上限 512MB：拒绝异常超大的导出，避免写满用户存储/OOM。 */
    private static final long MAX_FILE_BYTES = 512L * 1024 * 1024;
    /** 进度日志步长：每写满 32MB 记录一次，用于排查大文件保存卡顿，避免逐块刷日志。 */
    private static final long LOG_STEP_BYTES = 32L * 1024 * 1024;
    private static final int IO_BUFFER_BYTES = 64 * 1024;

    /** 一次保存会话：目标文档 URI、已打开的输出流与写入进度。 */
    private static final class SaveStream {
        final Uri destination;
        final OutputStream stream;
        final long totalBytes;
        long written;
        long loggedBytes;

        SaveStream(Uri destination, OutputStream stream, long totalBytes) {
            this.destination = destination;
            this.stream = stream;
            this.totalBytes = totalBytes;
        }
    }

    // 插件方法固定派发到 Capacitor 单线程执行器，append/finish/abort 天然串行，无需额外加锁。
    private final Map<String, SaveStream> streams = new HashMap<>();

    @PluginMethod
    public void begin(PluginCall call) {
        String suggestedName = call.getString("suggestedName");
        Integer totalBytes = call.getInt("totalBytes");
        if (suggestedName == null || suggestedName.trim().isEmpty()) {
            call.reject("Missing file name");
            return;
        }
        if (totalBytes == null || totalBytes < 0) {
            call.reject("Missing totalBytes");
            return;
        }
        if (totalBytes > MAX_FILE_BYTES) {
            call.reject("File too large (limit 512MB)");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
            .putExtra(Intent.EXTRA_TITLE, suggestedName);
        startActivityForResult(call, intent, "onBeginResult");
    }

    @ActivityCallback
    private void onBeginResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        Uri destination = data == null ? null : data.getData();
        if (result.getResultCode() != Activity.RESULT_OK || destination == null) {
            // 与旧实现一致：用户取消不写任何文件。
            JSObject response = new JSObject();
            response.put("success", false);
            response.put("canceled", true);
            call.resolve(response);
            return;
        }
        Integer totalBytes = call.getInt("totalBytes");
        // 文档提供者可能是云盘，打开/建流有 IO 等待：交给 Capacitor 后台线程执行。
        getBridge().execute(() -> {
            try {
                // "wt"：写 + 截断。openFileDescriptor 的 "w" 不截断，覆盖写更小文件会残留旧内容。
                ParcelFileDescriptor descriptor = getContext()
                    .getContentResolver()
                    .openFileDescriptor(destination, "wt");
                if (descriptor == null) {
                    call.reject("Unable to open destination");
                    return;
                }
                String streamId = UUID.randomUUID().toString();
                OutputStream stream = new BufferedOutputStream(
                    new ParcelFileDescriptor.AutoCloseOutputStream(descriptor),
                    IO_BUFFER_BYTES
                );
                streams.put(streamId, new SaveStream(destination, stream, totalBytes == null ? 0 : totalBytes));
                Log.i(TAG, "保存开始：name=" + destination.getLastPathSegment() + " totalBytes=" + (totalBytes == null ? 0 : totalBytes));
                JSObject response = new JSObject();
                response.put("streamId", streamId);
                call.resolve(response);
            } catch (Exception error) {
                call.reject("Unable to open destination", error);
            }
        });
    }

    @PluginMethod
    public void append(PluginCall call) {
        String streamId = call.getString("streamId");
        String base64 = call.getString("base64");
        SaveStream save = streamId == null ? null : streams.get(streamId);
        if (save == null || base64 == null) {
            call.reject("Unknown stream or missing data");
            return;
        }
        try {
            byte[] chunk = Base64.decode(base64, Base64.DEFAULT);
            if (save.written + chunk.length > MAX_FILE_BYTES) {
                // 与 begin 的上限一致：防止分段绕过总大小限制。
                throw new IOException("File too large (limit 512MB)");
            }
            save.stream.write(chunk);
            save.written += chunk.length;
            if (save.written - save.loggedBytes >= LOG_STEP_BYTES) {
                save.loggedBytes = save.written;
                Log.i(TAG, "保存进度：written=" + save.written + "B / total=" + save.totalBytes + "B");
            }
            JSObject response = new JSObject();
            response.put("written", save.written);
            call.resolve(response);
        } catch (Exception error) {
            // 写入失败流已不可信：立即关闭并移除，后续 append 会因 Unknown stream 被拒。
            closeQuietly(streamId);
            call.reject("Unable to write file", error);
        }
    }

    @PluginMethod
    public void finish(PluginCall call) {
        String streamId = call.getString("streamId");
        SaveStream save = streamId == null ? null : streams.remove(streamId);
        if (save == null) {
            call.reject("Unknown stream");
            return;
        }
        try {
            // close 同时触发 BufferedOutputStream 刷盘并关闭底层 ParcelFileDescriptor。
            save.stream.close();
            Log.i(TAG, "保存完成：path=" + save.destination + " bytes=" + save.written);
            JSObject response = new JSObject();
            response.put("success", true);
            response.put("path", save.destination.toString());
            call.resolve(response);
        } catch (IOException error) {
            call.reject("Unable to save file", error);
        }
    }

    @PluginMethod
    public void abort(PluginCall call) {
        String streamId = call.getString("streamId");
        closeQuietly(streamId);
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        // Activity 销毁（含渲染进程崩溃重建）时关闭仍在进行的保存流，防止 fd 泄漏。
        for (SaveStream save : streams.values()) {
            try {
                save.stream.close();
            } catch (IOException ignored) {
                // 清理路径：关闭失败无需上报。
            }
        }
        streams.clear();
        super.handleOnDestroy();
    }

    private void closeQuietly(String streamId) {
        SaveStream save = streamId == null ? null : streams.remove(streamId);
        if (save == null) {
            return;
        }
        try {
            save.stream.close();
        } catch (IOException ignored) {
            // 清理路径：关闭失败无需上报。
        }
    }
}
