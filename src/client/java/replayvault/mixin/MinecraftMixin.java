package replayvault.mixin;

import net.minecraft.client.Minecraft;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import replayvault.video.CaptureManager;

@Mixin(Minecraft.class)
public abstract class MinecraftMixin {

    /**
     * The exact slot vanilla uses for its own continuous (Tracy) frame capture: the frame is
     * fully rendered including GUI, no RenderPass is open, and the swap hasn't happened yet.
     */
    @Inject(method = "runTick",
            at = @At(value = "INVOKE",
                     target = "Lcom/mojang/blaze3d/platform/Window;updateDisplay(Lcom/mojang/blaze3d/TracyFrameCapture;)V"))
    private void replayvault$captureFrame(boolean render, CallbackInfo ci) {
        CaptureManager.onFrame((Minecraft) (Object) this);
    }
}
