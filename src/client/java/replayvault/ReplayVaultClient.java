package replayvault;

import net.fabricmc.api.ClientModInitializer;
import net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents;
import net.fabricmc.fabric.api.client.keybinding.v1.KeyBindingHelper;
import net.minecraft.client.KeyMapping;
import org.lwjgl.glfw.GLFW;
import replayvault.config.RvConfig;
import replayvault.record.RecordController;
import replayvault.upload.UploadManager;

public final class ReplayVaultClient implements ClientModInitializer {

    private static RecordController controller;
    private static KeyMapping recordKey;
    private static KeyMapping retryKey;

    @Override
    public void onInitializeClient() {
        RvConfig.get();
        controller = new RecordController();

        recordKey = KeyBindingHelper.registerKeyBinding(new KeyMapping(
                "key.replayvault.record", GLFW.GLFW_KEY_F8, KeyMapping.Category.MISC));
        retryKey = KeyBindingHelper.registerKeyBinding(new KeyMapping(
                "key.replayvault.retry", GLFW.GLFW_KEY_UNKNOWN, KeyMapping.Category.MISC));

        UploadManager.get().init();

        ClientTickEvents.END_CLIENT_TICK.register(client -> {
            while (recordKey.consumeClick()) {
                controller.toggle();
            }
            while (retryKey.consumeClick()) {
                UploadManager.get().retryFailed();
            }
            controller.tick();
        });
    }

    public static RecordController controller() {
        return controller;
    }

    public static String recordKeyName() {
        return recordKey == null ? "?" : recordKey.getTranslatedKeyMessage().getString();
    }
}
