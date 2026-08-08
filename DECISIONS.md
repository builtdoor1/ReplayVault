# ReplayVault — Design Decisions

Every decision below is grounded in a source-level review of ReplayMod 2.6.27 (commit `4361ec9`, the current release) and its bundled ReplayStudio library, plus a survey of the ecosystem. File/line references are to that tree.

## 1. Integrate, fork, or reimplement?

**Decision: (A) integrate with the installed Replay Mod through its public classes.** No forking, no reimplementation, no bundled ReplayMod code.

- ReplayMod officially supports **1.21.11** (active Gradle subproject; published builds `1.21.11-2.6.25/26/27` on Modrinth and replaymod.com, Fabric-only), and its jar is consumable from the Modrinth Maven (`maven.modrinth:replaymod:1.21.11-2.6.27`) as a `modCompileOnly` dependency. Integration is therefore buildable and version-pinnable.
- Its recording pipeline is battle-tested in exactly the scenario we need (netty pipeline capture, crash recovery, resource-pack capture, pause compensation). Reimplementing (C) would be months of work to reach parity; forking (B) would make the whole mod GPL and burden us with per-MC-version maintenance of ~34 build targets.
- There is **no official API** (feature request ReplayMod#918 is open and unanswered), but every class in the control chain is public, unobfuscated in release jars, and version-stable in practice: `ReplayModRecording.instance.getConnectionEventHandler().getPacketListener()`, `PacketListener.addMarker(...)`, `MarkerProcessor.MARKER_NAME_*`, and the settings registry. Several shipped mods (Plasmo Voice's replay addon, Instant Replay Mod, AutoMarker) integrate the same way. The bridge is one small class (`ReplayModBridge`) wrapped in `try/catch(Throwable)` so an incompatible future ReplayMod disables ReplayVault gracefully instead of crashing the game.

### The one hard constraint integration imposes

Verified from source: recording can only *begin* during the connection's LOGIN phase (mixin into `ClientLoginNetworkHandler`; re-entry blocked per connection), and a `.mcpr` is only *finalized* in `PacketListener.channelInactive` — i.e. at disconnect. ReplayMod's own Start/Stop buttons don't start/stop capture either; they write `_RM_END_CUT` / `_RM_START_CUT` / `_RM_SPLIT` markers that `MarkerProcessor.apply` resolves into per-segment files **after disconnect**. ReplayVault's record button does exactly what those buttons do, via the same public methods. Consequences:

- "Record" is instant and cheap (a marker write), but the upload can only start once the player leaves the server — the file doesn't exist before that. The UX communicates this ("uploads when you leave the server").
- The output path is not exposed programmatically (`PacketListener.outputPath` is private; the user can even rename the file in ReplayMod's save dialog), so ReplayVault matches finished files to recorded clips by `metaData.json` recording date (must fall in the session window) plus clip duration (±30 s), and keeps a persisted expectation ledger so matching survives restarts.

## 2. How does someone watch a replay? (site hosts files vs. videos vs. viewer)

**Decision: the site stores and serves the `.mcpr` itself (option C), presented with full metadata, and treats embedded video/browser playback as explicitly out of scope for v1.** Reasons, in order of force:

1. **(A) Server-rendered video is legally and operationally blocked.** A `.mcpr` is the server→client packet stream; rendering it requires a real Minecraft client with Mojang's assets and an account (confirmed by the ReplayMod maintainers in issue #982; the developer explicitly refused to document headless operation because it would "allow you to run Minecraft without owning it"). A hosted render farm would need a licensed client per node and would still be against the EULA's redistribution terms. ReplayMod's own render pipeline (MP4/WebM via FFmpeg) exists but runs interactively, on the player's machine.
2. **(B) A browser viewer does not exist and is a greenfield moonshot.** Exhaustive search found no browser `.mcpr` player: the closest things are a dead-simple Java console reader, a prismarine web client with its own packet-log format (maintenance-only), and ReplayCore — a proprietary cloud service with its own recorder plugin, not an `.mcpr` player. The format itself is simple (zip; framed raw packets), so a top-down 2D tactical viewer is a plausible **phase 2**, but it must not gate v1.
3. **(C) is what the community actually does today** — sharing raw `.mcpr` files (2–10 MB per 10 min, per ReplayMod's own docs) that recipients open in their Replay Viewer, since ReplayMod's official sharing service was discontinued. ReplayVault makes that flow first-class: profile pages, search, one-click download, and step-by-step "how to watch" instructions. The DB schema keeps a slot for an attached video URL so a later client-side-rendered MP4 upload feature can slot in without migration.

## 3. Backend architecture

**Decision: Cloudflare Worker (API) + R2 (object storage for `.mcpr` blobs) + D1 (metadata).** Large files never touch the relational database; the site is fully static (GitHub Pages) and calls the API.

- The split is non-negotiable per the format's economics: replays are multi-MB immutable blobs (object storage, streamed range reads), while search/profiles need indexed queries over small rows (SQLite/D1).
- Cloudflare free tier fits a small community (R2 10 GB, no egress fees, D1 5 GB, 100k requests/day) and the whole backend is one dependency-free `worker.js`, deployable by a non-programmer following `backend/README.md`.
- Upload validation happens **without Minecraft**, using the verified `.mcpr` structure: it is a plain zip whose `metaData.json` (duration, date, mcversion, protocol) and entry table (`recording.tmcpr` required) are parsed via R2 range reads — EOCD → central directory → one entry inflate — so a 150 MB upload is validated with a few KB of reads and the Worker never buffers the file (128 MB memory limit). Size and duration caps are enforced; note that `.mcpr` carries no cryptographic authenticity (CRC32 only, verified from ReplayStudio source), so like every replay in existence, a determined user could hand-craft one — the site frames content as "recordings", not "proof".

## 4. Identity and upload security

- **UUID is the permanent key; usernames are display-only** and refreshed on each verified upload (they change; UUIDs don't).
- **Client identity is never trusted.** Uploads require a token minted only after a cryptographic proof of account ownership. The original design used the vanilla `joinServer`/`hasJoined` handshake, but in production Mojang's WAF turned out to 403-block **every** Mojang API host when called from Cloudflare Workers (verified live 2026-08-08 with an in-worker probe). The deployed scheme therefore verifies offline: the mod signs the backend's nonce with the player's Mojang-issued profile-key certificate and includes the certificate plus the Mojang-signed textures property; the worker validates both signature chains against Mojang's published `playerCertificateKeys`/`profilePropertyKeys` (payload layouts verified against decompiled 1.21.11 `ProfilePublicKey.Data.signedPayload` and authlib's `YggdrasilServicesKeyInfo`). The canonical username comes from the signed property, the mod's session token is never transmitted, and the backend needs no outbound network at all.
- Storage keys are entirely server-generated (`replays/<uuid>/<random-id>.mcpr`) — client filenames never touch a path (no traversal surface). All SQL is parameterized. Rate limits: handshake 10/min/IP, uploads 30/day/uuid. Max upload 150 MB, max duration 2 h (both env-tunable).
- **Consent model:** recording is opt-in per clip (a press of the record key), chat states at record start that the clip becomes public, and only files matching explicitly recorded clips are ever uploaded. Sessions without a record press produce no file at all (auto-start off writes a cut marker at t=0; ReplayMod then routes the capture to the local `raw/` folder untouched).

## 5. Licensing

- **ReplayMod is GPL-3.0-or-later** (LICENSE.md is stock GPLv3; every fabric.mod.json in the tree declares it; no custom exceptions). Its jGui library is MIT; the bundled ReplayStudio is **LGPL-3.0-or-later**.
- **ReplayVault stays MIT** because it ships zero ReplayMod code: `modCompileOnly` dependency, runtime calls into the separately installed jar, verified at build time (the shipped jar contains only `replayvault/*` classes). Even under the FSF's strictest linking theory the combination formed *on the user's machine* is fine — MIT is GPL-compatible, and we convey nothing of ReplayMod's. Copying/shading any ReplayMod source would instantly force GPL on the result, so the bridge deliberately calls public members rather than reproducing logic. This mirrors the ubiquitous Minecraft-community norm for soft-depending on GPL mods.
- The backend/website touch only the `.mcpr` **data format**, which is not copyrightable; if the backend ever wants deeper server-side parsing, ReplayStudio's LGPL allows use as a separate library without infecting the service.

## 6. Sharp edges accepted for v1 (roadmap candidates)

- Upload-on-disconnect latency (inherent; see §1). A future "instant clip" mode would require bundling an independent recorder — a different project.
- Thumbnails: schema + endpoints exist, the mod doesn't capture them yet.
- 2D tactical browser viewer (see §2) as phase 2.
- Optional client-rendered MP4 attachment for true in-browser playback without EULA issues.
