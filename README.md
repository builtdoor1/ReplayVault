# ReplayVault

Press record, fight, stop. When you leave the server, your [Replay Mod](https://www.replaymod.com/) recording is uploaded to your **public** ReplayVault profile, where anyone can find it by searching your name.

A Fabric 1.21.11 client mod by builtdoor. This repository contains all three parts of the system:

| Part | Where | What it is |
|---|---|---|
| Mod | `src/` | Fabric client mod (this project) |
| Backend | [`backend/`](backend/) | Cloudflare Worker + R2 + D1 API that stores replays |
| Website | [`docs/`](docs/) | Static site (GitHub Pages) with search + public profiles |

## Requirements

- Minecraft **1.21.11**, Fabric Loader ≥ 0.19.3, Fabric API
- **Replay Mod 1.21.11-2.6.27** (from [replaymod.com](https://www.replaymod.com/download/) or [Modrinth](https://modrinth.com/mod/replaymod)) — ReplayVault drives it, it does not replace it
- Cloth Config (config screen), Mod Menu recommended

## Usage

1. Join any server or world.
2. Press **F8** (rebindable: *ReplayVault: Record clip*) to start a clip. The HUD shows `● REC` and chat reminds you the clip will be public.
3. Press **F8** again to stop. Record as many clips per session as you like.
4. Leave the server. The Replay Mod finalizes the files (that is when `.mcpr` files physically exist — they cannot be finalized mid-session), ReplayVault picks them up, and uploads them in the background with live progress/speed in the HUD. Failed uploads retry automatically with backoff; a *Retry failed uploads* key and config are there for the rest.
5. Chat gives you a copyable link to the replay on your public profile.

First-time setup: put your backend's URL into the ReplayVault config (Mod Menu → ReplayVault → *API base URL*), and optionally the website URL for share links.

## How it works (and what it never does)

- ReplayVault contains **no recording code of its own**. It calls the installed Replay Mod's public classes: your press of F8 places the exact same `_RM_END_CUT` / `_RM_START_CUT` / `_RM_SPLIT` markers the Replay Mod's own pause-menu Start/Stop buttons place. After you disconnect, the Replay Mod's `MarkerProcessor` turns each marked segment into its own `.mcpr` file in `replay_recordings/`, and ReplayVault matches those files to your clips (by recording date + clip length) and uploads them.
- By default ReplayVault manages four Replay Mod settings: record server/singleplayer **on**, auto post-process **on**, auto-start recording **off**. With auto-start off, the Replay Mod still captures packets during a session (that's inherent to how it must work — the recorder attaches when you connect), but a session where you never press record **produces no replay file and nothing is ever uploaded**; the raw capture stays on your machine (Replay Mod keeps it in `replay_recordings/raw/` for 21 days, locally, as its normal crash-safety behavior).
- **Nothing uploads unless you pressed record.** Uploads carry your UUID and username only after the backend has verified them through the vanilla Mojang session handshake — the same mechanism servers use to check you own the account. The backend never trusts a client-claimed identity.
- Everything uploaded is **public by design**: it appears on your profile, in search, and is downloadable by anyone.

Known limits (inherent to the Replay Mod's design, verified from its source):
- Clips upload after you leave the server/world, not mid-session — the `.mcpr` only exists at disconnect.
- Don't mix ReplayVault's record key with the Replay Mod's own pause-menu Start/Stop buttons in the same session; the mod matches files to clips by length and mixing controls can make clips unmatchable (they then simply stay local).

## Building

```bash
./gradlew build
```

The jar lands in `build/libs/`. ReplayMod is a `modCompileOnly` dependency served by the [Modrinth Maven](https://support.modrinth.com/en/articles/8801191-modrinth-maven); it is never bundled.

## Watching a replay

Every clip records an **MP4 screen capture of your POV** alongside the Replay Mod file (ffmpeg sets itself up automatically on first join), and the website plays it in a normal video player — that's the primary way to watch. The `.mcpr` download stays on every replay page for the full 3D experience: drop it into `.minecraft/replay_recordings/` and open the Replay Viewer from the main menu. (See [DECISIONS.md](DECISIONS.md) for the architecture reasoning, and [docs/capture-1.21.11.md](docs/capture-1.21.11.md) for how capture stays FPS-neutral.)

## License

ReplayVault is MIT. It links against the Replay Mod (GPL-3.0-or-later) at runtime as a separate, user-installed work and ships none of its code; see [DECISIONS.md](DECISIONS.md#licensing) for the full analysis. Not affiliated with the Replay Mod or Mojang.
