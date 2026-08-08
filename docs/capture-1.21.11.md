# Continuous frame capture on Minecraft 1.21.11 (Fabric, Mojang mappings)

All findings below were verified by decompiling the exact loom jars for
`1.21.11-loom.mappings.1_21_11.layered+hash.2198-v2` (client-only jar) with Vineflower.
Class/method names are Mojang official mappings as they appear in those jars.

TL;DR: **1.21.11 has a first-class async GPU->CPU readback path and vanilla itself uses it
every frame** (Tracy profiler frame capture). The recommended design is a clone of
`com.mojang.blaze3d.TracyFrameCapture` with a ring of N buffers instead of one:
GPU downscale blit -> `CommandEncoder.copyTextureToBuffer` (PBO readpixels + fence) ->
fence callback fires in `RenderSystem.executePendingTasks()` -> zero-cost persistent-map ->
memcpy to a pooled buffer -> writer thread -> ffmpeg stdin. Render-thread cost < ~0.5 ms/frame.

---

## 1. Vanilla screenshot path (`net.minecraft.client.Screenshot`)

```java
public static void grab(File gameDir, RenderTarget target, Consumer<Component> msg)
public static void grab(File gameDir, @Nullable String name, RenderTarget target,
                        int downscaleFactor, Consumer<Component> msg)
public static void takeScreenshot(RenderTarget target, Consumer<NativeImage> consumer)
public static void takeScreenshot(RenderTarget target, int downscaleFactor,
                                  Consumer<NativeImage> consumer)
```

`takeScreenshot` (called on the render thread, F2 key path) does, verbatim:

1. `GpuBuffer buf = RenderSystem.getDevice().createBuffer(() -> "Screenshot buffer", 9, (long)w*h*format.pixelSize())`
   — usage `9` = `GpuBuffer.USAGE_MAP_READ (1) | USAGE_COPY_DST (8)`. Fresh buffer per shot.
2. `RenderSystem.getDevice().createCommandEncoder().copyTextureToBuffer(target.getColorTexture(), buf, 0L, callback, 0)`
3. Inside `callback` (runs later, see below):
   `try (GpuBuffer.MappedView view = encoder.mapBuffer(buf, true, false)) { ... }`
   — reads `view.data().getInt(...)`, writes via `NativeImage.setPixelABGR(x, h - y - 1, p | 0xFF000000)`
   (note the **row flip** and forced alpha), then `buf.close()`. PNG encoding is pushed to `Util.ioPool()`.

So it is **not synchronous**: the pixel copy is enqueued and the callback is deferred until a GL
fence signals (mechanism in §2). Downscaling (`downscaleFactor > 1`, used by the panorama path)
is a **CPU-side** box filter inside the callback, not a GPU blit.

Panorama: `Minecraft.grabPanoramixScreenshot(File)` (that typo is the real Mojmap name) renders
6 views and calls `Screenshot.grab(file, "panorama_N.png", renderTarget, 4, ...)`.

Per-shot cost: one PBO allocation, one `glReadPixels` into the PBO (no stall), then a full-res
CPU int loop when the fence completes. Fine for single shots; the per-pixel Java loop and
per-shot allocation are what you replace for 60 fps use.

## 2. The modern readback path — it IS async

### API surface (all `@DontObfuscate`, stable for mods)

`com.mojang.blaze3d.systems.GpuDevice` (get via `RenderSystem.getDevice()`):
```java
CommandEncoder createCommandEncoder();          // returns the device-wide encoder (Gl impl: same object each call)
GpuTexture     createTexture(@Nullable Supplier<String> label, int usage, TextureFormat fmt,
                             int width, int height, int depthOrLayers, int mipLevels);
GpuTextureView createTextureView(GpuTexture);
GpuBuffer      createBuffer(@Nullable Supplier<String> label, int usage, long size);
```

`com.mojang.blaze3d.systems.CommandEncoder`:
```java
void copyTextureToBuffer(GpuTexture src, GpuBuffer dst, long dstOffset, Runnable callback, int mipLevel);
void copyTextureToBuffer(GpuTexture src, GpuBuffer dst, long dstOffset, Runnable callback,
                         int mipLevel, int x, int y, int width, int height);
GpuBuffer.MappedView mapBuffer(GpuBuffer buf, boolean read, boolean write);   // MappedView { ByteBuffer data(); void close(); }
GpuFence createFence();                                                        // GpuFence { boolean awaitCompletion(long nanos); void close(); }
RenderPass createRenderPass(Supplier<String> label, GpuTextureView color, OptionalInt clearColor);
void copyTextureToTexture(GpuTexture src, GpuTexture dst, int mip, int dstX, int dstY, int srcX, int srcY, int w, int h);
```

### What the GL backend actually does (`com.mojang.blaze3d.opengl.GlCommandEncoder`)

`copyTextureToBuffer` (line-verified):
```java
this.device.directStateAccess().bindFrameBufferTextures(this.readFbo, glTexture.glId(), 0, mip, 36008 /*GL_READ_FRAMEBUFFER*/);
GlStateManager._glBindBuffer(35051 /*GL_PIXEL_PACK_BUFFER*/, glBuffer.handle);
GlStateManager._pixelStore(3330 /*GL_PACK_ROW_LENGTH*/, width);
GlStateManager._readPixels(x, y, w, h, GlConst.toGlExternalId(fmt), GlConst.toGlType(fmt), dstOffset);
RenderSystem.queueFencedTask(callback);          // <-- the async part
```
`glReadPixels` into a bound PACK buffer returns immediately (GPU-side DMA). Then:

`com.mojang.blaze3d.systems.RenderSystem`:
```java
public static void queueFencedTask(Runnable r) {
    PENDING_FENCES.addLast(new GpuAsyncTask(r, getDevice().createCommandEncoder().createFence()));
}
public static void executePendingTasks() {
    // FIFO; polls fence.awaitCompletion(0L)  == glClientWaitSync(handle, 0, 0) — NON-blocking.
    // Runs callbacks for every completed fence, stops at the first incomplete one.
}
```
`GlFence` = `glFenceSync(GL_SYNC_GPU_COMMANDS_COMPLETE, 0)` / `glClientWaitSync`.

**Where callbacks run:** `Minecraft.runTick(boolean)` calls `RenderSystem.executePendingTasks()`
once per frame, at the very top of the render section (profiler section `"gpuAsync"`), on the
render thread. So a copy enqueued on frame N has its callback fire at the start of frame N+1
(or N+2 under GPU load). There is no other caller — your data latency is quantized to frames.

**Mapping is free (usually):** `GlDevice` uses `BufferStorage.Immutable` whenever
`GL_ARB_buffer_storage` is available (virtually all modern drivers; toggleable by
`GlDevice.USE_GL_ARB_buffer_storage`). Any buffer created with `USAGE_MAP_READ`/`USAGE_MAP_WRITE`
is **persistently mapped at creation** (`glMapNamedBufferRange(GL_MAP_READ_BIT | GL_MAP_PERSISTENT_BIT)`),
and `mapBuffer(..., true, false)` is just `MemoryUtil.memSlice(persistentBuffer, off, len)` —
zero GL calls, zero stall, and **zero synchronization**. The fence callback is therefore the
*only* thing guaranteeing the data is valid — never map on a fixed frame delay.
(Fallback `BufferStorage.Mutable` path maps/unmaps per call with `glMapBufferRange`; the fence
still makes that stall-free.)

**Threading:** all of the above must run on the render thread. `GlCommandEncoder` methods go
through `GlStateManager`/DSA with no locking, `timerQuery*` even calls
`RenderSystem.assertOnRenderThread()`. Both `copyTextureToBuffer` and `mapBuffer` throw
`IllegalStateException("Close the existing render pass before performing additional commands")`
if a `RenderPass` is open — hook outside any pass (§4's hook point is).

**Vanilla precedent for continuous capture:** `com.mojang.blaze3d.TracyFrameCapture` does exactly
this every frame when Tracy profiling is on (see §3/§5). `Screenshot` uses the same path one-shot.

## 3. GPU-side downscale before readback

Accessor verified: `Minecraft.getInstance().getMainRenderTarget()` returns
`com.mojang.blaze3d.pipeline.RenderTarget` (field `mainRenderTarget`, a `MainTarget`).
Public fields/methods: `int width`, `int height`, `GpuTexture getColorTexture()`,
`GpuTextureView getColorTextureView()`. The main color texture is created with usage
`15 = USAGE_COPY_DST|USAGE_COPY_SRC|USAGE_TEXTURE_BINDING|USAGE_RENDER_ATTACHMENT`, so it can be
both sampled (for a downscale pass) and copied from directly (full-res readback).

`RenderTarget.blitToScreen()` is **not** usable for this — it calls
`CommandEncoder.presentTexture(view)` which blits to the default framebuffer (FBO 0).
`RenderTarget.blitAndBlendToTexture(GpuTextureView)` renders into an arbitrary texture but uses
`RenderPipelines.ENTITY_OUTLINE_BLIT` which has blending enabled — wrong for capture.

The vanilla downscale-for-capture recipe is `TracyFrameCapture` (copy it exactly):

```java
// setup (once, and on resize):
GpuDevice dev = RenderSystem.getDevice();
GpuTexture     tex  = dev.createTexture("Capture", GpuTexture.USAGE_COPY_SRC | GpuTexture.USAGE_RENDER_ATTACHMENT /*=10*/,
                                        TextureFormat.RGBA8, 1280, 720, 1, 1);
GpuTextureView view = dev.createTextureView(tex);

// per frame — fullscreen-triangle downscale blit:
try (RenderPass pass = dev.createCommandEncoder()
        .createRenderPass(() -> "capture blit", view, OptionalInt.empty())) {
    pass.setPipeline(RenderPipelines.TRACY_BLIT);   // vertex "core/screenquad", fragment "core/blit_screen",
                                                    // sampler "InSampler", DefaultVertexFormat.EMPTY, Mode.TRIANGLES,
                                                    // no blend, no depth — reusable by mods as-is
    pass.bindTexture("InSampler",
                     minecraft.getMainRenderTarget().getColorTextureView(),
                     RenderSystem.getSamplerCache().getClampToEdge(FilterMode.LINEAR));
    pass.draw(0, 3);
}
```
`RenderPass` methods used: `setPipeline(RenderPipeline)`,
`bindTexture(String, @Nullable GpuTextureView, @Nullable GpuSampler)`, `draw(int first, int count)`.
Sampler via `RenderSystem.getSamplerCache().getClampToEdge(FilterMode.LINEAR)`.

Notes:
- A single LINEAR tap is an exact 2x2 box filter for integer ratios (2560x1440 -> 1280x720 is
  perfect). Non-integer ratios alias slightly; acceptable for gameplay capture. Tracy clamps to
  320x180 and rounds dimensions to multiples of 4 (`i / 4 * 4`).
- If the window is already at (or near) target size, skip the blit and
  `copyTextureToBuffer` straight from `getMainRenderTarget().getColorTexture()` (it has COPY_SRC).
- `copyTextureToTexture(...)` is a raw glBlitFramebuffer with `GL_NEAREST` and rejects
  region-scaling per its signature (same w/h for src and dst) — not a downscaler.
- ReplayMod does *not* GPU-downscale: it resizes the whole main framebuffer to output size for
  offline rendering, and does AA downscale in ffmpeg (`-filter:v scale=`).

MainTarget tracks the window framebuffer size (`Minecraft` resizes it whenever
`mainRenderTarget.width/height != window.getWidth()/getHeight()`), so recreate your capture
texture/views when `RenderTarget.width/height` change, like `TracyFrameCapture.resize` does.

## 4. Per-frame hook point

`Minecraft.runTick(boolean)` render section, in exact verified order:

```java
RenderSystem.executePendingTasks();                       // "gpuAsync" — fence callbacks fire HERE
...
RenderTarget renderTarget = this.getMainRenderTarget();
...createCommandEncoder().clearColorAndDepthTextures(...);
this.gameRenderer.render(this.deltaTracker, bl);          // world + HUD + GUI + screens, all into mainRenderTarget
if (!this.window.isMinimized()) renderTarget.blitToScreen();
if (this.tracyFrameCapture != null) {
    this.tracyFrameCapture.upload();                      // map+consume PBO whose fence completed earlier
    this.tracyFrameCapture.capture(renderTarget);         // downscale blit + copyTextureToBuffer + fence
}
this.window.updateDisplay(this.tracyFrameCapture);        // -> RenderSystem.flipFrame -> glfwSwapBuffers
int k = this.framerateLimitTracker.getFramerateLimit();
if (k < 260) RenderSystem.limitDisplayFPS(k);
```

**Recommended inject** — the exact slot vanilla uses for Tracy capture:

```java
@Inject(method = "runTick",
        at = @At(value = "INVOKE",
                 target = "Lcom/mojang/blaze3d/platform/Window;updateDisplay(Lcom/mojang/blaze3d/TracyFrameCapture;)V"))
private void replayvault$capture(boolean render, CallbackInfo ci) { ... }
```

Why here:
- Frame is complete (GUI/HUD included — `GameRenderer.render(DeltaTracker, boolean)` has returned).
- No `RenderPass` is open, so `copyTextureToBuffer`/`mapBuffer` are legal.
- Before `glfwSwapBuffers`: the driver overlaps the readback DMA with the swap/vsync wait.
  (Capturing after swap would also be *correct* — `mainRenderTarget` is an offscreen FBO and
  survives the swap — but this slot matches vanilla and wastes nothing.)
- It still runs when the window is minimized (only `blitToScreen` is skipped), so capture
  continues.
- Do NOT use Fabric's `WorldRenderEvents.END` — that fires before HUD/GUI. Fabric API has no
  end-of-frame event; a mixin is required. ReplayMod likewise uses mixins plus its own loop.

**Pixel format / row order gotchas** (for the recommended readback):
- `TextureFormat.RGBA8` readback is `glReadPixels(..., GL_RGBA (6408), GL_UNSIGNED_BYTE (5121), ...)`
  per `GlConst.toGlExternalId/toGlType` — bytes in memory are **R,G,B,A** order
  (as a little-endian Java int: `0xAABBGGRR`, which is why vanilla calls it "ABGR").
- Rows are **bottom-up** (GL origin). Vanilla flips with `setPixelABGR(x, height - y - 1, ...)`;
  ReplayMod flips CPU-side in its processors. Cheapest for you: let ffmpeg do it (`-vf vflip`).
- Rows are tightly packed: the encoder sets `GL_PACK_ROW_LENGTH = width` and width*4 is always
  4-byte aligned, so stride == width*4 exactly.
- Alpha comes back as rendered (vanilla screenshots force it to 0xFF); for `-pix_fmt rgba` into
  an opaque codec it doesn't matter, or use `-pix_fmt rgba` + `format=yuv420p` and ignore it.

## 5. ReplayMod 2.6.27 precedent (1.21.5+/1.21.6+ branches)

ReplayMod renders **offline**: it takes over the loop (`VideoRenderer.drawGui`), resizes the main
framebuffer to output size (`MCVer.resizeMainWindow`), renders each timeline frame exactly, and
captures. Yarn names in its source: `MinecraftClient` = `Minecraft`, `Framebuffer` = `RenderTarget`,
`getColorAttachment()` = `getColorTexture()`.

`com.replaymod.render.capturer.PboOpenGlFrameCapturer` (`//#if MC>=12106` branch = applies to 1.21.11):
```java
pbo      = RenderSystem.getDevice().createBuffer(null, GpuBuffer.USAGE_COPY_DST | GpuBuffer.USAGE_MAP_READ, bufferSize);
otherPBO = RenderSystem.getDevice().createBuffer(null, GpuBuffer.USAGE_COPY_DST | GpuBuffer.USAGE_MAP_READ, bufferSize);
// after rendering a frame:
cmd.copyTextureToBuffer(frameBuffer().getColorAttachment(), pbo, offset, () -> {}, 0);
// two frames later (buffers swapped each frame, framesDone offset by 2):
try (GpuBuffer.MappedView view = RenderSystem.getDevice().createCommandEncoder().mapBuffer(pbo, true, false)) {
    ... buffer.put(view.data()) ... // + CPU R<->B swizzle because its pipe contract is BGRA
}
```
- Double-buffered PBOs, **no-op fence callback**, relies on a fixed 2-frame delay before mapping.
  That works for offline rendering (it also stalls the loop however it likes) but is *not* the
  correct synchronization on the persistent-map path — for real-time use the fence callback
  (vanilla's own pattern) instead.
- `OpenGlFrameCapturer.captureFrame` (non-PBO fallback) creates a buffer, copies, and maps
  immediately in one frame — a full pipeline sync every frame. Least-bad synchronous variant.
- Vertical flip and RGBA->BGRA are done CPU-side in its frame processors, because its ffmpeg
  contract predates 1.21.5: `-y -f rawvideo -pix_fmt bgra -s %WIDTH%x%HEIGHT% -r %FPS% -i -`
  (`RenderSettings`). A new mod should pipe `rgba` and `vflip` in ffmpeg instead — zero CPU cost.
- `FFmpegWriter` is a good subprocess template: `ProcessBuilder` in the output dir,
  `Channels.newChannel(process.getOutputStream())` for frames, both stdout+stderr drained by
  `StreamPipe` threads into `export.log` (never let ffmpeg's stderr fill the pipe), 30 s exit
  wait then `process.destroy()` on close.

What translates to real-time capture: the buffer usage flags, the `copyTextureToBuffer` + delayed
`mapBuffer` structure, and the ffmpeg process handling. What to change: fence-callback gating,
ring of 3 instead of 2, GPU downscale instead of framebuffer resize, RGBA+vflip in ffmpeg.

## 6. Recommended architecture: fence-gated PBO ring

Target: 1280x720 RGBA = 3,686,400 bytes (~3.52 MiB) per frame; 60 fps = ~211 MiB/s.

**Resources** (create lazily on first capture; recreate on main-target resize):
- 1x `GpuTexture` 1280x720 RGBA8, usage `10` (`COPY_SRC|RENDER_ATTACHMENT`) + its view.
- Nx slot: `GpuBuffer` usage `9` (`MAP_READ|COPY_DST`), size 3,686,400; state
  `FREE -> IN_FLIGHT -> READY`; plus the frame's wallclock timestamp. **N = 3.**
  Fence callbacks fire in `executePendingTasks()` at the top of a later `runTick`; observed
  latency is 1 frame normally, 2+ when the GPU is a frame behind. N=3 absorbs a 3-frame
  pipeline without ever blocking; total VRAM cost ~10.5 MiB.
- A bounded SPSC queue (4-8 pooled 3.5 MiB direct ByteBuffers) to a writer thread that owns the
  ffmpeg process: `ffmpeg -f rawvideo -pix_fmt rgba -s 1280x720 -r 60 -i - -vf vflip ...`.

**Per frame, in the `runTick`/`updateDisplay` inject (render thread):**
1. Drain READY slots (their fences completed in this frame's `executePendingTasks()`):
   `try (GpuBuffer.MappedView v = dev.createCommandEncoder().mapBuffer(slot.buf, true, false)) { pooled.put(v.data()); }`
   — persistent-map slice, no GL call, no stall; the memcpy is the real cost, ~0.3-0.4 ms for
   3.5 MiB. Offer to the writer queue (drop if full — never block the render thread on ffmpeg);
   mark slot FREE. Do **not** hand `MappedView`/`data()` to another thread: the view is a window
   into a buffer the GPU will reuse, and `mapBuffer` is render-thread API. Copy, then release.
2. If capture is due (30 fps pacing at 60+ fps render: capture every frame whose wallclock crosses
   the next PTS; or capture every frame and let ffmpeg `-vsync cfr` sort it): take a FREE slot;
   if none, skip this frame (the encoder duplicates the previous frame, or timestamps make it VFR).
3. Downscale blit into the capture texture (§3 code, `TRACY_BLIT`): ~tens of µs GPU, ~10 µs CPU.
4. `dev.createCommandEncoder().copyTextureToBuffer(tex, slot.buf, 0L, () -> slot.state = READY, 0);`
   — enqueues `glReadPixels` into the PBO plus a `glFenceSync`; returns immediately.

**Expected render-thread impact:** blit enqueue + readpixels enqueue + fence create/poll are all
microseconds; the single 3.5 MiB memcpy dominates at ~0.3 ms. Total well under 0.5 ms/frame —
under 3% of a 60 fps budget, and none of it stalls the GPU pipeline.

**Correctness rules learned from the decompile:**
- Only the fence callback authorizes mapping a slot (persistent maps have no implicit sync).
- All GPU calls (blit, copy, map) on the render thread, outside any open `RenderPass`
  (the encoder throws otherwise). The `updateDisplay` inject point satisfies both.
- Recreate texture+view (and ideally drain in-flight slots first) when
  `getMainRenderTarget().width/height` change, mirroring `TracyFrameCapture.resize`.
- Buffers/textures are `AutoCloseable`; close them when recording stops
  (`TracyFrameCapture.close()` pattern).
- Bytes are RGBA, rows bottom-up, stride = width*4 (§4) — declare `rgba` + `vflip` to ffmpeg and
  touch nothing on the CPU.

**Is there a case where the API is synchronous?** Only if you map before the fence completes
(Mutable/no-ARB path would then stall in `glMapBufferRange` until the copy finishes;
persistent path would silently race). With the ring + fence gating there is no synchronous
readback anywhere in the design. The least-bad synchronous fallback (debugging only) is
ReplayMod's non-PBO `captureFrame`: create buffer -> copy -> map immediately — a full flush,
~1-5 ms/frame at 720p, which would visibly dent frame time at 60 fps.
