/*
 * pd-boot.js -- Perfect Dark PC port (WebAssembly) loader for Khan Academy.
 *
 * The KA page opens an about:blank window and loads this file from jsDelivr.
 * It then:
 *   1. asks the player for THEIR OWN Perfect Dark ROM (US, .z64/.v64/.n64).
 *      The ROM never leaves their computer and is never uploaded anywhere.
 *   2. keeps the ROM in this browser (IndexedDB), so next time it starts
 *      straight away.
 *   3. loads the engine (pd.js + pd-wasm.js) and starts the game. In-game
 *      saves (eeprom.bin) and settings (pd.ini) are kept in IndexedDB too.
 *
 * Khan Academy blocks fetch() to other sites but allows <script src> from
 * cdn.jsdelivr.net, so the engine's .wasm arrives inside pd-wasm.js as
 * zlib + Base64 and is unpacked here.
 *
 * Optional settings (set before this script loads):
 *   window.PD_BASE  = folder URL holding this file, pd.js and pd-wasm.js
 *                     (default: this script's own folder)
 *   window.PD_TITLE = title shown on the start screen
 */
(function () {
  "use strict";

  var BASE = window.PD_BASE ||
    (document.currentScript ? document.currentScript.src.replace(/[^\/]*$/, "") : "./");
  if (!/\/$/.test(BASE)) BASE += "/";
  var TITLE = window.PD_TITLE || "Perfect Dark";
  var ROM_KEY = "pd-rom-v1";
  var SAVE_FILES = ["eeprom.bin", "pd.ini"];

  // ------------------------------------------------------------------ page
  document.title = TITLE;
  var css = [
    "html,body{margin:0;height:100%;background:#000;color:#ddd;font-family:system-ui,sans-serif;overflow:hidden}",
    "#pd-wrap{position:absolute;inset:0;display:flex;align-items:center;justify-content:center}",
    /* SDL reads the canvas's CSS size when the game window is created, so it
       needs a real box (not just max-width/aspect-ratio). */
    "#canvas{display:block;width:min(100vw,133.333vh);height:min(75vw,100vh);background:#000;outline:none}",
    "#pd-menu{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;",
    "  background:#06080b;text-align:center}",
    "#pd-menu h1{margin:0 0 .3em;font-size:min(9vw,64px);letter-spacing:.08em;color:#4da3ff;text-shadow:0 6px 20px #000}",
    "#pd-menu .box{max-width:560px;padding:0 20px}",
    "#pd-status{min-height:1.4em;margin:.8em 0;color:#a6afb8;font-size:15px}",
    "#pd-play{font-size:22px;padding:.45em 1.8em;border:0;border-radius:10px;font-weight:700;background:#4da3ff;color:#111;cursor:pointer}",
    "#pd-play:disabled{background:#555;color:#999;cursor:default}",
    "#pd-pick{display:inline-block;margin:.6em 0;padding:.5em 1em;border:1px dashed #4da3ff;border-radius:8px;cursor:pointer;color:#4da3ff;font-size:15px}",
    "#pd-pick input{display:none}",
    "#pd-anyway{display:none;margin-left:.5em;background:#4da3ff;color:#111;border:0;border-radius:6px;padding:.3em .8em;cursor:pointer}",
    "#pd-menu .small{font-size:12px;color:#7d848a;margin-top:1.2em;line-height:1.6}",
    "#pd-menu kbd{background:#222;border:1px solid #444;border-radius:4px;padding:0 4px;font-size:11px}",
    "#pd-err{display:none;position:absolute;left:0;right:0;bottom:0;max-height:40%;overflow:auto;margin:0;padding:10px;",
    "  background:rgba(10,28,52,.95);color:#cfe4ff;font:12px/1.4 ui-monospace,monospace;white-space:pre-wrap}"
  ].join("\n");
  var style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);

  document.body.innerHTML =
    '<div id="pd-wrap"><canvas id="canvas" tabindex="0"></canvas></div>' +
    '<div id="pd-menu"><div class="box">' +
    '<h1></h1>' +
    '<label id="pd-pick">Choose your Perfect Dark ROM (.z64)<input type="file" id="pd-rom" accept=".z64,.v64,.n64,.rom,.bin"></label>' +
    '<button id="pd-anyway">Try it anyway</button>' +
    '<div id="pd-status">Loading…</div>' +
    '<button id="pd-play" disabled>&#9654; Play</button>' +
    '<div class="small">Your ROM stays on this computer &mdash; it is never uploaded. ' +
    'You only pick it once; it is remembered in this browser.<br>' +
    '<kbd>Enter</kbd> select &nbsp; <kbd>&uarr;</kbd><kbd>&darr;</kbd> menus &nbsp; <kbd>Tab</kbd> pause &nbsp; ' +
    '<kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> move &nbsp; mouse aim &nbsp; left click fire &nbsp; ' +
    '<kbd>E</kbd> action &nbsp; <kbd>R</kbd> reload &nbsp; hold <kbd>Shift</kbd> crouch &nbsp; hold <kbd>C</kbd> half-crouch &nbsp; click the game to lock the mouse</div>' +
    '</div></div>' +
    '<pre id="pd-err"></pre>';
  document.querySelector("#pd-menu h1").textContent = TITLE;

  function $(id) { return document.getElementById(id); }
  function setStatus(t) { $("pd-status").textContent = t; }
  function showError(t) {
    var e = $("pd-err");
    e.style.display = "block";
    e.textContent += t + "\n";
    console.error(t);
  }
  window.addEventListener("error", function (e) {
    var msg = e.error && e.error.stack || e.message || "";
    if (/pointer lock/i.test(msg)) return;      // harmless
    showError("Error: " + msg);
  });
  window.addEventListener("unhandledrejection", function (e) {
    var msg = String(e.reason && e.reason.stack || e.reason);
    if (/pointer lock/i.test(msg)) return;
    showError("Error: " + msg);
  });
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src;
      s.onload = resolve;
      s.onerror = function () { reject(new Error("could not load " + src)); };
      document.body.appendChild(s);
    });
  }
  function b64ToBytes(b64) {
    var bin = atob(b64), n = bin.length, out = new Uint8Array(n);
    for (var i = 0; i < n; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function inflate(bytes) {
    var ds = new DecompressionStream("deflate");
    var w = ds.writable.getWriter();
    w.write(bytes); w.close();
    return new Response(ds.readable).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }

  // ------------------------------------------------------------- IndexedDB
  // Optional: if the browser blocks storage here, everything still works,
  // the player just has to pick the ROM every time.
  var dbp = new Promise(function (resolve) {
    try {
      var r = indexedDB.open("pd-web", 1);
      r.onupgradeneeded = function () { r.result.createObjectStore("kv"); };
      r.onsuccess = function () { resolve(r.result); };
      r.onerror = function () { resolve(null); };
    } catch (e) { resolve(null); }
  });
  function idbGet(key) {
    return dbp.then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        try {
          var q = db.transaction("kv").objectStore("kv").get(key);
          q.onsuccess = function () { resolve(q.result || null); };
          q.onerror = function () { resolve(null); };
        } catch (e) { resolve(null); }
      });
    });
  }
  function idbPut(key, value) {
    return dbp.then(function (db) {
      if (!db) return false;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction("kv", "readwrite");
          tx.objectStore("kv").put(value, key);
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { resolve(false); };
        } catch (e) { resolve(false); }
      });
    });
  }

  // ---------------------------------------------------------------- engine
  // Start downloading/compiling the engine right away; it waits for Play.
  var engineReady = new Promise(function (resolve, reject) {
    loadScript(BASE + "pd-wasm.js").then(function () {
      var z = window.PD_WASM_Z;
      window.PD_WASM_Z = null;
      return inflate(b64ToBytes(z));
    }).then(function (wasm) {
      window.Module = {
        canvas: $("canvas"),
        wasmBinary: wasm,                      // no fetch() needed
        locateFile: function (p) { return BASE + p; },
        print: function (t) { console.log(t); },
        printErr: function (t) { console.warn(t); },
        onRuntimeInitialized: function () { resolve(window.Module); },
        onAbort: function (w) { reject(new Error("engine aborted: " + w)); }
      };
      return loadScript(BASE + "pd.js");
    }).catch(reject);
  });
  engineReady.catch(function (e) { showError(String(e && e.stack || e)); setStatus("The game engine failed to load."); });

  // ------------------------------------------------------------------- ROM
  function toZ64(u8) {
    var a = u8[0], b = u8[1], c = u8[2], d = u8[3], i;
    if (a === 0x80 && b === 0x37) return u8;                       // .z64 (big-endian)
    var out = new Uint8Array(u8.length);
    if (a === 0x37 && b === 0x80) {                                // .v64 (16-bit swapped)
      for (i = 0; i + 1 < u8.length; i += 2) { out[i] = u8[i + 1]; out[i + 1] = u8[i]; }
      return out;
    }
    if (a === 0x40 && b === 0x12 && c === 0x37 && d === 0x80) {    // .n64 (little-endian)
      for (i = 0; i + 3 < u8.length; i += 4) {
        out[i] = u8[i + 3]; out[i + 1] = u8[i + 2]; out[i + 2] = u8[i + 1]; out[i + 3] = u8[i];
      }
      return out;
    }
    return null;
  }
  // Game code at 0x3B in the header: "NPD" + region letter ("E" = USA).
  function romCode(rom) {
    return String.fromCharCode(rom[0x3b], rom[0x3c], rom[0x3d], rom[0x3e]);
  }

  // ------------------------------------------------------------------ flow
  var rom = null;
  var pendingRom = null;

  function ready() {
    $("pd-play").disabled = false;
    $("pd-pick").firstChild.textContent = "Use a different ROM";
    setStatus("Ready!");
  }

  async function useRom(r) {
    $("pd-anyway").style.display = "none";
    rom = r;
    setStatus("Saving in this browser…");
    await idbPut(ROM_KEY, r);
    ready();
  }

  $("pd-rom").addEventListener("change", async function () {
    var f = this.files && this.files[0];
    if (!f) return;
    if (/\.(zip|7z|rar)$/i.test(f.name)) { setStatus("Unzip the ROM first, then pick the .z64 file."); return; }
    setStatus("Reading " + f.name + "…");
    var r = toZ64(new Uint8Array(await f.arrayBuffer()));
    if (!r) { setStatus("That file doesn't look like an N64 ROM."); return; }
    var code = romCode(r);
    if (code !== "NPDE") {
      pendingRom = r;
      setStatus(code.slice(0, 3) === "NPD"
        ? "This port is built for the US version of Perfect Dark; other regions may not work."
        : "This doesn't look like a Perfect Dark ROM.");
      $("pd-anyway").style.display = "inline-block";
      return;
    }
    useRom(r);
  });
  $("pd-anyway").addEventListener("click", function () { if (pendingRom) useRom(pendingRom); });

  // Copy saves out of the game's file system into IndexedDB when they change.
  function watchSaves(FS) {
    var last = {};
    async function check() {
      for (var i = 0; i < SAVE_FILES.length; i++) {
        var name = SAVE_FILES[i], path = "/" + name, st;
        try { st = FS.stat(path); } catch (e) { continue; }
        var stamp = st.mtime + ":" + st.size;
        if (last[name] === stamp) continue;
        last[name] = stamp;
        await idbPut("save:" + name, FS.readFile(path));
      }
    }
    setInterval(check, 3000);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("pagehide", check);
  }

  // Changes to the engine's default controls:
  //  - Crouch is on Shift instead of Ctrl (Ctrl+W closes the browser tab!).
  //    Half-crouch, which used to be Shift, moves to C.
  //  - You crouch only while the key is held (the engine's default is toggle).
  //    CrouchMode: 0 = hold, 1 = analog, 2 = toggle, 3 = toggle + analog.
  // Only default values are replaced, so other choices by the player are kept.
  var SETTING_CHANGES = [
    { section: "Input.Player1.Binds", key: "CK_2000", from: "LEFT_CTRL", to: "LEFT_SHIFT" },
    { section: "Input.Player1.Binds", key: "CK_4000", from: "LEFT_SHIFT", to: "C" },
    { section: "Game.Player1", key: "CrouchMode", from: "3", to: "0" }
  ];
  function changeSetting(lines, c) {
    var start = lines.indexOf("[" + c.section + "]");
    if (start < 0) { lines.push("[" + c.section + "]"); start = lines.length - 1; }
    for (var i = start + 1; i < lines.length && lines[i].charAt(0) !== "["; i++) {
      var eq = lines[i].indexOf("=");
      if (eq < 0 || lines[i].slice(0, eq).trim() !== c.key) continue;
      var value = lines[i].slice(eq + 1).trim();
      if (value === "" || value === c.from) lines[i] = c.key + "=" + c.to;
      return;
    }
    lines.splice(start + 1, 0, c.key + "=" + c.to);
  }
  function applySettingChanges(FS) {
    var ini = "";
    try { ini = FS.readFile("/pd.ini", { encoding: "utf8" }); } catch (e) {}
    var lines = ini ? ini.replace(/\r/g, "").replace(/\n+$/, "").split("\n") : [];
    SETTING_CHANGES.forEach(function (c) { changeSetting(lines, c); });
    FS.writeFile("/pd.ini", lines.join("\n") + "\n");
  }

  $("pd-play").addEventListener("click", async function () {
    $("pd-play").disabled = true;
    setStatus("Starting the engine…");
    var M;
    try { M = await engineReady; } catch (e) { return; }
    var FS = M.FS;
    try { FS.mkdir("/data"); } catch (e) {}
    FS.writeFile("/data/pd.ntsc-final.z64", rom);
    rom = null;                      // the engine has its own copy now
    for (var i = 0; i < SAVE_FILES.length; i++) {
      var s = await idbGet("save:" + SAVE_FILES[i]);
      if (s) FS.writeFile("/" + SAVE_FILES[i], s);
    }
    try { applySettingChanges(FS); } catch (e) { console.warn("setting changes failed", e); }
    FS.chdir("/");
    $("pd-menu").style.display = "none";
    $("canvas").focus();
    watchSaves(FS);
    try {
      M.callMain([]);
    } catch (e) {
      if (!(e && e.name === "ExitStatus")) showError("The game crashed:\n" + (e && e.stack || e));
    }
  });

  $("canvas").addEventListener("click", function () {
    if (document.pointerLockElement !== this && this.requestPointerLock) {
      try {
        var p = this.requestPointerLock();
        if (p && p.catch) p.catch(function () {});
      } catch (e) {}
    }
  });
  $("canvas").addEventListener("contextmenu", function (e) { e.preventDefault(); });

  // Previously picked in this browser? Then skip straight to Play.
  idbGet(ROM_KEY).then(async function (saved) {
    if (saved && saved.length) { rom = saved; ready(); return; }
    // Local testing only: window.PD_ROM_URLS = ROM pieces on your own
    // computer's test server (never point this at a public copy of the ROM).
    if (window.PD_ROM_URLS) {
      setStatus("Reading the local test ROM…");
      var bufs = [], total = 0;
      for (var i = 0; i < window.PD_ROM_URLS.length; i++) {
        var b = new Uint8Array(await (await fetch(window.PD_ROM_URLS[i])).arrayBuffer());
        bufs.push(b); total += b.length;
      }
      var all = new Uint8Array(total), o = 0;
      bufs.forEach(function (b) { all.set(b, o); o += b.length; });
      var r = toZ64(all);
      if (r) { useRom(r); return; }
    }
    setStatus("Pick your ROM to begin.");
  });
})();