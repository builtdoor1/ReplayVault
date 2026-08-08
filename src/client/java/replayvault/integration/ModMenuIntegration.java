package replayvault.integration;

import com.terraformersmc.modmenu.api.ConfigScreenFactory;
import com.terraformersmc.modmenu.api.ModMenuApi;
import me.shedaniel.clothconfig2.api.ConfigBuilder;
import me.shedaniel.clothconfig2.api.ConfigCategory;
import me.shedaniel.clothconfig2.api.ConfigEntryBuilder;
import net.minecraft.network.chat.Component;
import replayvault.ReplayVaultClient;
import replayvault.config.RvConfig;

public final class ModMenuIntegration implements ModMenuApi {

    @Override
    public ConfigScreenFactory<?> getModConfigScreenFactory() {
        return parent -> {
            RvConfig config = RvConfig.get();
            ConfigBuilder builder = ConfigBuilder.create()
                    .setParentScreen(parent)
                    .setTitle(Component.literal("ReplayVault"))
                    .setSavingRunnable(() -> {
                        config.save();
                        if (ReplayVaultClient.controller() != null) {
                            ReplayVaultClient.controller().onConfigSaved();
                        }
                    });
            ConfigEntryBuilder e = builder.entryBuilder();
            ConfigCategory general = builder.getOrCreateCategory(Component.literal("General"));

            general.addEntry(e.startStrField(Component.literal("API base URL"), config.apiBaseUrl)
                    .setDefaultValue("")
                    .setTooltip(Component.literal("The ReplayVault backend, e.g. https://replayvault-api.<account>.workers.dev. Empty = uploads paused."))
                    .setSaveConsumer(v -> config.apiBaseUrl = v)
                    .build());
            general.addEntry(e.startStrField(Component.literal("Website URL"), config.siteBaseUrl)
                    .setDefaultValue("")
                    .setTooltip(Component.literal("Used for the share links posted in chat after an upload."))
                    .setSaveConsumer(v -> config.siteBaseUrl = v)
                    .build());
            general.addEntry(e.startBooleanToggle(Component.literal("Upload automatically"), config.autoUpload)
                    .setDefaultValue(true)
                    .setTooltip(Component.literal("Uploads every recorded clip to your public profile once it is finalized."))
                    .setSaveConsumer(v -> config.autoUpload = v)
                    .build());
            general.addEntry(e.startBooleanToggle(Component.literal("Manage Replay Mod settings"), config.manageReplayModSettings)
                    .setDefaultValue(true)
                    .setTooltip(Component.literal("Keeps recording enabled but auto-start off, so only clips you explicitly record produce files."))
                    .setSaveConsumer(v -> config.manageReplayModSettings = v)
                    .build());
            general.addEntry(e.startBooleanToggle(Component.literal("Show HUD"), config.hudEnabled)
                    .setDefaultValue(true)
                    .setSaveConsumer(v -> config.hudEnabled = v)
                    .build());
            general.addEntry(e.startBooleanToggle(Component.literal("Show hints"), config.showHints)
                    .setDefaultValue(true)
                    .setTooltip(Component.literal("Briefly shows the record key after joining a world."))
                    .setSaveConsumer(v -> config.showHints = v)
                    .build());
            general.addEntry(e.startIntSlider(Component.literal("Minimum clip length (seconds)"), config.minSegmentSeconds, 1, 30)
                    .setDefaultValue(2)
                    .setSaveConsumer(v -> config.minSegmentSeconds = v)
                    .build());

            ConfigCategory videoCat = builder.getOrCreateCategory(Component.literal("Video"));
            videoCat.addEntry(e.startBooleanToggle(Component.literal("Capture clip video"), config.captureVideo)
                    .setDefaultValue(true)
                    .setTooltip(Component.literal("Records your screen (like OBS) while a clip records and attaches the MP4 to the upload. Needs ffmpeg — run /rvault ffmpeg once."))
                    .setSaveConsumer(v -> config.captureVideo = v)
                    .build());
            videoCat.addEntry(e.startIntSlider(Component.literal("Video FPS"), config.videoFps, 15, 60)
                    .setDefaultValue(30)
                    .setSaveConsumer(v -> config.videoFps = v)
                    .build());
            videoCat.addEntry(e.startIntSlider(Component.literal("Video height (px)"), config.videoHeight, 360, 1440)
                    .setDefaultValue(720)
                    .setTooltip(Component.literal("Vertical resolution of the captured video; width follows your aspect ratio."))
                    .setSaveConsumer(v -> config.videoHeight = v)
                    .build());

            return builder.build();
        };
    }
}
