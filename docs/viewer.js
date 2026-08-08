/* ReplayVault tactical viewer — plays a .mcpr top-down in the browser.
 *
 * A .mcpr is a zip whose recording.tmcpr entry is the raw clientbound packet
 * stream: [timestampMs int32 BE][length int32 BE][varint packetId + body]…
 * This module downloads the replay, inflates that entry with the browser's
 * DecompressionStream, decodes the handful of packets that carry entity
 * positions/rotations/swings (protocol facts extracted from the decompiled
 * 1.21.11 client — see protocol-1.21.11.md), and renders a scrubbable
 * top-down playback: player heads, movement trails, attack flashes.
 *
 * Exposed as window.RVViewer.mount(container, downloadUrl, replayMeta).
 */
(() => {
  'use strict';

  /* ════════ Download with progress ════════ */

  async function fetchBytes(url, onProgress) {
    const res = await fetch(url);
    if (!res.ok) throw new Error('Download failed (HTTP ' + res.status + ')');
    const total = Number(res.headers.get('Content-Length')) || 0;
    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (onProgress) onProgress(total ? received / total : 0);
    }
    const out = new Uint8Array(received);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }

  /* ════════ Minimal zip reader (EOCD → central directory → entry) ════════ */

  async function zipEntry(bytes, wantName) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let eocd = -1;
    const stop = Math.max(0, bytes.length - 66560);
    for (let i = bytes.length - 22; i >= stop; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a valid replay (zip end record missing)');
    const count = dv.getUint16(eocd + 10, true);
    let pos = dv.getUint32(eocd + 16, true);
    const td = new TextDecoder();
    for (let n = 0; n < count; n++) {
      if (dv.getUint32(pos, true) !== 0x02014b50) throw new Error('Corrupt zip directory');
      const method = dv.getUint16(pos + 10, true);
      const compSize = dv.getUint32(pos + 20, true);
      const nameLen = dv.getUint16(pos + 28, true);
      const extraLen = dv.getUint16(pos + 30, true);
      const commentLen = dv.getUint16(pos + 32, true);
      const localOff = dv.getUint32(pos + 42, true);
      const name = td.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
      if (name === wantName) {
        if (dv.getUint32(localOff, true) !== 0x04034b50) throw new Error('Corrupt zip local header');
        const lNameLen = dv.getUint16(localOff + 26, true);
        const lExtraLen = dv.getUint16(localOff + 28, true);
        const dataOff = localOff + 30 + lNameLen + lExtraLen;
        const raw = bytes.subarray(dataOff, dataOff + compSize);
        if (method === 0) return raw;
        if (method !== 8) throw new Error('Unsupported zip compression');
        const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return new Uint8Array(await new Response(stream).arrayBuffer());
      }
      pos += 46 + nameLen + extraLen + commentLen;
    }
    throw new Error(wantName + ' missing from replay');
  }

  /* ════════ Binary reader ════════ */

  class Reader {
    constructor(bytes, start = 0, end = bytes.length) {
      this.b = bytes;
      this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      this.pos = start;
      this.end = end;
    }
    left() { return this.end - this.pos; }
    u8() { return this.b[this.pos++]; }
    i8() { const v = this.dv.getInt8(this.pos); this.pos += 1; return v; }
    bool() { return this.u8() !== 0; }
    u16() { const v = this.dv.getUint16(this.pos); this.pos += 2; return v; }
    i16() { const v = this.dv.getInt16(this.pos); this.pos += 2; return v; }
    i32() { const v = this.dv.getInt32(this.pos); this.pos += 4; return v; }
    i64() { const v = this.dv.getBigInt64(this.pos); this.pos += 8; return Number(v); }
    f32() { const v = this.dv.getFloat32(this.pos); this.pos += 4; return v; }
    f64() { const v = this.dv.getFloat64(this.pos); this.pos += 8; return v; }
    varint() {
      let v = 0, sh = 0, b;
      do {
        b = this.u8();
        v |= (b & 0x7f) << sh;
        sh += 7;
        if (sh > 35) throw new Error('varint too long');
      } while (b & 0x80);
      return v >>> 0 > 0x7fffffff ? v | 0 : v;
    }
    varlong() {
      let sh = 0, b;
      do { b = this.u8(); sh += 7; if (sh > 70) throw new Error('varlong too long'); } while (b & 0x80);
    }
    uuid() {
      const hex = (n) => n.toString(16).padStart(16, '0');
      const a = this.dv.getBigUint64(this.pos); this.pos += 8;
      const b = this.dv.getBigUint64(this.pos); this.pos += 8;
      const s = hex(a) + hex(b);
      return s.slice(0, 8) + '-' + s.slice(8, 12) + '-' + s.slice(12, 16) + '-' + s.slice(16, 20) + '-' + s.slice(20);
    }
    string(max = 32767) {
      const len = this.varint();
      if (len < 0 || len > max * 4) throw new Error('string too long');
      const s = new TextDecoder().decode(this.b.subarray(this.pos, this.pos + len));
      this.pos += len;
      return s;
    }
    skip(n) { this.pos += n; }
    angle() { return this.i8() * 360 / 256; }
  }

  /* ════════ Timeline decoding ════════ */
  // Filled in from protocol-1.21.11.md (decompiled 1.21.11 / protocol 774).
  // SPEC is defined at the bottom of this file for easy auditing.

  function decodeTimeline(tmcpr, spec, selfUuid) {
    const entities = new Map(); // id -> {uuid, type, frames:[{t,x,y,z,yaw}], name}
    const swings = [];          // {t, id}
    const names = new Map();    // uuid -> username
    let selfId = null;          // fallback only — ReplayMod stores ~realId in the login packet
    let phase = 'LOGIN';
    let duration = 0;

    const dv = new DataView(tmcpr.buffer, tmcpr.byteOffset, tmcpr.byteLength);
    let off = 0;

    const ent = (id) => {
      let e = entities.get(id);
      if (!e) { e = { uuid: null, type: null, frames: [], name: null }; entities.set(id, e); }
      return e;
    };
    const pushFrame = (id, t, x, y, z, yaw) => {
      const e = ent(id);
      const last = e.frames[e.frames.length - 1];
      if (last && last.t === t) { last.x = x; last.y = y; last.z = z; if (yaw != null) last.yaw = yaw; return; }
      e.frames.push({ t, x, y, z, yaw: yaw != null ? yaw : (last ? last.yaw : 0) });
    };
    const lastPos = (id) => {
      const e = entities.get(id);
      return e && e.frames.length ? e.frames[e.frames.length - 1] : null;
    };

    const handlePlay = (r, id, t) => {
      switch (id) {
        case spec.play.bundleDelimiter:
          return; // marker only, packets inside arrive as normal frames
        case spec.play.login: {
          // ReplayMod writes the recorder's entity id bitwise-NOT'd into the
          // saved login packet; the real entity arrives via add_entity.
          selfId = ~r.i32();
          return;
        }
        case spec.play.addEntity: {
          const eid = r.varint();
          const uuid = r.uuid();
          const type = r.varint();
          const x = r.f64(), y = r.f64(), z = r.f64();
          skipLpVec3(r); /* initial velocity — variable length, precedes rotations */
          r.angle(); /* xRot (pitch) */
          const yaw = r.angle(); /* yRot */
          const headYaw = r.angle(); /* yHeadRot — the aim direction for players */
          const e = ent(eid);
          e.uuid = uuid;
          e.type = type;
          e.removedAt = null;
          pushFrame(eid, t, x, y, z, type === spec.playerTypeId ? headYaw : yaw);
          return;
        }
        case spec.play.entityPositionSync: {
          const eid = r.varint();
          const x = r.f64(), y = r.f64(), z = r.f64();
          r.f64(); r.f64(); r.f64(); /* velocity */
          const yaw = r.f32();
          r.f32(); /* pitch */
          pushFrame(eid, t, x, y, z, yaw);
          return;
        }
        case spec.play.moveEntityPos: {
          const eid = r.varint();
          const p = lastPos(eid);
          const dx = r.i16() / 4096, dy = r.i16() / 4096, dz = r.i16() / 4096;
          if (p) pushFrame(eid, t, p.x + dx, p.y + dy, p.z + dz, null);
          return;
        }
        case spec.play.moveEntityPosRot: {
          const eid = r.varint();
          const p = lastPos(eid);
          const dx = r.i16() / 4096, dy = r.i16() / 4096, dz = r.i16() / 4096;
          const yaw = r.angle();
          if (p) pushFrame(eid, t, p.x + dx, p.y + dy, p.z + dz, yaw);
          return;
        }
        case spec.play.moveEntityRot: {
          const eid = r.varint();
          const yaw = r.angle();
          const p = lastPos(eid);
          if (p) pushFrame(eid, t, p.x, p.y, p.z, yaw);
          return;
        }
        case spec.play.teleportEntity: {
          const eid = r.varint();
          let x = r.f64(), y = r.f64(), z = r.f64();
          r.f64(); r.f64(); r.f64(); /* deltaMovement */
          let yaw = r.f32();
          r.f32(); /* pitch */
          const relatives = r.i32();
          const p = lastPos(eid);
          if (p) {
            if (relatives & 0x01) x += p.x;
            if (relatives & 0x02) y += p.y;
            if (relatives & 0x04) z += p.z;
            if (relatives & 0x08) yaw += p.yaw;
          }
          pushFrame(eid, t, x, y, z, yaw);
          return;
        }
        case spec.play.rotateHead: {
          const eid = r.varint();
          const yaw = r.angle();
          const p = lastPos(eid);
          if (p) pushFrame(eid, t, p.x, p.y, p.z, yaw);
          return;
        }
        case spec.play.removeEntities: {
          const n = r.varint();
          for (let i = 0; i < n; i++) {
            const eid = r.varint();
            const e = entities.get(eid);
            if (e) e.removedAt = t;
          }
          return;
        }
        case spec.play.animate: {
          const eid = r.varint();
          const action = r.u8();
          if (action === 0 || action === 3) swings.push({ t, id: eid });
          return;
        }
        case spec.play.playerInfoUpdate: {
          decodePlayerInfo(r, names);
          return;
        }
        case spec.play.respawn:
          // Dimension change: existing entity ids become stale.
          for (const e of entities.values()) if (e.removedAt == null) e.removedAt = t;
          return;
        default:
          return; // everything else is irrelevant to the tactical view
      }
    };

    while (off + 8 <= tmcpr.length) {
      const t = dv.getInt32(off);
      const len = dv.getInt32(off + 4);
      off += 8;
      if (len <= 0 || off + len > tmcpr.length) break;
      duration = t;
      const r = new Reader(tmcpr, off, off + len);
      off += len;
      let pid;
      try { pid = r.varint(); } catch { continue; }
      try {
        if (phase === 'LOGIN') {
          if (pid === spec.login.loginFinished) phase = 'CONFIGURATION';
        } else if (phase === 'CONFIGURATION') {
          if (pid === spec.config.finish) phase = 'PLAY';
        } else if (pid === spec.play.startConfiguration) {
          phase = 'CONFIGURATION'; // server switch mid-recording
        } else {
          handlePlay(r, pid, t);
        }
      } catch {
        // A single malformed/unexpected packet must not kill the whole replay.
      }
    }

    // Attach names by uuid, and mark the recorder's own entities (uuid match
    // against the verified uploader is authoritative; ~login id is fallback).
    for (const [id, e] of entities) {
      if (e.uuid && names.has(e.uuid)) e.name = names.get(e.uuid);
      e.isSelf = selfUuid ? e.uuid === selfUuid : id === selfId;
    }
    return { entities, swings, names, selfId, duration };
  }

  // player_info_update: 1-byte action bitset (LSB = enum ordinal 0), then per
  // entry the present actions' payloads in ordinal order. Fully walkable —
  // only UPDATE_DISPLAY_NAME can contain NBT, which we skip structurally.
  function decodePlayerInfo(r, names) {
    const actions = r.u8();
    const n = r.varint();
    for (let i = 0; i < n; i++) {
      const uuid = r.uuid();
      if (actions & 0x01) { // ADD_PLAYER: name + properties
        const name = r.string(16);
        names.set(uuid, name);
        const props = r.varint();
        for (let p = 0; p < props; p++) {
          r.string(64);
          r.string(32767);
          if (r.bool()) r.string(1024);
        }
      }
      if (actions & 0x02) { // INITIALIZE_CHAT: nullable session
        if (r.bool()) {
          r.uuid();
          r.i64();
          r.skip(r.varint()); // public key
          r.skip(r.varint()); // key signature
        }
      }
      if (actions & 0x04) r.varint();        // UPDATE_GAME_MODE
      if (actions & 0x08) r.bool();          // UPDATE_LISTED
      if (actions & 0x10) r.varint();        // UPDATE_LATENCY
      if (actions & 0x20) {                  // UPDATE_DISPLAY_NAME: nullable NBT
        if (r.bool()) skipNbt(r);
      }
      if (actions & 0x40) r.varint();        // UPDATE_LIST_ORDER
      if (actions & 0x80) r.bool();          // UPDATE_HAT
    }
  }

  // Network NBT: u8 tag type, then an UNNAMED root payload.
  function skipNbt(r) {
    const t = r.u8();
    if (t !== 0) skipNbtPayload(r, t);
  }
  function skipNbtPayload(r, t) {
    switch (t) {
      case 1: r.skip(1); return;
      case 2: r.skip(2); return;
      case 3: case 5: r.skip(4); return;
      case 4: case 6: r.skip(8); return;
      case 7: r.skip(r.i32()); return;
      case 8: r.skip(r.u16()); return;
      case 9: {
        const et = r.u8();
        const n = r.i32();
        for (let i = 0; i < n; i++) skipNbtPayload(r, et);
        return;
      }
      case 10:
        for (;;) {
          const t2 = r.u8();
          if (t2 === 0) return;
          r.skip(r.u16()); // name
          skipNbtPayload(r, t2);
        }
      case 11: r.skip(r.i32() * 4); return;
      case 12: r.skip(r.i32() * 8); return;
      default: throw new Error('bad nbt tag ' + t);
    }
  }

  // LpVec3 (1.21.x compact velocity): 0x00 = zero vector, else 6 bytes plus an
  // extra varint when the continuation bit (0x04 of the first byte) is set.
  function skipLpVec3(r) {
    const b0 = r.u8();
    if (b0 === 0) return;
    r.skip(5);
    if (b0 & 4) r.varint();
  }

  /* ════════ Playback + rendering ════════ */

  function mount(container, url, meta) {
    container.replaceChildren();
    const wrap = el('div', 'rvv');
    const canvas = el('canvas', 'rvv-canvas');
    const hud = el('div', 'rvv-hud');
    const status = el('div', 'rvv-status');
    status.textContent = 'Downloading replay…';
    const controls = el('div', 'rvv-controls');
    const playBtn = el('button', 'rvv-btn');
    playBtn.textContent = '▶';
    const timeLabel = el('span', 'rvv-time');
    const bar = el('div', 'rvv-bar');
    const barFill = el('div', 'rvv-bar-fill');
    bar.append(barFill);
    const speedBtn = el('button', 'rvv-btn');
    speedBtn.textContent = '1×';
    const fitBtn = el('button', 'rvv-btn rvv-fit');
    fitBtn.textContent = 'follow';
    controls.append(playBtn, bar, timeLabel, speedBtn, fitBtn);
    wrap.append(canvas, hud, status, controls);
    container.append(wrap);

    const state = {
      timeline: null,
      t: 0,
      playing: false,
      speed: 1,
      follow: true,
      zoom: 6, // px per block
      lastFrame: 0,
      heads: new Map(),
      raf: 0,
    };

    const ctx = canvas.getContext('2d');

    (async () => {
      try {
        const bytes = await fetchBytes(url, (p) => {
          status.textContent = 'Downloading replay… ' + Math.round(p * 100) + '%';
        });
        status.textContent = 'Decoding packets…';
        await new Promise((res) => setTimeout(res, 30));
        const tmcpr = await zipEntry(bytes, 'recording.tmcpr');
        const timeline = decodeTimeline(tmcpr, SPEC, meta && meta.uploaderUuid ? String(meta.uploaderUuid).toLowerCase() : null);
        if (!timeline.entities.size) {
          throw new Error('No entity data found in this replay');
        }
        state.timeline = timeline;
        state.duration = Math.max(timeline.duration, meta && meta.durationMs || 0);
        status.remove();
        state.playing = true;
        playBtn.textContent = '❚❚';
        loop(performance.now());
      } catch (err) {
        status.textContent = 'Could not play this replay in the browser: ' + err.message;
        status.classList.add('rvv-error');
      }
    })();

    playBtn.addEventListener('click', () => {
      state.playing = !state.playing;
      playBtn.textContent = state.playing ? '❚❚' : '▶';
      if (state.playing && state.t >= state.duration) state.t = 0;
    });
    speedBtn.addEventListener('click', () => {
      const speeds = [1, 2, 4, 0.5];
      state.speed = speeds[(speeds.indexOf(state.speed) + 1) % speeds.length];
      speedBtn.textContent = state.speed + '×';
    });
    fitBtn.addEventListener('click', () => {
      state.follow = !state.follow;
      fitBtn.textContent = state.follow ? 'follow' : 'fit all';
    });
    bar.addEventListener('pointerdown', (e) => {
      const seek = (ev) => {
        const rect = bar.getBoundingClientRect();
        state.t = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)) * state.duration;
      };
      seek(e);
      const move = (ev) => seek(ev);
      const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      state.zoom = Math.max(1.5, Math.min(24, state.zoom * (e.deltaY < 0 ? 1.15 : 0.87)));
    }, { passive: false });

    function posAt(e, t) {
      const f = e.frames;
      if (!f.length || t < f[0].t - 1000) return null;
      if (e.removedAt != null && t > e.removedAt + 500) return null;
      let lo = 0, hi = f.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (f[mid].t <= t) lo = mid; else hi = mid - 1;
      }
      const a = f[lo];
      const b = f[lo + 1];
      if (!b || b.t === a.t || t <= a.t) return a;
      const k = Math.min(1, (t - a.t) / (b.t - a.t));
      let dy = b.yaw - a.yaw;
      if (dy > 180) dy -= 360;
      if (dy < -180) dy += 360;
      return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, z: a.z + (b.z - a.z) * k, yaw: a.yaw + dy * k, t };
    }

    function headImg(uuid) {
      if (!uuid) return null;
      let h = state.heads.get(uuid);
      if (h === undefined) {
        h = null;
        state.heads.set(uuid, null);
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => state.heads.set(uuid, img);
        img.src = 'https://crafthead.net/helm/' + uuid + '/16';
      }
      return h;
    }

    function loop(now) {
      const dt = Math.min(100, now - (state.lastFrame || now));
      state.lastFrame = now;
      if (state.playing && state.timeline) {
        state.t += dt * state.speed;
        if (state.t >= state.duration) {
          state.t = state.duration;
          state.playing = false;
          playBtn.textContent = '▶';
        }
      }
      draw();
      state.raf = requestAnimationFrame(loop);
    }

    function draw() {
      const dpr = window.devicePixelRatio || 1;
      const w = wrap.clientWidth, h = Math.max(320, Math.round(wrap.clientWidth * 0.56));
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
        canvas.style.height = h + 'px';
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = '#0b0e12';
      ctx.fillRect(0, 0, w, h);
      const tl = state.timeline;
      if (!tl) return;

      const t = state.t;
      const live = [];
      for (const [id, e] of tl.entities) {
        const p = posAt(e, t);
        if (p) live.push({ id, e, p });
      }
      if (!live.length) return;

      let cx, cz, scale = state.zoom;
      const selfLive = live.find((l) => l.e.isSelf);
      if (state.follow && selfLive) {
        cx = selfLive.p.x; cz = selfLive.p.z;
      } else {
        let minX = 1e9, maxX = -1e9, minZ = 1e9, maxZ = -1e9;
        for (const l of live) {
          minX = Math.min(minX, l.p.x); maxX = Math.max(maxX, l.p.x);
          minZ = Math.min(minZ, l.p.z); maxZ = Math.max(maxZ, l.p.z);
        }
        cx = (minX + maxX) / 2; cz = (minZ + maxZ) / 2;
        const span = Math.max(maxX - minX, maxZ - minZ, 8);
        scale = Math.min(state.zoom, (Math.min(w, h) - 80) / span);
      }
      const sx = (x) => w / 2 + (x - cx) * scale;
      const sy = (z) => h / 2 + (z - cz) * scale;

      // chunk grid
      ctx.strokeStyle = 'rgba(255,255,255,0.05)';
      ctx.lineWidth = 1;
      const step = 16 * scale;
      if (step > 12) {
        const ox = sx(Math.floor(cx / 16) * 16) % step;
        const oz = sy(Math.floor(cz / 16) * 16) % step;
        ctx.beginPath();
        for (let x = ox; x < w; x += step) { ctx.moveTo(x, 0); ctx.lineTo(x, h); }
        for (let z = oz; z < h; z += step) { ctx.moveTo(0, z); ctx.lineTo(w, z); }
        ctx.stroke();
      }

      // swing flashes (300ms expanding ring)
      for (const s of tl.swings) {
        if (s.t <= t && t - s.t < 300) {
          const e = tl.entities.get(s.id);
          const p = e && posAt(e, t);
          if (p) {
            const k = (t - s.t) / 300;
            ctx.strokeStyle = 'rgba(255,70,85,' + (1 - k) + ')';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(sx(p.x), sy(p.z), 6 + k * 14, 0, Math.PI * 2);
            ctx.stroke();
          }
        }
      }

      for (const { id, e, p } of live) {
        const isPlayer = e.type === SPEC.playerTypeId;
        if (!isPlayer && !e.name) {
          // non-player entity: faint dot
          ctx.fillStyle = 'rgba(255,255,255,0.18)';
          ctx.beginPath();
          ctx.arc(sx(p.x), sy(p.z), 2, 0, Math.PI * 2);
          ctx.fill();
          continue;
        }
        const X = sx(p.x), Z = sy(p.z);
        // trail
        const e2 = e.frames;
        ctx.strokeStyle = e.isSelf ? 'rgba(85,255,255,0.35)' : 'rgba(255,255,255,0.22)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        let started = false;
        for (let ti = t - 4000; ti < t; ti += 120) {
          const q = posAt(e, ti);
          if (!q) continue;
          if (!started) { ctx.moveTo(sx(q.x), sy(q.z)); started = true; }
          else ctx.lineTo(sx(q.x), sy(q.z));
        }
        if (started) ctx.lineTo(X, Z);
        ctx.stroke();
        // view direction
        const yawRad = (p.yaw + 90) * Math.PI / 180;
        ctx.strokeStyle = e.isSelf ? '#55ffff' : '#ffffff';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(X, Z);
        ctx.lineTo(X + Math.cos(yawRad) * 12, Z + Math.sin(yawRad) * 12);
        ctx.stroke();
        // head
        const img = headImg(e.uuid);
        if (img) {
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(img, X - 8, Z - 8, 16, 16);
        } else {
          ctx.fillStyle = e.isSelf ? '#55ffff' : '#ff4655';
          ctx.beginPath();
          ctx.arc(X, Z, 5, 0, Math.PI * 2);
          ctx.fill();
        }
        // label
        const label = e.name || (e.isSelf ? 'you' : null);
        if (label) {
          ctx.font = '11px ui-monospace, monospace';
          ctx.textAlign = 'center';
          ctx.fillStyle = 'rgba(0,0,0,0.55)';
          const tw = ctx.measureText(label).width;
          ctx.fillRect(X - tw / 2 - 3, Z - 24, tw + 6, 13);
          ctx.fillStyle = '#fff';
          ctx.fillText(label, X, Z - 14);
        }
      }

      barFill.style.width = (state.duration ? (state.t / state.duration) * 100 : 0) + '%';
      timeLabel.textContent = fmtT(state.t) + ' / ' + fmtT(state.duration);
    }

    return () => cancelAnimationFrame(state.raf);
  }

  function fmtT(ms) {
    const s = Math.floor(ms / 1000);
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  function el(tag, cls) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    return n;
  }

  /* ════════ Protocol 774 (Minecraft 1.21.11) ════════
   * Every constant extracted from the decompiled 1.21.11 client
   * (GameProtocols registration order / EntityType registration order);
   * see protocol-1.21.11.md for the audited tables. */
  const SPEC = {
    protocolVersion: 774,
    login: { loginFinished: 2 },
    config: { finish: 3 },
    playerTypeId: 155,
    play: {
      bundleDelimiter: 0,
      addEntity: 1,
      animate: 2,
      entityPositionSync: 35,
      login: 48,
      moveEntityPos: 51,
      moveEntityPosRot: 52,
      moveEntityRot: 54,
      playerInfoUpdate: 68,
      removeEntities: 75,
      respawn: 80,
      rotateHead: 81,
      startConfiguration: 116,
      teleportEntity: 123,
    },
  };

  window.RVViewer = { mount, decodeTimeline, zipEntry, SPEC };
})();
