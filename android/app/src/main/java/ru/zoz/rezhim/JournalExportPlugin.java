package ru.zoz.rezhim;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicReference;

/** A single user-selected SAF document. No directory grants or public storage permission. */
@CapacitorPlugin(name = "JournalExport")
public class JournalExportPlugin extends Plugin {
    private final AtomicReference<String> pending = new AtomicReference<>();

    @PluginMethod
    public void save(PluginCall call) {
        String name = call.getString("name");
        String text = call.getString("text");
        // Capacitor otherwise persists ALL call options to the activity Bundle.
        call.getData().remove("text");
        if (name == null || !name.matches("rezhim-[0-9]{4}-[0-9]{2}-[0-9]{2}[.](json|csv)")
                || text == null || text.isEmpty()) {
            call.reject("Некорректный файл экспорта.");
            return;
        }
        if (!pending.compareAndSet(null, text)) {
            call.reject("Сначала завершите сохранение другого файла.");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(name.endsWith(".json") ? "application/json" : "text/csv")
            .putExtra(Intent.EXTRA_LOCAL_ONLY, true)
            .putExtra(Intent.EXTRA_TITLE, name);
        getActivity().runOnUiThread(() -> {
            try {
                startActivityForResult(call, intent, "documentChosen");
            } catch (RuntimeException error) {
                pending.set(null);
                call.reject("Не удалось открыть выбор файла.");
            }
        });
    }

    @ActivityCallback
    private void documentChosen(PluginCall call, ActivityResult result) {
        String text = pending.getAndSet(null);
        if (call == null) return;
        if (result.getResultCode() == Activity.RESULT_CANCELED) {
            call.resolve(new JSObject().put("saved", false));
            return;
        }
        Intent data = result.getData();
        Uri uri = data == null ? null : data.getData();
        // After process death there is no user data to restore or write.
        if (text == null || result.getResultCode() != Activity.RESULT_OK
                || uri == null || !"content".equals(uri.getScheme())) {
            call.reject("Файл не выбран. Повторите сохранение.");
            return;
        }
        execute(() -> {
            try (OutputStream stream = getContext().getContentResolver().openOutputStream(uri, "wt")) {
                if (stream == null) throw new IOException("Provider unavailable");
                stream.write(text.getBytes(StandardCharsets.UTF_8));
            } catch (IOException | RuntimeException error) {
                call.reject("Не удалось записать файл. Проверьте свободное место и повторите.");
                return;
            }
            // Only a completed write AND close is success.
            call.resolve(new JSObject().put("saved", true));
        });
    }

    @Override
    protected void handleOnDestroy() {
        pending.set(null);
    }
}
