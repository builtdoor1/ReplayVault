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
        replayvault.video.Ffmpeg.baseDir = RvConfig.dir();
        controller = new RecordController();
        registerCommands();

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

    private static void registerCommands() {
        net.fabricmc.fabric.api.client.command.v2.ClientCommandRegistrationCallback.EVENT.register((dispatcher, registryAccess) ->
                dispatcher.register(net.fabricmc.fabric.api.client.command.v2.ClientCommandManager.literal("rvault")
                        .then(net.fabricmc.fabric.api.client.command.v2.ClientCommandManager.literal("ffmpeg")
                                .executes(ctx -> {
                                    ctx.getSource().sendFeedback(net.minecraft.network.chat.Component
                                            .literal("[ReplayVault] Downloading ffmpeg (~90 MB, one time, from gyan.dev)…"));
                                    UploadManager.get().runInBackground(() -> {
                                        try {
                                            replayvault.video.Ffmpeg.download(status ->
                                                    net.minecraft.client.Minecraft.getInstance().execute(() -> {
                                                        if (net.minecraft.client.Minecraft.getInstance().player != null) {
                                                            net.minecraft.client.Minecraft.getInstance().player.displayClientMessage(
                                                                    net.minecraft.network.chat.Component.literal("[ReplayVault] " + status), false);
                                                        }
                                                    }));
                                        } catch (Exception e) {
                                            net.minecraft.client.Minecraft.getInstance().execute(() -> {
                                                if (net.minecraft.client.Minecraft.getInstance().player != null) {
                                                    net.minecraft.client.Minecraft.getInstance().player.displayClientMessage(
                                                            net.minecraft.network.chat.Component.literal("[ReplayVault] ffmpeg download failed: " + e.getMessage()), false);
                                                }
                                            });
                                        }
                                    });
                                    return 1;
                                }))));
    }

    public static RecordController controller() {
        return controller;
    }

    public static String recordKeyName() {
        return recordKey == null ? "?" : recordKey.getTranslatedKeyMessage().getString();
    }
}
