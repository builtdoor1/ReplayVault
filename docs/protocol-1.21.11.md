# Minecraft 1.21.11 clientbound protocol facts (for the JS ReplayMod parser)

Every fact below was read from decompiled bytecode (Vineflower) of these exact jars:

- Common: `C:\Users\Weilin\.gradle\caches\fabric-loom\minecraftMaven\net\minecraft\minecraft-common\1.21.11-loom.mappings.1_21_11.layered+hash.2198-v2\minecraft-common-1.21.11-loom.mappings.1_21_11.layered+hash.2198-v2.jar` (Mojang official mappings)
- Client-only jar was not needed: all protocol classes referenced here live in the common jar.
- Phase-transition rules additionally verified against ReplayStudio source (`com/replaymod/replaystudio/io/ReplayInputStream.java`, `protocol/PacketTypeRegistry.java`).

Source class for each fact is named inline. All multi-byte primitives are **big-endian** (Netty ByteBuf defaults).

---

## 0. Version

From `version.json` inside the common jar and `net.minecraft.SharedConstants.getProtocolVersion()` (bytecode returns the literal `774`):

| field | value |
|---|---|
| id / name | `1.21.11` |
| **protocol_version** | **774** |
| world_version (DataVersion) | 4671 |

---

## 1. Recording stream framing & phase transitions (ReplayStudio-authoritative)

`ReplayInputStream.fillBuffer()` reads the `recording.tmcpr` entry stream as:

```
int32 BE timestamp_ms | int32 BE length | length bytes = [ varint packetId | payload ]
```

- `length == 0` entries are skipped. EOF when the two ints can't be read.
- There is **no compression and no encryption** inside `.tmcpr` (ReplayMod records post-decompression packets), and **no serverbound packets** are recorded.
- Because every packet is length-prefixed by the container, **any packet you don't care about can be skipped wholesale without parsing its fields.**

### Phase state machine (fileFormatVersion >= 14)

`ReplayInputStream` (constructor + `fillBuffer` switch) — the stream **starts in LOGIN**:

1. **LOGIN → CONFIGURATION**: on reading clientbound **login_finished** ("LoginSuccess", LOGIN id **0x02**). `PacketTypeRegistry.withLoginSuccess()` = `withState(atLeast(v1_20_2) ? CONFIGURATION : PLAY)`. There is no serverbound ack in a recording; the switch is immediate, after this packet's frame.
2. **CONFIGURATION → PLAY**: on reading clientbound **finish_configuration** ("ConfigFinish") — id **0x03** in the 1.21.11 CONFIGURATION registry below. Switch immediately after this frame.
3. **PLAY → CONFIGURATION** (rare, server-triggered reconfigure): on clientbound **start_configuration** ("Reconfigure") — PLAY id **116 (0x74)** in 1.21.11.

(ReplayStudio's own `PacketType` enum lists ids for *older* protocol versions — e.g. ConfigFinish 0x02 for 1.20.2 — and remaps per-version via ViaVersion. For 1.21.11 use the registry ids in this document.)

### LOGIN phase clientbound ids (`net.minecraft.network.protocol.login.LoginProtocols.CLIENTBOUND_TEMPLATE`)

| id | packet |
|---|---|
| 0 | login_disconnect (ClientboundLoginDisconnectPacket) |
| 1 | hello / encryption request (ClientboundHelloPacket) |
| 2 | **login_finished** (ClientboundLoginFinishedPacket) — LOGIN→CONFIG trigger; `isTerminal() = true` |
| 3 | **login_compression** (ClientboundLoginCompressionPacket) |
| 4 | custom_query (ClientboundCustomQueryPacket) |
| 5 | cookie_request (ClientboundCookieRequestPacket) |

- **login_compression** body: `compressionThreshold: varint`. NOTE: in a `.tmcpr` this does **not** enable compression of the stream (frames are stored uncompressed); just skip it.
- **login_finished** body: `ByteBufCodecs.GAME_PROFILE` = `uuid: UUID (2×int64 BE)`, `name: string(16)`, `properties: GAME_PROFILE_PROPERTIES` (see §3). This is where the recording player's profile UUID/name come from.

### CONFIGURATION phase clientbound ids (`ConfigurationProtocols.CLIENTBOUND_TEMPLATE`)

| id | packet |
|---|---|
| 0 | cookie_request |
| 1 | custom_payload (CONFIG variant) |
| 2 | disconnect |
| 3 | **finish_configuration** (ClientboundFinishConfigurationPacket, empty body, `StreamCodec.unit`; `isTerminal() = true`) — CONFIG→PLAY trigger |
| 4 | keep_alive |
| 5 | ping |
| 6 | reset_chat |
| 7 | **registry_data** (ClientboundRegistryDataPacket) — skip by frame length (contains NBT) |
| 8 | resource_pack_pop |
| 9 | resource_pack_push |
| 10 | store_cookie |
| 11 | transfer |
| 12 | update_enabled_features |
| 13 | update_tags |
| 14 | **select_known_packs** (ClientboundSelectKnownPacks) — skip by frame length |
| 15 | custom_report_details |
| 16 | server_links |
| 17 | clear_dialog |
| 18 | show_dialog |
| 19 | code_of_conduct |

---

## 2. Clientbound PLAY packet ids

From `net.minecraft.network.protocol.game.GameProtocols.CLIENTBOUND_TEMPLATE`. Verified mechanics: `ProtocolInfoBuilder.addPacket` appends to a list; `IdDispatchCodec.Builder.build()` assigns **numeric id = zero-based list index**; `withBundlePacket(...)` is the **first** call in the chain and registers the **bundle delimiter** codec entry, so it is id 0. Full ordered registration list (139 packets, ids 0–138):

| id | packet class | notes |
|---|---|---|
| 0 | ClientboundBundleDelimiterPacket | **bundle delimiter** — empty body; see semantics below |
| 1 | ClientboundAddEntityPacket | **add_entity** |
| 2 | ClientboundAnimatePacket | **animate** |
| 3 | ClientboundAwardStatsPacket | |
| 4 | ClientboundBlockChangedAckPacket | |
| 5 | ClientboundBlockDestructionPacket | |
| 6 | ClientboundBlockEntityDataPacket | NBT |
| 7 | ClientboundBlockEventPacket | |
| 8 | ClientboundBlockUpdatePacket | |
| 9 | ClientboundBossEventPacket | NBT (Component) |
| 10 | ClientboundChangeDifficultyPacket | |
| 11 | ClientboundChunkBatchFinishedPacket | |
| 12 | ClientboundChunkBatchStartPacket | |
| 13 | ClientboundChunksBiomesPacket | |
| 14 | ClientboundClearTitlesPacket | |
| 15 | ClientboundCommandSuggestionsPacket | |
| 16 | ClientboundCommandsPacket | |
| 17 | ClientboundContainerClosePacket | |
| 18 | ClientboundContainerSetContentPacket | NBT (items) |
| 19 | ClientboundContainerSetDataPacket | |
| 20 | ClientboundContainerSetSlotPacket | NBT (items) |
| 21 | ClientboundCookieRequestPacket | |
| 22 | ClientboundCooldownPacket | |
| 23 | ClientboundCustomChatCompletionsPacket | |
| 24 | ClientboundCustomPayloadPacket | |
| 25 | ClientboundDamageEventPacket | |
| 26 | ClientboundDebugBlockValuePacket | new in 1.21.9+ |
| 27 | ClientboundDebugChunkValuePacket | new in 1.21.9+ |
| 28 | ClientboundDebugEntityValuePacket | new in 1.21.9+ |
| 29 | ClientboundDebugEventPacket | new in 1.21.9+ |
| 30 | ClientboundDebugSamplePacket | |
| 31 | ClientboundDeleteChatPacket | |
| 32 | ClientboundDisconnectPacket | |
| 33 | ClientboundDisguisedChatPacket | NBT (Component) |
| 34 | ClientboundEntityEventPacket | |
| 35 | ClientboundEntityPositionSyncPacket | **entity_position_sync** |
| 36 | ClientboundExplodePacket | |
| 37 | ClientboundForgetLevelChunkPacket | |
| 38 | ClientboundGameEventPacket | **game_event** |
| 39 | ClientboundGameTestHighlightPosPacket | |
| 40 | ClientboundMountScreenOpenPacket | |
| 41 | ClientboundHurtAnimationPacket | |
| 42 | ClientboundInitializeBorderPacket | |
| 43 | ClientboundKeepAlivePacket | |
| 44 | ClientboundLevelChunkWithLightPacket | NBT (block entities) |
| 45 | ClientboundLevelEventPacket | |
| 46 | ClientboundLevelParticlesPacket | |
| 47 | ClientboundLightUpdatePacket | |
| 48 | ClientboundLoginPacket | **login** |
| 49 | ClientboundMapItemDataPacket | |
| 50 | ClientboundMerchantOffersPacket | NBT (items) |
| 51 | ClientboundMoveEntityPacket$Pos | **move_entity_pos** |
| 52 | ClientboundMoveEntityPacket$PosRot | **move_entity_pos_rot** |
| 53 | ClientboundMoveMinecartPacket | (move_minecart_along_track — sits BETWEEN pos_rot and rot!) |
| 54 | ClientboundMoveEntityPacket$Rot | **move_entity_rot** |
| 55 | ClientboundMoveVehiclePacket | |
| 56 | ClientboundOpenBookPacket | |
| 57 | ClientboundOpenScreenPacket | NBT (Component) |
| 58 | ClientboundOpenSignEditorPacket | |
| 59 | ClientboundPingPacket | |
| 60 | ClientboundPongResponsePacket | |
| 61 | ClientboundPlaceGhostRecipePacket | |
| 62 | ClientboundPlayerAbilitiesPacket | |
| 63 | ClientboundPlayerChatPacket | NBT (Component) |
| 64 | ClientboundPlayerCombatEndPacket | |
| 65 | ClientboundPlayerCombatEnterPacket | |
| 66 | ClientboundPlayerCombatKillPacket | NBT (Component) |
| 67 | ClientboundPlayerInfoRemovePacket | **player_info_remove** |
| 68 | ClientboundPlayerInfoUpdatePacket | **player_info_update** (NBT only if UPDATE_DISPLAY_NAME) |
| 69 | ClientboundPlayerLookAtPacket | |
| 70 | ClientboundPlayerPositionPacket | **player_position** |
| 71 | ClientboundPlayerRotationPacket | |
| 72 | ClientboundRecipeBookAddPacket | |
| 73 | ClientboundRecipeBookRemovePacket | |
| 74 | ClientboundRecipeBookSettingsPacket | |
| 75 | ClientboundRemoveEntitiesPacket | **remove_entities** |
| 76 | ClientboundRemoveMobEffectPacket | |
| 77 | ClientboundResetScorePacket | |
| 78 | ClientboundResourcePackPopPacket | |
| 79 | ClientboundResourcePackPushPacket | |
| 80 | ClientboundRespawnPacket | **respawn** |
| 81 | ClientboundRotateHeadPacket | **rotate_head** |
| 82 | ClientboundSectionBlocksUpdatePacket | |
| 83 | ClientboundSelectAdvancementsTabPacket | |
| 84 | ClientboundServerDataPacket | NBT (Component) |
| 85 | ClientboundSetActionBarTextPacket | NBT (Component) |
| 86 | ClientboundSetBorderCenterPacket | |
| 87 | ClientboundSetBorderLerpSizePacket | |
| 88 | ClientboundSetBorderSizePacket | |
| 89 | ClientboundSetBorderWarningDelayPacket | |
| 90 | ClientboundSetBorderWarningDistancePacket | |
| 91 | ClientboundSetCameraPacket | |
| 92 | ClientboundSetChunkCacheCenterPacket | |
| 93 | ClientboundSetChunkCacheRadiusPacket | |
| 94 | ClientboundSetCursorItemPacket | NBT (item) |
| 95 | ClientboundSetDefaultSpawnPositionPacket | |
| 96 | ClientboundSetDisplayObjectivePacket | |
| 97 | ClientboundSetEntityDataPacket | may contain NBT (metadata) |
| 98 | ClientboundSetEntityLinkPacket | |
| 99 | ClientboundSetEntityMotionPacket | |
| 100 | ClientboundSetEquipmentPacket | NBT (items) |
| 101 | ClientboundSetExperiencePacket | |
| 102 | ClientboundSetHealthPacket | **set_health** |
| 103 | ClientboundSetHeldSlotPacket | |
| 104 | ClientboundSetObjectivePacket | NBT (Component) |
| 105 | ClientboundSetPassengersPacket | |
| 106 | ClientboundSetPlayerInventoryPacket | NBT (item) |
| 107 | ClientboundSetPlayerTeamPacket | NBT (Component) |
| 108 | ClientboundSetScorePacket | NBT (Component) |
| 109 | ClientboundSetSimulationDistancePacket | |
| 110 | ClientboundSetSubtitleTextPacket | NBT (Component) |
| 111 | ClientboundSetTimePacket | **set_time** |
| 112 | ClientboundSetTitleTextPacket | NBT (Component) |
| 113 | ClientboundSetTitlesAnimationPacket | |
| 114 | ClientboundSoundEntityPacket | |
| 115 | ClientboundSoundPacket | |
| 116 | ClientboundStartConfigurationPacket | **PLAY→CONFIGURATION trigger** (empty body) |
| 117 | ClientboundStopSoundPacket | |
| 118 | ClientboundStoreCookiePacket | |
| 119 | ClientboundSystemChatPacket | NBT (Component) |
| 120 | ClientboundTabListPacket | NBT (Component) |
| 121 | ClientboundTagQueryPacket | NBT |
| 122 | ClientboundTakeItemEntityPacket | |
| 123 | ClientboundTeleportEntityPacket | **teleport_entity** |
| 124 | ClientboundTestInstanceBlockStatus | |
| 125 | ClientboundTickingStatePacket | |
| 126 | ClientboundTickingStepPacket | |
| 127 | ClientboundTransferPacket | |
| 128 | ClientboundUpdateAdvancementsPacket | NBT |
| 129 | ClientboundUpdateAttributesPacket | |
| 130 | ClientboundUpdateMobEffectPacket | |
| 131 | ClientboundUpdateRecipesPacket | |
| 132 | ClientboundUpdateTagsPacket | |
| 133 | ClientboundProjectilePowerPacket | |
| 134 | ClientboundCustomReportDetailsPacket | |
| 135 | ClientboundServerLinksPacket | |
| 136 | ClientboundTrackedWaypointPacket | (waypoint) |
| 137 | ClientboundClearDialogPacket | |
| 138 | ClientboundShowDialogPacket | |

Key ids at a glance: **bundle_delimiter=0, add_entity=1, animate=2, entity_position_sync=35, game_event=38, login=48, move_entity_pos=51, move_entity_pos_rot=52, move_entity_rot=54, player_info_remove=67, player_info_update=68, player_position=70, remove_entities=75, respawn=80, rotate_head=81, set_health=102, set_time=111, start_configuration=116, teleport_entity=123.**

### Bundle delimiter semantics (`BundlerInfo.createForPacket`, `ClientboundBundleDelimiterPacket`)

On the wire a bundle is: **frame with id 0 (empty payload)** → up to 4096 normal framed packets → **another frame with id 0**. `ClientboundBundlePacket` never appears on the wire itself; id 0 toggles "bundling" on/off. In a `.tmcpr`, each delimiter is its own timestamped entry with a 1-byte body (just the varint id `0x00`). A parser that ignores atomicity can simply skip id 0 frames; a correct parser treats packets between two delimiters as applied in the same tick.

---

## 3. Primitive encodings (`FriendlyByteBuf`, `VarInt`, `Utf8String`, `ByteBufCodecs`)

- **varint** (`VarInt.read`): little-endian base-128, 7 data bits per byte, bit 0x80 = continuation, max 5 bytes. Result is a signed 32-bit int (no zigzag).
- **varlong** (`VarLong`): same scheme, max 10 bytes.
- **bool**: 1 byte, 0/1.
- **byte / short / int / long / float / double**: fixed-width **big-endian**.
- **string(maxChars)** (`Utf8String.read`): `varint byteLength` + that many UTF-8 bytes. Default max 32767 chars.
- **Identifier** (resource location): string(32767), e.g. `minecraft:overworld`.
- **ResourceKey<T>**: just an Identifier (the registry is implied by context).
- **UUID** (`readUUID`): `int64 BE msb` + `int64 BE lsb` (16 bytes).
- **byte array** (`readByteArray`): `varint length` + bytes.
- **collection / list** (`readCollection`/`readList`): `varint count` + count × element.
- **optional** (`readOptional`): `bool present` + (if true) value.
- **nullable** (`readNullable`): identical wire format to optional (`bool` + value).
- **enum set** (`readEnumSet(Class)` → `readFixedBitSet(n)`): fixed bitset of `ceil(n/8)` **bytes**, `n` = number of enum constants. Bit index = enum ordinal; bit `i` lives in `byte[i >> 3]` at position `(i & 7)`, **LSB-first** (java.util.BitSet.valueOf semantics). So for an 8-constant enum it is exactly 1 byte where bit0 (0x01) = ordinal 0.
- **BlockPos** (`readBlockPos`): one `int64 BE`; `x = signed(bits 38..63) (26 bits)`, `z = signed(bits 12..37) (26 bits)`, `y = signed(bits 0..11) (12 bits)` (i.e. `long = (x&0x3FFFFFF)<<38 | (z&0x3FFFFFF)<<12 | (y&0xFFF)`).
- **GlobalPos** (`readGlobalPos`): `dimension: Identifier` + `BlockPos long`.
- **Vec3** (`Vec3.STREAM_CODEC` → `readVec3`): 3 × `double BE` (x, y, z).
- **LpVec3** (`net.minecraft.network.LpVec3.read`) — new compact vector used by add_entity movement:
  1. `b0 = u8`. If `b0 == 0` → vector is (0,0,0), done.
  2. `b1 = u8`, `w = u32 BE`. Assemble `m = (w << 16) | (b1 << 8) | b0` (48-bit value; use BigInt or split math in JS).
  3. scale `n = b0 & 3`; if `(b0 & 4) != 0` (continuation): `n |= (varint read as unsigned 32-bit) << 2`.
  4. result = `(unpack(m >> 3), unpack(m >> 18), unpack(m >> 33))` each multiplied by `n`, where `unpack(v) = min(v & 0x7FFF, 32766) * 2 / 32766 - 1`.
- **angle byte** (`Mth.packDegrees` / `unpackDegrees`): `byte = floor(degrees * 256 / 360)`; decode `degrees = (signedByte * 360) / 256`.
- **registry id** (`ByteBufCodecs.registry(...)` and `holderRegistry(...)`): plain `varint` = numeric registry id. (No +1 offset, no inline-direct case — that only exists in `ByteBufCodecs.holder(...)`, not used by any packet in this doc.)
- **network NBT** ("any tag", `FriendlyByteBuf.readNbt` → `NbtIo.readAnyTag`): `u8 tagType` then the tag payload **with no root name**. `tagType 0` = null/empty.

### NBT skip algorithm (needed ONLY inside player_info_update entries with UPDATE_DISPLAY_NAME set and non-null)

Read `u8 t`, then `skipPayload(t)`:

| t | payload |
|---|---|
| 0 End | nothing |
| 1 Byte | 1 byte |
| 2 Short | 2 |
| 3 Int | 4 |
| 4 Long | 8 |
| 5 Float | 4 |
| 6 Double | 8 |
| 7 ByteArray | `int32 BE n` + n bytes |
| 8 String | `u16 BE len` + len bytes (modified UTF-8; NOT varint) |
| 9 List | `u8 elemType` + `int32 BE n` + n × skipPayload(elemType) |
| 10 Compound | repeat { `u8 t2`; if t2==0 stop; `u16 BE nameLen` + name; skipPayload(t2) } |
| 11 IntArray | `int32 BE n` + 4n bytes |
| 12 LongArray | `int32 BE n` + 8n bytes |

All other NBT-bearing packets (flagged "NBT" in the §2 table) should be skipped entirely via the `.tmcpr` frame length — never parse them.

---

## 4. Packet wire formats (PLAY, clientbound)

Field order below is the exact decode order from each class's `STREAM_CODEC` / `FriendlyByteBuf` constructor.

### login (id 48) — `ClientboundLoginPacket`
| # | field | wire |
|---|---|---|
| 1 | **playerId** (the recording player's entity id) | **int32 BE** (plain int, NOT varint) |
| 2 | hardcore | bool |
| 3 | levels | varint count + count × Identifier (dimension keys) |
| 4 | maxPlayers | varint |
| 5 | chunkRadius | varint |
| 6 | simulationDistance | varint |
| 7 | reducedDebugInfo | bool |
| 8 | showDeathScreen | bool |
| 9 | doLimitedCrafting | bool |
| 10 | commonPlayerSpawnInfo | CommonPlayerSpawnInfo (below) |
| 11 | enforcesSecureChat | bool |

`playerId` is field #1, so the parser can read 4 bytes and stop. No NBT anywhere in this packet; the remainder can be skipped by frame length.

### CommonPlayerSpawnInfo (embedded in login and respawn)
| # | field | wire |
|---|---|---|
| 1 | dimensionType | varint (registry id into `minecraft:dimension_type`) |
| 2 | dimension | Identifier |
| 3 | seed | int64 BE |
| 4 | gameType | byte (0 survival, 1 creative, 2 adventure, 3 spectator) |
| 5 | previousGameType | byte (-1 = none) |
| 6 | isDebug | bool |
| 7 | isFlat | bool |
| 8 | lastDeathLocation | optional (bool + Identifier + BlockPos int64) |
| 9 | portalCooldown | varint |
| 10 | seaLevel | varint |

### add_entity (id 1) — `ClientboundAddEntityPacket`
| # | field | wire |
|---|---|---|
| 1 | id | varint |
| 2 | uuid | UUID (2×int64 BE) |
| 3 | type | varint (entity-type registry id, §5) |
| 4 | x | double BE |
| 5 | y | double BE |
| 6 | z | double BE |
| 7 | movement (initial velocity) | **LpVec3** (§3) |
| 8 | xRot (pitch) | angle byte |
| 9 | yRot (yaw) | angle byte |
| 10 | yHeadRot | angle byte |
| 11 | data | varint |

Note the 1.21.x layout: velocity comes BEFORE the rotation bytes and is LpVec3 (not 3 shorts), and pitch (`xRot`) precedes yaw (`yRot`).

### entity_position_sync (id 35) — `ClientboundEntityPositionSyncPacket`
| # | field | wire |
|---|---|---|
| 1 | id | varint |
| 2 | values | **PositionMoveRotation** |
| 3 | onGround | bool |

**PositionMoveRotation** (`net.minecraft.world.entity.PositionMoveRotation.STREAM_CODEC`):
| # | field | wire |
|---|---|---|
| 1 | position | Vec3 = 3 × double BE |
| 2 | deltaMovement | Vec3 = 3 × double BE |
| 3 | yRot (yaw) | float BE (full degrees, NOT angle byte) |
| 4 | xRot (pitch) | float BE |

### move_entity_pos (51) / move_entity_pos_rot (52) / move_entity_rot (54) — `ClientboundMoveEntityPacket$*`
| packet | fields in order |
|---|---|
| Pos (51) | entityId varint; xa, ya, za: **int16 BE** each; onGround bool |
| PosRot (52) | entityId varint; xa, ya, za: int16 BE; yRot angle byte; xRot angle byte; onGround bool |
| Rot (54) | entityId varint; yRot angle byte; xRot angle byte; onGround bool |

**Delta scale** (`net.minecraft.network.protocol.game.VecDeltaCodec`, TRUNCATION_STEPS = 4096.0): each short is a position delta in units of **1/4096 block**: `delta_blocks = short / 4096`. Precisely, the tracker keeps `base` and sends `round(cur*4096) - round(base*4096)`; the client reconstructs `decode(encode(base) + delta)` per axis (a 0 short means "axis unchanged"). Rotation bytes here are yaw first, then pitch.

### teleport_entity (id 123) — `ClientboundTeleportEntityPacket`
| # | field | wire |
|---|---|---|
| 1 | id | varint |
| 2 | change | PositionMoveRotation (as above) |
| 3 | relatives | **int32 BE** bit mask (`Relative.pack`) |
| 4 | onGround | bool |

`Relative` bits: X=0x01, Y=0x02, Z=0x04, Y_ROT=0x08, X_ROT=0x10, DELTA_X=0x20, DELTA_Y=0x40, DELTA_Z=0x80, ROTATE_DELTA=0x100. A set bit means that component of `change` is relative (add to current) instead of absolute.

### player_position (id 70) — `ClientboundPlayerPositionPacket`
| # | field | wire |
|---|---|---|
| 1 | id (teleport ack id) | varint |
| 2 | change | PositionMoveRotation |
| 3 | relatives | int32 BE bit mask (same as above) |

(No onGround field, unlike teleport_entity.)

### rotate_head (id 81) — `ClientboundRotateHeadPacket`
`entityId: varint`, `yHeadRot: angle byte` (`degrees = signedByte * 360 / 256`).

### animate (id 2) — `ClientboundAnimatePacket`
`id: varint` (entity id), `action: unsigned byte`. Action constants from the class: **0 = SWING_MAIN_HAND**, 2 = WAKE_UP, **3 = SWING_OFF_HAND**, 4 = CRITICAL_HIT, 5 = MAGIC_CRITICAL_HIT. (There is no 1 in 1.21.11 — hurt is a separate hurt_animation packet, id 41.)

### remove_entities (id 75) — `ClientboundRemoveEntitiesPacket`
`varint count` + count × `varint entityId` (`readIntIdList`).

### respawn (id 80) — `ClientboundRespawnPacket`
| # | field | wire |
|---|---|---|
| 1 | commonPlayerSpawnInfo | CommonPlayerSpawnInfo (full layout above — no NBT, fully parseable/skippable field-by-field) |
| 2 | dataToKeep | byte: bit1 (0x01) KEEP_ATTRIBUTE_MODIFIERS, bit2 (0x02) KEEP_ENTITY_DATA |

On respawn the client rebuilds the world: **reset all tracked entities** (the recording player keeps its entity id from login; other entities will be re-added via add_entity).

### set_health (id 102) — `ClientboundSetHealthPacket`
`health: float BE`, `food: varint`, `saturation: float BE`.

### game_event (id 38) — `ClientboundGameEventPacket`
`event: unsigned byte`, `param: float BE`. Event ids: 0 no_respawn_block, 1 start_rain, 2 stop_rain, **3 change_game_mode (param = new mode)**, 4 win_game, 5 demo_event, 6 arrow_hit_sound, 7 rain_level_change, 8 thunder_level_change, 9 pufferfish_sting, 10 elder_guardian_effect, 11 immediate_respawn, 12 limited_crafting, 13 level_chunks_load_start.

### set_time (id 111) — `ClientboundSetTimePacket`
`gameTime: int64 BE`, `dayTime: int64 BE`, `tickDayTime: bool`.

### player_info_remove (id 67) — `ClientboundPlayerInfoRemovePacket`
`varint count` + count × UUID.

### player_info_update (id 68) — `ClientboundPlayerInfoUpdatePacket`

```
actions:  1 byte  — fixed bitset over the 8-constant Action enum (readEnumSet)
entries:  varint count, then per entry:
            uuid: UUID
            for each action present, in ORDINAL order: that action's payload
```

**Action bit order (enum ordinal = bit index, LSB-first in the single byte):**

| bit (mask) | ordinal | action | payload wire format |
|---|---|---|---|
| 0x01 | 0 | **ADD_PLAYER** | `name: string(16)` (varint-prefixed UTF-8, `ByteBufCodecs.PLAYER_NAME`), then `properties` (`GAME_PROFILE_PROPERTIES`): `varint count (max 16)` + count × { `name: string(64)`, `value: string(32767)`, `bool hasSignature` + if true `signature: string(1024)` } |
| 0x02 | 1 | INITIALIZE_CHAT | nullable (bool + if true): `sessionId: UUID`, `expiresAt: int64 BE` (epoch ms), `publicKey: varint-len byte array (≤512)`, `keySignature: varint-len byte array (≤4096)` (`RemoteChatSession$Data.read` → `ProfilePublicKey$Data`) |
| 0x04 | 2 | UPDATE_GAME_MODE | varint |
| 0x08 | 3 | UPDATE_LISTED | bool |
| 0x10 | 4 | UPDATE_LATENCY | varint |
| 0x20 | 5 | UPDATE_DISPLAY_NAME | nullable (bool + if true): **network NBT Component** — use the NBT skip algorithm in §3 |
| 0x40 | 6 | UPDATE_LIST_ORDER | varint |
| 0x80 | 7 | UPDATE_HAT | bool |

Iteration is over an `EnumSet`, i.e. ascending ordinal — the payload order within an entry always matches the table order. Only UPDATE_DISPLAY_NAME can contain NBT; entries can only be fully walked if you can skip it (or if the bit is unset).

For skin data: ADD_PLAYER's property with `name == "textures"` has a base64 JSON `value` containing the skin URL.

---

## 5. Entity type registry ids (`net.minecraft.world.entity.EntityType` static field initializers)

`register(...)` → `Registry.register(BuiltInRegistries.ENTITY_TYPE, key, ...)`; numeric id = registration order = field initialization order. 157 registrations total (ids 0–156). Anchor points from the full ordered list:

```
0 acacia_boat, 1 acacia_chest_boat, 2 allay, 3 area_effect_cloud, 4 armadillo,
5 armor_stand, 6 arrow, 7 axolotl, 8 bamboo_chest_raft, 9 bamboo_raft,
10 bat, 11 bee, 12 birch_boat, 13 birch_chest_boat, 14 blaze,
15 block_display, 16 bogged, 17 breeze, 18 breeze_wind_charge, 19 camel,
20 camel_husk, 21 cat, 22 cave_spider, 23 cherry_boat, 24 cherry_chest_boat,
25 chest_minecart, 26 chicken, 27 cod, 28 copper_golem, 29 command_block_minecart,
30 cow, 31 creaking, 32 creeper, 33 dark_oak_boat, 34 dark_oak_chest_boat,
35 dolphin, 36 donkey, 37 dragon_fireball, 38 drowned, 39 egg,
40 elder_guardian, 41 enderman, 42 endermite, 43 ender_dragon, 44 ender_pearl,
45 end_crystal, 46 evoker, 47 evoker_fangs, 48 experience_bottle, 49 experience_orb,
50 eye_of_ender, 51 falling_block, 52 fireball, 53 firework_rocket, 54 fox,
55 frog, 56 furnace_minecart, 57 ghast, 58 happy_ghast, 59 giant,
60 glow_item_frame, 61 glow_squid, 62 goat, 63 guardian, 64 hoglin,
65 hopper_minecart, 66 horse, 67 husk, 68 illusioner, 69 interaction,
70 iron_golem, 71 item, 72 item_display, 73 item_frame, 74 jungle_boat,
75 jungle_chest_boat, 76 leash_knot, 77 lightning_bolt, 78 llama, 79 llama_spit,
80 magma_cube, 81 mangrove_boat, 82 mangrove_chest_boat, 83 mannequin, 84 marker,
85 minecart, 86 mooshroom, 87 mule, 88 nautilus, 89 oak_boat,
90 oak_chest_boat, 91 ocelot, 92 ominous_item_spawner, 93 painting, 94 pale_oak_boat,
95 pale_oak_chest_boat, 96 panda, 97 parched, 98 parrot, 99 phantom,
100 pig, 101 piglin, 102 piglin_brute, 103 pillager, 104 polar_bear,
105 splash_potion, 106 lingering_potion, 107 pufferfish, 108 rabbit, 109 ravager,
110 salmon, 111 sheep, 112 shulker, 113 shulker_bullet, 114 silverfish,
115 skeleton, 116 skeleton_horse, 117 slime, 118 small_fireball, 119 sniffer,
120 snowball, 121 snow_golem, 122 spawner_minecart, 123 spectral_arrow, 124 spider,
125 spruce_boat, 126 spruce_chest_boat, 127 squid, 128 stray, 129 strider,
130 tadpole, 131 text_display, 132 tnt, 133 tnt_minecart, 134 trader_llama,
135 trident, 136 tropical_fish, 137 turtle, 138 vex, 139 villager,
140 vindicator, 141 wandering_trader, 142 warden, 143 wind_charge, 144 witch,
145 wither, 146 wither_skeleton, 147 wither_skull, 148 wolf, 149 zoglin,
150 zombie, 151 zombie_horse, 152 zombie_nautilus, 153 zombie_villager, 154 zombified_piglin,
155 player, 156 fishing_bobber
```

Key ids: **minecraft:player = 155**, armor_stand = 5, arrow = 6, ender_pearl = 44, snowball = 120, fishing_bobber = 156, item = 71.

---

## 6. Parser checklist / gotchas

1. **Ids are per-phase.** The same numeric id means different packets in LOGIN, CONFIGURATION and PLAY. Track phase using §1's state machine (login_finished → CONFIG, finish_configuration → PLAY, start_configuration(116) → back to CONFIG).
2. **Frame length is your friend.** Every `.tmcpr` entry is length-prefixed; skip any packet not in your parse set without touching its body. Never field-parse the NBT-flagged packets in §2.
3. **login.playerId is a plain int32**, not a varint — the only such field in this doc.
4. **Angle bytes** are `floor(deg*256/360)` (signed); PositionMoveRotation carries **float degrees** instead.
5. **Move deltas** are int16 in 1/4096-block units, applied to a quantized base (`round(base*4096)` domain); a 0 short leaves that axis untouched.
6. **EnumSet bitset is LSB-first** — bit 0x01 of the single actions byte = ADD_PLAYER.
7. **KeepAlive frames exist in recordings** (ReplayStudio drops them at read time); just skip id 43 (PLAY) / id 4 (CONFIG).
8. **ReplayMod rewrites nothing in the file** — the JoinGame/gamemode rewriting seen in `ReplayInputStream` happens at playback, not in the stored `.tmcpr`; the file contains the original packets.
