(function installRawEdgeBridgeCore(root) {
  const SESSION_PREFIX = "raw-edge-tab-";

  function tabIdFrom(value) {
    if (typeof value === "number" && Number.isInteger(value)) return value;
    const text = String(value ?? "");
    const normalized = text.startsWith(SESSION_PREFIX) ? text.slice(SESSION_PREFIX.length) : text;
    const tabId = Number(normalized);
    if (!Number.isInteger(tabId) || tabId <= 0) throw new Error(`invalid Edge tab id: ${text}`);
    return tabId;
  }

  function sessionIdFor(tabId) {
    return `${SESSION_PREFIX}${tabIdFrom(tabId)}`;
  }

  const RESTRICTED_SCHEMES = new Set(["chrome:", "chrome-extension:", "edge:", "devtools:", "about:", "view-source:", "chrome-search:", "chrome-untrusted:"]);

  function isRestrictedTabUrl(rawUrl) {
    try { return RESTRICTED_SCHEMES.has(new URL(String(rawUrl ?? "")).protocol); }
    catch { return true; }
  }

  function serializableTab(tab) {
    const url = tab.url ?? tab.pendingUrl ?? "about:blank";
    const missingFields = [];
    const hasFrozen = typeof tab.frozen === "boolean";
    const hasLastAccessed = typeof tab.lastAccessed === "number" && Number.isFinite(tab.lastAccessed);
    if (!hasFrozen) missingFields.push("frozen");
    if (!hasLastAccessed) missingFields.push("lastAccessed");
    if (!tab.title) missingFields.push("title");
    return {
      id: String(tab.id),
      title: tab.title ?? "",
      url,
      active: tab.active === true,
      discarded: tab.discarded === true,
      ...(hasFrozen ? { frozen: tab.frozen } : {}),
      ...(typeof tab.pinned === "boolean" ? { pinned: tab.pinned } : {}),
      ...(typeof tab.autoDiscardable === "boolean" ? { autoDiscardable: tab.autoDiscardable } : {}),
      ...(hasLastAccessed ? { lastAccessed: tab.lastAccessed } : {}),
      restricted: isRestrictedTabUrl(url),
      missingFields,
      status: tab.status ?? "complete",
      windowId: tab.windowId,
      groupId: Number.isInteger(tab.groupId) ? tab.groupId : -1,
      favIconUrl: tab.favIconUrl ?? "",
    };
  }

  function targetInfo(tab) {
    const value = serializableTab(tab);
    return {
      targetId: value.id,
      type: "page",
      title: value.title,
      url: value.url,
      active: value.active,
      discarded: value.discarded,
      ...(typeof value.frozen === "boolean" ? { frozen: value.frozen } : {}),
      restricted: value.restricted,
      missingFields: value.missingFields,
      attached: false,
      canAccessOpener: true,
      browserContextId: "",
    };
  }

  function windowBounds(win) {
    return {
      left: win.left,
      top: win.top,
      width: win.width,
      height: win.height,
      windowState: win.state ?? "normal",
    };
  }

  const AGENT_GLOW_ID = "raw-agent-glow";
  const AGENT_GLOW_IDLE_MS = 12_000;
  const AGENT_GLOW_CSS = `
  .raw-dot-layer{
    position:fixed; inset:0; z-index:2147483647; pointer-events:none;
    opacity:0; transition:opacity .45s ease;
    font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  }
  .raw-dot-layer.raw-dot-on{opacity:1}
  .raw-dot-layer.raw-glow-out{opacity:0}
  .raw-dot-layer .raw-dot-canvas{display:block;width:100%;height:100%}
  .raw-dot-layer .raw-dot-label{
    position:absolute;left:50%;bottom:24px;transform:translateX(-50%);
    padding:7px 13px;border-radius:999px;
    background:rgba(13,15,19,.82);color:#dfe8ff;
    font:600 12px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
    letter-spacing:.04em;white-space:nowrap;
    border:1px solid rgba(140,175,255,.45);
    box-shadow:0 0 22px rgba(90,140,255,.45);
    -webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);
    animation:raw-dot-label-pulse 1.6s ease-in-out infinite;
  }
  .raw-dot-layer .raw-dot-label::before{
    content:"";display:inline-block;width:6px;height:6px;margin-right:7px;
    border-radius:50%;background:#8fb0ff;box-shadow:0 0 10px #8fb0ff;
    animation:raw-dot-label-pulse 1.6s ease-in-out infinite;vertical-align:1px;
  }
  @keyframes raw-dot-label-pulse{0%,100%{opacity:.62}50%{opacity:1}}
#raw-agent-cursor {
  position: fixed;
  left: 0;
  top: 0;
  width: 32px;
  height: 32px;
  z-index: 2147483647;
  pointer-events: none;
  will-change: transform;
}
#raw-agent-cursor .raw-cursor-arrow {
  position: absolute;
  inset: 0;
  background-image: url("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAADvElEQVR42u1WTUgrVxT+zp07P5nJv0GoGDQhr2BdtGBLkbarFjd1oVDQUgRDV82j6ObhVihddBUaIYsuLOLG4rJFBKHd2iq4qvTRLrpoNBqxSqpObube2415+OyzmPhcvffBgblz5jLffOc7dw7wEi/xooOuLqLRKAEgpRRxzrXjOLparer7JGC0Lrq7u7kQwvJ935JSWkEQMCklcrmcrtVq98cgm82SaZomgFHTNL/v6ur6x3XdxwA+AdBrmqbDOTeu7ikWi7qF6+vWvVsjnU4zznnYsqxfRkZGxNLSkp6ZmdEAfgXwGWMsyTkP9ff309WXFYtFDQDXSbQrAD86OjKCIBjM5XJvzc/PY2hoCJOTk0ilUq+Vy+Wv9/f3La31D4eHh3uJREI87wow3/cJgBuPx+E4zpNEPp9HoVAwAXyutR71fd89OzuzWvnZ2Vl08sX/daFh2ADeHxgY0Ds7O7rRaDwVxWJR9/X1NQE8AvDgutStcnTsAcuybAAf3ESgWq3qUqmkiehPAI8YY+8xxt59SkbG3rkabRGwbft/FWhFqVTSmUympcSrjDHXtm3jzh541oH0LExMTGBubo4bhvEQwJjW2g2CwI5Go+xOBIjoVg/G43Hk83mUy+W+bDb7pdY6L6Xs9X3fiUajHSvB290wPj4OALxQKDyUUppCiG8A6Fgs5p+enrbdFUxK2daGWCyG6elplMvlvkwm8wWAj5vNZlIpxTsqQbsEWhgbG8PU1BS79MMrQggeiURYpyZsG5FIBIODgwCQAOBJKbkQgtr2AOccQohb104phXq9ju3tbSwvLwPAHwBOGWPKMIz2/wWXXXAj80ajgb29Payvr+vNzU25sbFxfnx8fKG1PgHwG4CvAOwDCDzP0+fn5+0RYIwBwI3MV1dXsbKygq2traN6vb4tpfwZwAGAPQD7jLEKgAvXdYNarda+ApdHt9JaQyn1JLG7u4uFhQW9uLj4O4CfAHwL4G8iuiCiJhEJIgrC4XDD87ygUql05mbP8ywAb6TTab22tqYbjYY+OTnRo6OjKhwO/wXgUyJ6E0AvEaUsywqHQiEXgMUY4z09PXSns5hzbhBRBMB36XT6pFAoqOHhYQHgRwAfAehnjKVCoZBj2zZPJBKE5whyHIeUUrYQ4nUAH1qW9XYQBDWl1AoRPSaiI8Mw/GQy6R8cHOh7mYpN02SGYTjNZtNWSjmXnSEYY8LzvAvLsmQnBrv1VKyU0vF4XDHGAillk3MuiMh3XVekUilZqVTudTR/sfEvJMbyeGoxdHEAAAAASUVORK5CYII=");
  background-size: 32px 32px;
  background-repeat: no-repeat;
  filter: drop-shadow(0 2px 4px rgba(0, 0, 0, .45));
}
#raw-agent-cursor .raw-cursor-ring {
  position: absolute;
  left: -5px;
  top: 1px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  border: 2px solid rgba(140, 175, 255, .9);
  opacity: 0;
}
#raw-agent-cursor.raw-cursor-down .raw-cursor-ring {
  animation: raw-cursor-ping .5s ease-out;
}
@keyframes raw-cursor-ping {
  0% { transform: scale(.35); opacity: .95; }
  100% { transform: scale(2.6); opacity: 0; }
}
`;

  // Injected into the page with chrome.scripting.executeScript, so it must be
  // self-contained: no references to extension-scope helpers.
  function agentGlowShow(id, idleMs, owner) {
    const KEY = "__rawAgentDots";
    // The driving runtime may publish its identity on the page; fall back to a
    // generic label so a human still sees that the tab is being driven. The
    // isolated world cannot read page variables, so the identity travels as a
    // DOM attribute written by rawSyncOwnerAttr (MAIN world).
    const fromAttr = document.documentElement && document.documentElement.getAttribute("data-raw-owner");
    const badgeText = String(fromAttr || (window.__rawOwner && window.__rawOwner.label) || owner || "").trim() || "raw controlling";
    const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
    const prior = window[KEY];
    if (prior && prior.node && prior.node.isConnected && prior.node.id === id) {
      prior.node.dataset.owner = badgeText;
      const priorBadge = prior.node.querySelector(".raw-dot-label");
      if (priorBadge) priorBadge.textContent = badgeText;
      prior.touch();
      return;
    }

    const node = document.createElement("div");
    node.id = id;
    node.className = "raw-dot-layer";
    const canvas = document.createElement("canvas");
    canvas.className = "raw-dot-canvas";
    const badge = document.createElement("span");
    badge.className = "raw-dot-label";
    badge.textContent = badgeText;
    node.dataset.owner = badgeText;
    node.appendChild(canvas);
    node.appendChild(badge);
    (document.documentElement || document.body).appendChild(node);
    requestAnimationFrame(() => node.classList.add("raw-dot-on"));

    const isDark = typeof window.__rawForceDark === "boolean" ? window.__rawForceDark : (() => {
      const el = document.body || document.documentElement;
      const bg = getComputedStyle(el).backgroundColor || "";
      const m = /rgba?\(([^)]+)\)/.exec(bg);
      if (!m) return matchMedia("(prefers-color-scheme: dark)").matches;
      const parts = m[1].split(",").map(Number);
      const [r, g, b] = parts;
      const a = parts.length > 3 ? parts[3] : 1;
      if (!a) return matchMedia("(prefers-color-scheme: dark)").matches;
      return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
    })();

    const ctx = canvas.getContext("2d");
    const hotRGB = isDark ? [196, 214, 255] : [36, 50, 78];
    const baseAlpha = 0;
    const hotAlpha = 0.95;

    const ALPHA_STEPS = 6;
    const THRESHOLD = 0.04;

    let w = 0;
    let h = 0;
    let dpr = 1;
    let spacing = 16;
    let dots = [];
    let raf = 0;
    let idle = 0;
    let stopped = false;
    let dotR = 1.2;
    let omega = 0.1;

    const layout = () => {
      w = node.clientWidth || window.innerWidth;
      h = node.clientHeight || window.innerHeight;
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // dense field: 0.75x the previous gap
      spacing = clamp(Math.sqrt((w * h) / 3600) * 0.964, 16.5, 22);
      const cols = Math.ceil(w / spacing) + 1;
      const rows = Math.ceil(h / spacing) + 1;
      const padX = (w - (cols - 1) * spacing) / 2;
      const padY = (h - (rows - 1) * spacing) / 2;
      // one fixed dot size: the wave only changes brightness now
      dotR = Math.max(0.9, spacing * 0.055);

      // long wavelength: a few broad, slow crests instead of tight rings
      const wavelength = Math.max(240, Math.min(w, h) * 0.42);
      const travel = Math.min(w, h) * 0.17 * 0.67; // px per second (0.67x the previous pace)
      omega = (travel / wavelength) * 6.2832;
      const k = 6.2832 / wavelength;
      // the source is a circle, not a point: radius is half a period and its
      // centre sits one whole period below the middle of the screen
      const srcX = w / 2;
      const srcR = wavelength / 2;
      // the centre stays below the viewport: the visible part is only the top
      // arc of the source circle, tangent to the bottom edge
      const srcY = h + srcR;
      const rimFade = Math.max(18, wavelength * 0.05);
      let maxReach = 1;
      for (let cy2 = 0; cy2 <= h; cy2 += h / 2) {
        for (let cx2 = 0; cx2 <= w; cx2 += w / 2) {
          maxReach = Math.max(maxReach, Math.hypot(cx2 - srcX, cy2 - srcY) - srcR);
        }
      }

      dots = [];
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          const px = padX + x * spacing;
          const py = padY + y * spacing;
          const dist = Math.sqrt((px - srcX) * (px - srcX) + (py - srcY) * (py - srcY));
          const away = dist - srcR; // distance travelled from the circle rim
          const inside = away <= 0;
          const envelope = inside ? 0 : Math.pow(1 - clamp(away / maxReach, 0, 1), 0.75);
          const rim = inside ? 0 : clamp(away / rimFade, 0, 1);
          dots.push({ x: px, y: py, env: envelope * rim, phase: inside ? 0 : away * k });
        }
      }

    };

    const draw = (ts) => {
      if (stopped) return;
      const time = ts * 0.001;
      const paths = new Array(ALPHA_STEPS);
      for (let i = 0; i < ALPHA_STEPS; i++) paths[i] = new Path2D();

      for (let i = 0; i < dots.length; i++) {
        const d = dots[i];
        const s = 0.5 + 0.5 * Math.cos(d.phase - time * omega);
        // same lit band as before (support starts where s^2 used to cross the
        // threshold), but a linear ramp that saturates fast: the edges fade
        // quickly while the number of lit dots stays put
        const ramp = (s - 0.1765) * 1.7;
        const power = (ramp > 1 ? 1 : ramp < 0 ? 0 : ramp) * d.env;
        if (power <= THRESHOLD) continue;
        const step = Math.min(ALPHA_STEPS - 1, (power * ALPHA_STEPS) | 0);
        const path = paths[step];
        path.moveTo(d.x + dotR, d.y);
        path.arc(d.x, d.y, dotR, 0, 6.2832);
      }

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = "rgb(" + hotRGB[0] + "," + hotRGB[1] + "," + hotRGB[2] + ")";
      // brighter buckets sit on top so overlaps resolve toward the crest
      for (let a = 0; a < ALPHA_STEPS; a++) {
        ctx.globalAlpha = baseAlpha + (hotAlpha - baseAlpha) * ((a + 0.5) / ALPHA_STEPS);
        ctx.fill(paths[a]);
      }
      ctx.globalAlpha = 1;
      raf = requestAnimationFrame(draw);
    };

    const api = {
      node,
      touch() {
        clearTimeout(idle);
        node.classList.remove("raw-glow-out");
        idle = setTimeout(api.stop, idleMs);
      },
      stop() {
        if (stopped) return;
        stopped = true;
        clearTimeout(idle);
        cancelAnimationFrame(raf);
        window.removeEventListener("resize", layout);
        document.removeEventListener("visibilitychange", onHide);
        node.classList.add("raw-glow-out");
        setTimeout(() => node.remove(), 450);
        if (window[KEY] === api) delete window[KEY];
      },
    };

    const onHide = () => {
      if (document.hidden) cancelAnimationFrame(raf);
      else if (!stopped) {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(draw);
      }
    };

    window[KEY] = api;
    window.addEventListener("resize", layout);
    document.addEventListener("visibilitychange", onHide);

    layout();
    if (!document.hidden) raf = requestAnimationFrame(draw);
    api.touch();
  }

  // Agent pointer, in two layers:
  //   * positioning is owned by this one component, so every later mouse event
  //     continues from wherever the pointer currently sits;
  //   * motion is a short ease-out tween (quick off the mark, settling slowly)
  //     instead of a teleport, and the pointer stays on screen afterwards until
  //     the tab is detached or navigates.
  function agentCursorShow(id, x, y, down, idleMs) {
    // Injected standalone: everything it needs must live inside this function.
    // Hotspot of icons/pointer.png is (3, 9), hence the offsets below.
    const CURSOR_HOT_X = 3;
    const CURSOR_HOT_Y = 9;
    const KEY = "__rawCursorState";
    const FLOAT_RADIUS = 150; // px: idle drift never leaves this disc
    const maxIdle = typeof idleMs === "number" && idleMs > 0 ? idleMs : 12000;
    let state = window[KEY];

    // Idle drift: a continuous, organic wander inside a disc around the point
    // the pointer last rested at. Automatically pauses when the tab is hidden
    // or idle past idleMs, eliminating continuous 60fps background CPU drain.
    const FLOAT_A = FLOAT_RADIUS * 0.55;
    const FLOAT_B = FLOAT_RADIUS * 0.45; // A + B <= FLOAT_RADIUS
    const startFloat = () => {
      if (!state.node || !state.node.isConnected) return;
      if (document.hidden || state.idleStopped) return;
      if (performance.now() - state.lastActive >= state.idleMs) {
        state.idleStopped = true;
        return;
      }
      state.anchorX = state.x;
      state.anchorY = state.y;
      state.floatStart = performance.now();
      state.p1 = Math.random() * Math.PI * 2;
      state.p2 = Math.random() * Math.PI * 2;
      state.p3 = Math.random() * Math.PI * 2;
      state.p4 = Math.random() * Math.PI * 2;
      const tick = () => {
        if (!state.node || !state.node.isConnected || document.hidden) {
          state.floatRaf = 0;
          return;
        }
        const now = performance.now();
        if (now - state.lastActive >= state.idleMs) {
          state.floatRaf = 0;
          state.idleStopped = true;
          return;
        }
        const t = now - state.floatStart;
        const px = state.anchorX +
          FLOAT_A * Math.sin(t * 0.00091 + state.p1) +
          FLOAT_B * Math.sin(t * 0.00052 + state.p2);
        const py = state.anchorY +
          FLOAT_A * Math.cos(t * 0.00077 + state.p3) +
          FLOAT_B * Math.cos(t * 0.00049 + state.p4);
        let dx = px - state.anchorX;
        let dy = py - state.anchorY;
        const len = Math.hypot(dx, dy);
        if (len > FLOAT_RADIUS) {
          dx = (dx / len) * FLOAT_RADIUS;
          dy = (dy / len) * FLOAT_RADIUS;
        }
        state.x = state.anchorX + dx;
        state.y = state.anchorY + dy;
        state.node.style.transform =
          "translate3d(" + (state.x - CURSOR_HOT_X) + "px," + (state.y - CURSOR_HOT_Y) + "px,0)";
        state.floatRaf = requestAnimationFrame(tick);
      };
      state.floatRaf = requestAnimationFrame(tick);
    };

    if (!state || !state.node || !state.node.isConnected) {
      if (state && state.onVis) document.removeEventListener("visibilitychange", state.onVis);
      const node = document.createElement("div");
      node.id = id;
      node.innerHTML = '<div class="raw-cursor-arrow"></div><div class="raw-cursor-ring"></div>';
      (document.documentElement || document.body).appendChild(node);
      node.style.transform = "translate3d(" + (x - CURSOR_HOT_X) + "px," + (y - CURSOR_HOT_Y) + "px,0)";
      const onVis = () => {
        if (document.hidden) {
          if (state.floatRaf) {
            cancelAnimationFrame(state.floatRaf);
            state.floatRaf = 0;
          }
        } else if (!state.raf && !state.floatRaf && !state.idleStopped) {
          if (performance.now() - state.lastActive < state.idleMs) state.startFloat();
          else state.idleStopped = true;
        }
      };
      state = {
        node, x, y, tx: x, ty: y, fromX: x, fromY: y, start: 0, duration: 0,
        raf: 0, floatRaf: 0, anchorX: x, anchorY: y, floatStart: 0, p1: 0, p2: 0, p3: 0, p4: 0,
        lastActive: performance.now(), idleMs: maxIdle, idleStopped: false, onVis, startFloat,
      };
      document.addEventListener("visibilitychange", onVis);
      window[KEY] = state;
    } else {
      state.startFloat = startFloat;
    }

    // Agent activity wakes the cursor from idle sleep and resets the idle timer.
    state.lastActive = performance.now();
    state.idleMs = maxIdle;
    state.idleStopped = false;

    // Any real input ends the idle drift and the pointer continues from where
    // the drift left it, so there is no visible snap.
    if (state.floatRaf) {
      cancelAnimationFrame(state.floatRaf);
      state.floatRaf = 0;
      // state.x/state.y already hold the drifted position, so the glide starts
      // exactly where the pointer is on screen
    }

    state.tx = x;
    state.ty = y;

    if (down && state.node) {
      state.node.classList.remove("raw-cursor-down");
      void state.node.offsetWidth;
      state.node.classList.add("raw-cursor-down");
    }

    if (state.raf) return;
    const dist = Math.hypot(state.tx - state.x, state.ty - state.y);
    if (dist < 0.5) {
      if (!state.floatRaf) startFloat();
      return;
    }

    state.fromX = state.x;
    state.fromY = state.y;
    state.start = performance.now();
    // short moves snap quickly; long jumps take a little longer but stay under
    // 700ms so the pointer never lags behind the action it belongs to
    state.duration = Math.max(150, Math.min(700, 130 + dist * 0.9));

    const step = (now) => {
      const t = Math.min(1, (now - state.start) / state.duration);
      // ease-out cubic: almost all of the distance in the first half
      const eased = 1 - Math.pow(1 - t, 3);
      state.x = state.fromX + (state.tx - state.fromX) * eased;
      state.y = state.fromY + (state.ty - state.fromY) * eased;
      state.node.style.transform =
        "translate3d(" + (state.x - CURSOR_HOT_X) + "px," + (state.y - CURSOR_HOT_Y) + "px,0)";
      if (t < 1) {
        state.raf = requestAnimationFrame(step);
        return;
      }
      state.raf = 0;
      // a newer target may have arrived mid-flight: pick it up seamlessly
      if (Math.abs(state.tx - state.x) > 0.5 || Math.abs(state.ty - state.y) > 0.5) {
        state.fromX = state.x;
        state.fromY = state.y;
        state.start = performance.now();
        state.duration = Math.max(150, Math.min(700, 130 + Math.hypot(state.tx - state.x, state.ty - state.y) * 0.9));
        state.raf = requestAnimationFrame(step);
        return;
      }
      startFloat();
    };
    state.raf = requestAnimationFrame(step);
  }

  // MAIN world: copy the runtime identity from the page variable onto the DOM,
  // where the isolated world (and the overlay it renders) can read it.
  function rawSyncOwnerAttr() {
    try {
      const o = window.__rawOwner;
      if (o && o.label) document.documentElement.setAttribute("data-raw-owner", String(o.label));
    } catch {
      // pages without a documentElement
    }
  }

  function agentCursorHide(id) {
    const KEY = "__rawCursorState";
    const state = window[KEY];
    if (state) {
      if (state.raf) cancelAnimationFrame(state.raf);
      if (state.floatRaf) cancelAnimationFrame(state.floatRaf);
      if (state.onVis) document.removeEventListener("visibilitychange", state.onVis);
      if (window[KEY] === state) delete window[KEY];
    }
    const node = document.getElementById(id);
    if (node) node.remove();
  }

  function agentGlowHide(id) {
    const KEY = "__rawAgentDots";
    const state = window[KEY];
    if (state && state.node && state.node.id === id) { state.stop(); return; }
    const node = document.getElementById(id);
    if (!node) return;
    node.classList.add("raw-glow-out");
    setTimeout(() => node.remove(), 450);
  }

  function createBridgeExecutor(chromeApi) {
    const attachedTabs = new Set();
    const tabQueues = new Map();
    const clients = new Map();
    const tabLeases = new Map(); // tabId -> Map(clientId, lease token)
    const focusEmulation = new Map(); // latest successful explicit state on our debugger attachment
    const debuggerGenerations = new Map(); // retired commands settle before this tab can attach again
    const browserOperations = new Set(); // Includes browser APIs still pending after cancellation.
    const scopedPauses = new Map(); // pause id -> capability-controlled tab/client pause
    const tabEffects = new Map(); // retain dispatched writes until their underlying promise settles
    const navigationRevisions = new Map();
    let nextEffect = 0;
    let persistControls = null;
    let controlWrites = Promise.resolve();
    let controlPersistenceFailed = false;
    const CONTROL_OBSERVATION_TTL_MS = 60_000;
    let draftsEnabled = false;
    const drafts = root.RawDraftControl?.create({
      chromeApi,
      assertLive(c) {
        if (!draftsEnabled || !clientIsActive(c.client)) throw new Error('DRAFT_CLIENT_RELEASED');
        assertGeneration(c.generation);
        assertClientSession(c.tabId,c.client.id);
        assertControlAllowed(c.tabId,c.client.id);
      },
      trackEdit: (c, run, step) => trackTabEffect(c.tabId,c.client.id,'Raw.managedDraft.'+step,run),
      command(c, method, params, signal, cleanup = false) {
        const budget = cleanup ? 1000 : Math.max(1,Math.min(3000,Math.ceil(c.until-root.performance.now())));
        return sendDebuggerCommand(c.tabId,method,params,budget,c.generation,signal,c.client.id,cleanup,
          pending => drafts.retain(c, pending));
      },
    });

    function opaqueControlId() {
      if (!root.crypto?.randomUUID) throw new Error("HANDOFF_UNAVAILABLE: cryptographic random identifiers are unavailable");
      return root.crypto.randomUUID();
    }

    function pausesFor(tabId, clientId) {
      return [...scopedPauses.values()].filter((pause) => pause.tabId === tabId &&
        (pause.scope === "tab" || pause.clientId === clientKey(clientId)));
    }

    function handoffError(code, message) { return new Error(code + ": " + message); }

    function assertControlAllowed(tabId, clientId) {
      if (controlPersistenceFailed) throw handoffError("HANDOFF_RECOVERY_REQUIRED", "paused-control storage could not be confirmed; repair extension storage before reconnecting");
      if (pausesFor(tabId, clientId).length) throw handoffError("CONTROL_PAUSED", "this tab/client is paused for manual work; observe its state and explicitly resume with the pause token");
    }

    function assertAllControlsAllowed(clientId) {
      assertControlAllowed(undefined, clientId); // Also fence malformed stored controls.
      for (const pause of scopedPauses.values()) assertControlAllowed(pause.tabId, clientId);
    }

    // Arbitrary evaluation is mutating unless CDP itself rejects side effects.
    // A method-name heuristic cannot prove a caller's expression read-only.
    function readonlyCommand(method, params = {}) {
      if ((method === "Runtime.evaluate" || method === "Runtime.callFunctionOn") && params.throwOnSideEffect === true) return true;
      if (/^(?:DOM\.(?:get|query|describe|resolve|requestNode|collectClass)|Accessibility\.(?:get|query)|Network\.(?:get|enable|disable)|Page\.(?:get|captureScreenshot|printToPDF|enable|disable)|Runtime\.(?:enable|disable|getProperties)|Performance\.(?:get|enable|disable)|DOMSnapshot\.captureSnapshot)/.test(method)) return true;
      return ["Log.enable", "Log.disable", "Inspector.enable", "Inspector.disable", "DOM.enable", "DOM.disable"].includes(method);
    }

    function activeEffects(tabId, clientId, scope = "tab") {
      return [...tabEffects.values()].filter((effect) => (effect.tabId === tabId || effect.allTabs) &&
        (scope === "tab" || effect.clientId === clientKey(clientId)))
        .map(({ id, method, dispatchedAt }) => ({ id, method, dispatchedAt }));
    }

    function trackTabEffect(tabId, clientId, method, action, allTabs = false) {
      const id = ++nextEffect;
      tabEffects.set(id, { id, tabId, allTabs, clientId: clientKey(clientId), method, dispatchedAt: Date.now() });
      let pending;
      try { pending = Promise.resolve(action()); } catch (error) { pending = Promise.reject(error); }
      pending.then(() => tabEffects.delete(id), () => tabEffects.delete(id));
      return pending;
    }

    function exportedControls() {
      return [...scopedPauses.values()].filter((pause) => pause.scope === "tab").map((pause) => ({
        id: pause.id, tabId: pause.tabId, token: pause.token, scope: pause.scope, clientId: pause.clientId,
        reason: pause.reason, createdAt: pause.createdAt, pendingAtPause: pause.pendingAtPause,
      }));
    }

    async function saveControls() {
      if (!persistControls) return false;
      const records = exportedControls();
      const operation = controlWrites.catch(() => {}).then(() => persistControls(records));
      controlWrites = operation;
      try {
        await operation;
        for (const pause of scopedPauses.values()) if (records.some((record) => record.id === pause.id)) pause.persisted = true;
        return true;
      } catch {
        for (const pause of scopedPauses.values()) pause.persisted = false;
        throw handoffError("HANDOFF_STORAGE_UNCONFIRMED", "pause remains active; extension storage could not confirm its state");
      }
    }

    function controlRecord(params) {
      const tabId = tabIdFrom(params.tabId ?? params.targetId);
      if (typeof params.resumeToken !== "string" || params.resumeToken.length > 128) throw handoffError("HANDOFF_TOKEN_REQUIRED", "a valid pause resumeToken is required");
      const pause = [...scopedPauses.values()].find((record) => record.tabId === tabId && record.token === params.resumeToken);
      if (!pause) throw handoffError("HANDOFF_TOKEN_INVALID", "this token does not control a current pause on this tab");
      return pause;
    }

    function publicControlState(tabId, clientId) {
      const pauses = pausesFor(tabId, clientId);
      return { tabId: String(tabId), paused: pauses.length > 0,
        requiresObservation: pauses.length > 0,
        pauses: pauses.map((pause) => ({ pauseId: pause.id, scope: pause.scope, reason: pause.reason, createdAt: pause.createdAt,
          requiresObservation: true, pendingAtPause: pause.pendingAtPause })),
        pending: activeEffects(tabId, clientId), sideEffectUnknown: pauses.some((pause) => pause.pendingAtPause.length > 0),
        persisted: pauses.length > 0 && pauses.every((pause) => pause.persisted === true), recoveryRequired: controlPersistenceFailed };
    }

    async function observeControl(pause, client, signal) {
      const tabId = pause.tabId;
      await ensureAttached(tabId, client.id, "page", signal);
      const generation = debuggerGenerations.get(tabId);
      await sendDebuggerCommand(tabId, "Page.enable", {}, 10_000, generation, signal, client.id);
      const revision = navigationRevisions.get(tabId) ?? 0;
      const expression = "(() => ({ url: location.href, title: document.title, readyState: document.readyState, timeOrigin: performance.timeOrigin," +
        "text: (document.body?.innerText || '').slice(0,6000)," +
        "controls: Array.from(document.querySelectorAll('input,textarea,select')).slice(0,100).map(el => ({" +
        "tag: el.tagName, name: el.name || el.id || '', type: el.type || ''," +
        "value: el.type === 'password' ? '[redacted]' : String(el.value || '').slice(0,256), checked: el.checked === true })) }))()";
      const value = await sendDebuggerCommand(tabId, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: false, throwOnSideEffect: true },
        10_000, generation, signal, client.id);
      if (value?.exceptionDetails || !value?.result || typeof value.result.value !== "object" || !value.result.value) {
        throw handoffError("HANDOFF_OBSERVATION_FAILED", value?.exceptionDetails?.text ?? "the page state could not be observed");
      }
      if ((navigationRevisions.get(tabId) ?? 0) !== revision) throw handoffError("HANDOFF_STATE_CHANGED", "the page navigated while it was being observed; observe again");
      return { snapshot: value.result.value, revision };
    }
    const LEGACY_CLIENT = "legacy";

    function clientKey(value) {
      return value === undefined || value === null || value === "" ? LEGACY_CLIENT : String(value);
    }

    function clientFor(value) {
      const id = clientKey(value);
      let client = clients.get(id);
      if (!client) {
        client = { id, discover: false, autoAttach: false, downloads: false, leases: new Map() };
        clients.set(id, client);
      }
      return client;
    }

    function clientIsActive(client) {
      return clients.get(client.id) === client;
    }

    function cancellationError() {
      return new Error("REQUEST_CANCELLED: request was cancelled before completion");
    }

    function throwIfCancelled(signal) {
      if (signal?.aborted) throw cancellationError();
    }

    function waitWithSignal(promise, signal, canCancel = () => true) {
      if (!signal) return promise;
      return new Promise((resolve, reject) => {
        const aborted = () => { if (canCancel()) reject(cancellationError()); };
        signal.addEventListener("abort", aborted, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
        if (signal.aborted) aborted();
      });
    }

    async function browserRead(signal, action) {
      throwIfCancelled(signal);
      const result = await waitWithSignal(trackBrowserOperation(action), signal);
      throwIfCancelled(signal);
      return result;
    }

    async function browserWrite(signal, effects, action) {
      // The check and API dispatch share one turn. Once dispatched, cancellation
      // can stop follow-up work but cannot undo the browser's pending mutation.
      throwIfCancelled(signal);
      if (effects.controlAllTabs) assertAllControlsAllowed(effects.clientId);
      for (const tabId of effects.controlTabs ?? []) assertControlAllowed(tabId, effects.clientId);
      effects.dispatched = true;
      const invoke = () => trackBrowserOperation(action);
      const tracked = (effects.controlTabs ?? []).reduce((next, tabId) =>
        () => trackTabEffect(tabId, effects.clientId, effects.method ?? "browser mutation", next), invoke);
      const pending = effects.controlAllTabs
        ? trackTabEffect(undefined, effects.clientId, effects.method ?? "browser mutation", tracked, true)
        : tracked();
      const result = await waitWithSignal(pending, signal);
      throwIfCancelled(signal);
      return result;
    }

    function trackBrowserOperation(action) {
      const pending = Promise.resolve(action());
      browserOperations.add(pending);
      pending.then(() => browserOperations.delete(pending), () => browserOperations.delete(pending));
      return pending;
    }

    function withTabQueue(tabId, action, signal) {
      const previous = tabQueues.get(tabId) ?? Promise.resolve();
      let started = false;
      const pending = previous.catch(() => {}).then(() => {
        throwIfCancelled(signal);
        started = true;
        return action();
      });
      tabQueues.set(tabId, pending);
      const tracked = pending.finally(() => {
        if (tabQueues.get(tabId) === pending) tabQueues.delete(tabId);
      });
      return waitWithSignal(tracked, signal, () => !started);
    }

    function quarantinedError(tabId) {
      return new Error(`DEBUGGER_QUARANTINED: tab ${tabId} is awaiting command settlement and confirmed detach; inspect its state before retrying`);
    }

    function assertGeneration(generation, states = ["active"]) {
      if (!generation || debuggerGenerations.get(generation.tabId) !== generation || !states.includes(generation.state)) {
        throw quarantinedError(generation?.tabId ?? "unknown");
      }
    }

    function forgetAttachment(tabId) {
      drafts?.invalidate(c => c.tabId === tabId, 'DOCUMENT_CHANGED', true);
      attachedTabs.delete(tabId);
      focusEmulation.delete(tabId);
      tabLeases.delete(tabId);
      for (const client of clients.values()) client.leases.delete(tabId);
      clearTabOverlayState(tabId);
    }

    function detachedAlready(error) {
      return /debugger is not attached|no debugger session with given id|no tab with (?:given )?id/i.test(String(error?.message ?? error));
    }

    // A detach acknowledgement is insufficient while an old attach or command
    // is unresolved. Interrupt it, then confirm detachment after every old
    // promise settles. Failed/hung recovery leaves new requests blocked.
    function recoverGeneration(generation) {
      if (debuggerGenerations.get(generation.tabId) !== generation || generation.state !== "quarantined"
        || generation.recovering || generation.recoveryFailed
        || (generation.detachAttempted && generation.pending.size > 0)) return;
      const pendingBeforeDetach = generation.pending.size;
      generation.detachAttempted = true;
      generation.recovering = true;
      const confirmed = () => {
        generation.recovering = false;
        if (debuggerGenerations.get(generation.tabId) !== generation) return;
        if (pendingBeforeDetach === 0 && generation.pending.size === 0) {
          debuggerGenerations.delete(generation.tabId);
        } else if (generation.pending.size === 0) recoverGeneration(generation);
      };
      Promise.resolve().then(() => chromeApi.debugger.detach({ tabId: generation.tabId })).then(confirmed, (error) => {
        if (detachedAlready(error)) { confirmed(); return; }
        generation.recovering = false;
        generation.recoveryFailed = true;
      });
    }

    function quarantineGeneration(generation) {
      if (!generation || debuggerGenerations.get(generation.tabId) !== generation) return;
      generation.state = "quarantined";
      forgetAttachment(generation.tabId);
      for (const reject of [...generation.waiters]) reject(quarantinedError(generation.tabId));
      recoverGeneration(generation);
    }

    function debuggerOperation(generation, action, label, timeoutMs, signal, states = ["active"]) {
      assertGeneration(generation, states);
      throwIfCancelled(signal);
      let underlying;
      try { underlying = Promise.resolve(action()); }
      catch (error) { underlying = Promise.reject(error); }
      generation.pending.add(underlying);
      return new Promise((resolve, reject) => {
        let settled = false;
        let timer;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", aborted);
          generation.waiters.delete(retired);
          if (error) reject(error); else resolve(value);
        };
        const retired = (error) => finish(error);
        const aborted = () => {
          finish(cancellationError());
          quarantineGeneration(generation);
        };
        generation.waiters.add(retired);
        signal?.addEventListener("abort", aborted, { once: true });
        timer = setTimeout(() => {
          finish(new Error(`${label} timed out on tab ${generation.tabId} after ${timeoutMs}ms; DEBUGGER_QUARANTINED: inspect the tab before retrying`));
          quarantineGeneration(generation);
        }, timeoutMs);
        underlying.then((value) => {
          generation.pending.delete(underlying);
          try { assertGeneration(generation, states); finish(null, value); }
          catch (error) { finish(error); }
          recoverGeneration(generation);
        }, (error) => {
          generation.pending.delete(underlying);
          finish(error);
          recoverGeneration(generation);
        });
        if (signal?.aborted) aborted();
      });
    }

    function attachedClientIds(value) {
      const tabId = tabIdFrom(value);
      return [...(tabLeases.get(tabId)?.values() ?? [])]
        .filter((lease) => clientIsActive(lease.client) && lease.client.leases.get(tabId) === lease)
        .map((lease) => lease.client.id);
    }

    function subscriptionClientIds(flag) {
      return [...clients.values()].filter((client) => client[flag]).map((client) => client.id);
    }

    function assertClientSession(value, clientId) {
      const tabId = tabIdFrom(value);
      const client = clients.get(clientKey(clientId));
      const lease = client?.leases.get(tabId);
      if (!lease || tabLeases.get(tabId)?.get(client.id) !== lease || !attachedTabs.has(tabId)) {
        throw new Error(`session ${sessionIdFor(tabId)} is not attached to this client`);
      }
      return tabId;
    }
    const glowCssTabs = new Set();
    const lastOverlayRefresh = new Map();
    const overlayTimers = new Map();
    const overlayInFlight = new Set();
    const OVERLAY_THROTTLE_MS = 350;
    const OVERLAY_QUIET_METHODS = new Set([
      "Page.captureScreenshot",
      "Page.printToPDF",
      "DOM.getDocument",
      "DOM.querySelector",
      "DOM.querySelectorAll",
      "DOM.getOuterHTML",
      "Accessibility.getFullAXTree",
      "Network.getCookies",
      "Storage.getCookies",
      "Page.getFrameTree",
    ]);
    const tabOverlayEpoch = new Map();
    const OVERLAY_CAPTURE_METHODS = new Set([
      "Page.captureScreenshot",
      "Page.printToPDF",
    ]);

    function bumpOverlayEpoch(tabId) {
      const next = (tabOverlayEpoch.get(tabId) ?? 0) + 1;
      tabOverlayEpoch.set(tabId, next);
      return next;
    }

    function isOverlayEpochCurrent(tabId, epoch) {
      return attachedTabs.has(tabId) && (tabOverlayEpoch.get(tabId) ?? 0) === epoch;
    }

    function clearTabOverlayState(tabId) {
      bumpOverlayEpoch(tabId);
      glowCssTabs.delete(tabId);
      lastOverlayRefresh.delete(tabId);
      overlayInFlight.delete(tabId);
      lastCursorPaint.delete(tabId);
      const timer = overlayTimers.get(tabId);
      if (timer) {
        clearTimeout(timer);
        overlayTimers.delete(tabId);
      }
    }

    async function ensureAttached(value, clientId, reason = "page", signal) {
      throwIfCancelled(signal);
      const tabId = tabIdFrom(value);
      const client = clientFor(clientId);
      return await withTabQueue(tabId, async () => {
        if (!clientIsActive(client)) throw new Error("client attachment was released before it started");
        if (reason === "auto" && !client.autoAttach) throw new Error("client auto-attach subscription was released");
        if (debuggerGenerations.get(tabId)?.state === "quarantined") throw quarantinedError(tabId);
        let lease = client.leases.get(tabId);
        const created = !lease;
        if (!lease) {
          lease = { client, tabId, reasons: new Set() };
          client.leases.set(tabId, lease);
        }
        const addedReason = !lease.reasons.has(reason);
        lease.reasons.add(reason);
        const valid = () => clientIsActive(client) && client.leases.get(tabId) === lease && lease.reasons.size > 0;
        try {
          if (!attachedTabs.has(tabId)) await attachDebugger(tabId, signal);
          throwIfCancelled(signal);
          if (!valid()) {
            await detachUnusedTab(tabId);
            throw new Error("client attachment was released while attaching");
          }
          let leases = tabLeases.get(tabId);
          if (!leases) tabLeases.set(tabId, (leases = new Map()));
          leases.set(client.id, lease);
          return tabId;
        } catch (error) {
          if (addedReason) lease.reasons.delete(reason);
          if (created && client.leases.get(tabId) === lease) client.leases.delete(tabId);
          if (!tabLeases.get(tabId)?.size) await detachUnusedTab(tabId);
          throw error;
        }
      }, signal);
    }

    async function attachDebugger(tabId, signal) {
      if (debuggerGenerations.has(tabId)) throw quarantinedError(tabId);
      const generation = { tabId, state: "attaching", pending: new Set(), waiters: new Set() };
      debuggerGenerations.set(tabId, generation);
      try {
        try {
          await debuggerOperation(generation, () => chromeApi.debugger.attach({ tabId }, "1.3"), "debugger attach", 5000, signal, ["attaching"]);
        } catch (error) {
          if (generation.state === "quarantined") throw error;
          const message = String(error?.message ?? error);
          if (/another debugger is already attached/i.test(message)) {
            // Only this extension's own previous attachment can be detached.
            generation.cleanupDetach = true;
            try {
              await debuggerOperation(generation, () => chromeApi.debugger.detach({ tabId }), "debugger cleanup detach", 5000, signal, ["attaching"]);
            } finally { generation.cleanupDetach = false; }
            await debuggerOperation(generation, () => chromeApi.debugger.attach({ tabId }, "1.3"), "debugger attach retry", 5000, signal, ["attaching"]);
          } else if (!/already attached/i.test(message)) throw error;
        }
        throwIfCancelled(signal);
        assertGeneration(generation, ["attaching"]);
        generation.state = "active";
        attachedTabs.add(tabId);
        return tabId;
      } catch (error) {
        if (generation.state !== "quarantined") quarantineGeneration(generation);
        throw error;
      }
    }

    async function showGlow(tabId, epoch = tabOverlayEpoch.get(tabId) ?? 0) {
      if (!isOverlayEpochCurrent(tabId, epoch)) return;
      if (!chromeApi.scripting?.insertCSS || !chromeApi.scripting?.executeScript) return;
      try {
        if (!glowCssTabs.has(tabId)) {
          await chromeApi.scripting.insertCSS({
            target: { tabId, allFrames: false },
            css: AGENT_GLOW_CSS,
          });
          if (!isOverlayEpochCurrent(tabId, epoch)) return;
          glowCssTabs.add(tabId);
        }
        if (!isOverlayEpochCurrent(tabId, epoch)) return;
        await chromeApi.scripting.executeScript({
          target: { tabId },
          func: agentGlowShow,
          args: [AGENT_GLOW_ID, AGENT_GLOW_IDLE_MS],
        });
      } catch {
        // Restricted pages and tabs that close mid-command cannot host the overlay.
      }
    }

    async function hideGlow(tabId) {
      glowCssTabs.delete(tabId);
      if (!chromeApi.scripting?.executeScript) return;
      try {
        await chromeApi.scripting.executeScript({
          target: { tabId },
          func: agentGlowHide,
          args: [AGENT_GLOW_ID],
        });
        await chromeApi.scripting.executeScript({
          target: { tabId },
          func: agentCursorHide,
          args: [CURSOR_ID],
        });
      } catch {
        // The tab may already be gone.
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      try {
        await chromeApi.scripting.removeCSS?.({
          target: { tabId, allFrames: false },
          css: AGENT_GLOW_CSS,
        });
      } catch {
        // The tab may already be gone.
      }
    }

    async function detachUnusedTab(tabId) {
      if (tabLeases.get(tabId)?.size) return;
      const wasAttached = attachedTabs.delete(tabId);
      if (!wasAttached) return;
      clearTabOverlayState(tabId);
      await hideGlow(tabId);
      const generation = debuggerGenerations.get(tabId);
      if (!generation || generation.state === "quarantined") return;
      generation.state = "detaching";
      await debuggerOperation(generation, () => chromeApi.debugger.detach({ tabId }), "debugger detach", 5000, undefined, ["detaching"]);
      focusEmulation.delete(tabId);
      if (generation.pending.size === 0 && debuggerGenerations.get(tabId) === generation) debuggerGenerations.delete(tabId);
      else quarantineGeneration(generation);
    }

    async function releaseLease(lease) {
      const { client, tabId } = lease;
      if (client.leases.get(tabId) === lease) client.leases.delete(tabId);
      return await withTabQueue(tabId, async () => {
        const leases = tabLeases.get(tabId);
        if (leases?.get(client.id) === lease) leases.delete(client.id);
        if (leases?.size === 0) tabLeases.delete(tabId);
        await detachUnusedTab(tabId);
      });
    }

    async function detach(value, clientId) {
      const tabId = tabIdFrom(value);
      const client = clients.get(clientKey(clientId));
      const lease = client?.leases.get(tabId);
      if (lease) await releaseLease(lease);
    }

    async function releaseClient(clientId) {
      const id = clientKey(clientId);
      const client = clients.get(id);
      if (!client) return {};
      drafts?.invalidate(c => c.client === client, 'CLIENT_RELEASED', true);
      clients.delete(id);
      for (const [pauseId, pause] of scopedPauses) if (pause.scope === "client" && pause.clientId === id) scopedPauses.delete(pauseId);
      await Promise.all([...client.leases.values()].map(releaseLease));
      return {};
    }

    async function releaseAllClients() {
      await Promise.all([...clients.keys()].map(releaseClient));
    }

    async function listTabs() {
      return (await chromeApi.tabs.query({})).map(serializableTab);
    }

    async function tabFor(params = {}, required = true, signal) {
      const raw = params.tabId ?? params.targetId ?? params.sessionId;
      if (raw !== undefined && raw !== null && raw !== "") return await browserRead(signal, () => chromeApi.tabs.get(tabIdFrom(raw)));
      const [active] = await browserRead(signal, () => chromeApi.tabs.query({ active: true, lastFocusedWindow: true }));
      const fallback = active ?? (await browserRead(signal, () => chromeApi.tabs.query({})))[0];
      if (!fallback && required) throw new Error("Edge has no tab target available for this CDP command");
      return fallback;
    }

    const CURSOR_ID = "raw-agent-cursor";
    const lastCursorPaint = new Map();

    /** Paint the agent's pointer where it actually dispatched a mouse event. */
    async function paintAgentPointer(tabId, payload) {
      if (!attachedTabs.has(tabId)) return;
      if (!chromeApi.scripting?.executeScript) return;
      if (String(payload?.method ?? "") !== "Input.dispatchMouseEvent") return;
      const params = payload?.params ?? {};
      if (typeof params.x !== "number" || typeof params.y !== "number") return;
      const down = /Pressed/.test(String(params.type ?? ""));
      const now = Date.now();
      const last = lastCursorPaint.get(tabId) ?? 0;
      // Moves are throttled: a drag can dispatch dozens per frame.
      if (!down && now - last < 45) return;
      const epoch = tabOverlayEpoch.get(tabId) ?? 0;
      lastCursorPaint.set(tabId, now);
      try {
        if (!isOverlayEpochCurrent(tabId, epoch)) return;
        await chromeApi.scripting.executeScript({
          target: { tabId },
          func: agentCursorShow,
          args: [CURSOR_ID, params.x, params.y, down, AGENT_GLOW_IDLE_MS],
        });
      } catch {
        // Restricted pages cannot host the overlay.
      }
    }

    /** Pull the runtime's identity onto the DOM, then repaint the banner. */
    async function refreshOverlay(tabId) {
      const epoch = tabOverlayEpoch.get(tabId) ?? 0;
      if (!isOverlayEpochCurrent(tabId, epoch)) return;
      if (!chromeApi.scripting?.executeScript) return;
      if (overlayInFlight.has(tabId)) return;
      overlayInFlight.add(tabId);
      try {
        try {
          await chromeApi.scripting.executeScript({
            target: { tabId },
            world: "MAIN",
            func: rawSyncOwnerAttr,
            args: [],
          });
        } catch {
          // Strict-CSP pages may reject MAIN-world injection; the banner then
          // falls back to the generic label.
        }
        if (!isOverlayEpochCurrent(tabId, epoch)) return;
        await showGlow(tabId, epoch);
      } finally {
        overlayInFlight.delete(tabId);
      }
    }

    /** Coalesced, non-blocking overlay refresh off the CDP command critical path. */
    function scheduleOverlayRefresh(tabId) {
      if (!attachedTabs.has(tabId) || !chromeApi.scripting?.executeScript) return;
      const now = Date.now();
      const last = lastOverlayRefresh.get(tabId) ?? 0;
      const elapsed = now - last;
      if (elapsed >= OVERLAY_THROTTLE_MS) {
        const pendingTimer = overlayTimers.get(tabId);
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          overlayTimers.delete(tabId);
        }
        lastOverlayRefresh.set(tabId, now);
        void refreshOverlay(tabId);
        return;
      }
      if (overlayTimers.has(tabId)) return;
      const timer = setTimeout(() => {
        overlayTimers.delete(tabId);
        if (!attachedTabs.has(tabId)) return;
        lastOverlayRefresh.set(tabId, Date.now());
        void refreshOverlay(tabId);
      }, OVERLAY_THROTTLE_MS - elapsed);
      overlayTimers.set(tabId, timer);
    }

    async function sendTabCommand(payload, signal) {
      throwIfCancelled(signal);
      const client = clientFor(payload.clientId);
      if (payload.sessionId) assertClientSession(payload.sessionId, client.id);
      const rawId = payload.tabId ?? payload.targetId ?? payload.sessionId;
      if (payload.method === 'Raw.managedDraft') {
        if (!draftsEnabled || !drafts || !root.RawDraftProof || !root.RawDraftPage || !chromeApi.scripting?.executeScript ||
            !rawId || !payload.clientId || payload.clientId === 'legacy') throw new Error('CAPABILITY_UNSUPPORTED: managed draft v1 requires an identified live bridge and tab');
        root.RawDraftContract.validate(payload.params);
      }
      let tabId;
      if (rawId !== undefined && rawId !== null && rawId !== "") {
        const parsedId = tabIdFrom(rawId);
        if (attachedTabs.has(parsedId)) {
          tabId = await ensureAttached(parsedId, client.id, "page", signal);
        } else {
          const tab = await waitWithSignal(tabFor(payload), signal);
          if (!clientIsActive(client)) throw new Error("client was released");
          tabId = await ensureAttached(tab.id, client.id, "page", signal);
        }
      } else {
        const tab = await waitWithSignal(tabFor(payload), signal);
        if (!clientIsActive(client)) throw new Error("client was released");
        tabId = await ensureAttached(tab.id, client.id, "page", signal);
      }

      throwIfCancelled(signal);
      const generation = debuggerGenerations.get(tabId);
      const method = String(payload.method ?? "");
      if (method === 'Raw.managedDraft') {
        return withTabQueue(tabId, () => {
          if (!draftsEnabled || !clientIsActive(client)) throw new Error('DRAFT_CLIENT_RELEASED');
          assertGeneration(generation);
          assertClientSession(tabId,client.id);
          return drafts.execute(payload.params,{client,tabId,generation},signal);
        },signal);
      }
      if (!readonlyCommand(method, payload.params)) assertControlAllowed(tabId, client.id);
      if (pausesFor(tabId, client.id).length || OVERLAY_CAPTURE_METHODS.has(method)) {
        // Keep screenshots / PDFs completely clean: never trigger initial overlay
        // injection and cancel any trailing timer that could flash mid-capture.
        const pendingTimer = overlayTimers.get(tabId);
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          overlayTimers.delete(tabId);
        }
      } else if (!glowCssTabs.has(tabId)) {
        // First command after attach or navigation: inject CSS + glow once.
        lastOverlayRefresh.set(tabId, Date.now());
        await waitWithSignal(refreshOverlay(tabId), signal);
      } else if (!OVERLAY_QUIET_METHODS.has(method)) {
        // Subsequent commands: non-blocking coalesced refresh off the critical path.
        scheduleOverlayRefresh(tabId);
      }
      if (!clientIsActive(client)) throw new Error("client was released before command dispatch");
      assertClientSession(tabId, client.id);
      throwIfCancelled(signal);
      assertGeneration(generation);
      const timeoutMs = Number.isFinite(payload.timeoutMs) && payload.timeoutMs > 0 ? payload.timeoutMs : 30_000;
      if (method === "Raw.click" || method === "Emulation.setFocusEmulationEnabled" || method.startsWith("Input.")) {
        return await withTabQueue(tabId, async () => {
          throwIfCancelled(signal);
          assertGeneration(generation);
          if (!clientIsActive(client)) throw new Error("client was released before input dispatch");
          assertClientSession(tabId, client.id);
          assertControlAllowed(tabId, client.id);
          if (method === "Raw.click") return await clickInBackground(tabId, client, payload.params ?? {}, timeoutMs, generation, signal);
          void paintAgentPointer(tabId, payload);
          const result = await sendDebuggerCommand(tabId, method, payload.params ?? {}, timeoutMs, generation, signal, client.id);
          assertGeneration(generation);
          if (method === "Emulation.setFocusEmulationEnabled") focusEmulation.set(tabId, payload.params?.enabled === true);
          return result;
        }, signal);
      }
      void paintAgentPointer(tabId, payload);
      return await sendDebuggerCommand(tabId, method, payload.params ?? {}, timeoutMs, generation, signal, client.id);
    }

    async function sendDebuggerCommand(tabId, method, params, timeoutMs, generation = debuggerGenerations.get(tabId), signal, clientId, cleanup = false, retain) {
      const mutating = !readonlyCommand(method, params);
      if (mutating && !cleanup) assertControlAllowed(tabId, clientId);
      const invoke = () => chromeApi.debugger.sendCommand({ tabId }, method, params);
      return await debuggerOperation(generation, () => {
        const pending = mutating ? trackTabEffect(tabId, clientId, method, invoke) : invoke();
        retain?.(pending);
        return pending;
      }, `CDP ${method}`, timeoutMs, signal);
    }

    async function clickInBackground(tabId, client, params, timeoutMs, generation, signal) {
      throwIfCancelled(signal);
      if (!(typeof params.selector === "string" || typeof params.selector === "number" ||
          (params.selector && typeof params.selector === "object" && !Array.isArray(params.selector))) ||
          typeof params.helpersVersion !== "string" || (params.helpersSource !== undefined && typeof params.helpersSource !== "string")) {
        throw new Error("Raw.click requires a locator, helpersVersion and optional helpersSource");
      }
      const options = params.options ?? {};
      if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("Raw.click options must be an object");
      const deadline = Date.now() + Math.max(1, Math.min(Number(options.timeoutMs) || timeoutMs, timeoutMs));
      const stableMs = Math.max(16, Math.min(Number(options.stableMs) || 32, 1000));
      const remaining = () => {
        const value = deadline - Date.now();
        if (value <= 0) throw new Error("ACTION_TIMEOUT: element did not become stable and actionable before its deadline");
        return value;
      };
      const previous = focusEmulation.get(tabId) === true;
      let result, failure, inputAttempted = false;
      try {
        await sendDebuggerCommand(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }, remaining(), generation, signal, client.id);
        // Coordinates are resolved after focus emulation in the renderer. Only
        // preparation is retried; input is dispatched once, after stable samples.
        const expression = "(() => {" +
          "const ready=()=>window.__mai?.contractVersion===2 && globalThis.__rawHelpersVer===" + JSON.stringify(params.helpersVersion) + ";" +
          "if(!ready()){ " + (params.helpersSource ?? "") + " }; if(!ready())return {helpersRequired:true};" +
          "try { const el=window.__mai.find(" + JSON.stringify(params.selector) + ",{strict:true});" +
          "if(el)window.__mai.rect(el);" +
          "return window.__mai.actionability(" + JSON.stringify(params.selector) + ",{strict:true});" +
          "}catch(error){return {ok:false,code:error.code||'LOCATOR_INVALID',detail:error.message};}})()";
        let stableKey, stableAt = 0, point;
        for (;;) {
          assertControlAllowed(tabId, client.id);
          const evaluated = await sendDebuggerCommand(tabId, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true }, remaining(), generation, signal, client.id);
          throwIfCancelled(signal);
          if (evaluated?.exceptionDetails) throw new Error(evaluated.exceptionDetails.exception?.description ?? evaluated.exceptionDetails.text ?? "click coordinates could not be resolved");
          const state = evaluated?.result?.value;
          if (state?.helpersRequired === true) { result = { helpersRequired: true }; break; }
          if (!state || typeof state.ok !== "boolean") throw new Error("ACTIONABILITY_INVALID: matching helper contract is required");
          if (!state.ok) {
            if (["LOCATOR_INVALID", "LOCATOR_AMBIGUOUS", "SNAPSHOT_STALE"].includes(state.code)) throw new Error(String(state.code) + ": " + (state.detail ?? "locator cannot be used"));
            stableKey = undefined;
            stableAt = 0;
          } else {
            if (!state.box || !Number.isFinite(state.box.x) || !Number.isFinite(state.box.y) || typeof state.stableKey !== "string") throw new Error("ACTIONABILITY_INVALID: missing coordinates or stable identity");
            if (stableKey === state.stableKey && Date.now() - stableAt >= stableMs) {
              point = { x: Math.round(state.box.x), y: Math.round(state.box.y) };
              break;
            }
            if (stableKey !== state.stableKey) { stableKey = state.stableKey; stableAt = Date.now(); }
          }
          await waitWithSignal(new Promise((resolve) => setTimeout(resolve, Math.min(50, stableMs, remaining()))), signal);
        }
        if (point) {
          throwIfCancelled(signal);
          assertGeneration(generation);
          if (!clientIsActive(client)) throw new Error("client was released before click input");
          assertClientSession(tabId, client.id);
          assertControlAllowed(tabId, client.id);
          for (const type of ["mousePressed", "mouseReleased"]) {
            if (type === "mousePressed") { throwIfCancelled(signal); remaining(); }
            const event = { type, x: point.x, y: point.y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 };
            void paintAgentPointer(tabId, { method: "Input.dispatchMouseEvent", params: event });
            inputAttempted = true;
            // Finish matching up after down even when pause/disconnect arrives.
            await sendDebuggerCommand(tabId, "Input.dispatchMouseEvent", event, Math.max(1, deadline - Date.now()), generation, undefined, client.id, type === "mouseReleased");
          }
          throwIfCancelled(signal);
          result = { clicked: params.selector, at: point };
        }
      } catch (error) { failure = error; }
      try {
        await sendDebuggerCommand(tabId, "Emulation.setFocusEmulationEnabled", { enabled: previous }, 1000, generation, undefined, client.id, true);
      } catch (error) {
        throw new Error((failure ? String(failure.message ?? failure) + "; " : "") + "FOCUS_RESTORE_FAILED: " + String(error.message ?? error) + "; SIDE_EFFECT_UNKNOWN: inspect the page before retrying");
      }
      if (!failure && signal?.aborted) failure = cancellationError();
      if (failure) {
        if (inputAttempted && !String(failure.message ?? failure).includes("SIDE_EFFECT_UNKNOWN")) {
          throw new Error(String(failure.message ?? failure) + "; SIDE_EFFECT_UNKNOWN: inspect the page before retrying");
        }
        throw failure;
      }
      return result;
    }

    async function activate(value, signal, effects) {
      const tab = await browserRead(signal, () => chromeApi.tabs.get(tabIdFrom(value)));
      effects.controlTabs = [tab.id];
      await browserWrite(signal, effects, () => chromeApi.tabs.update(tab.id, { active: true }));
      await browserWrite(signal, effects, () => chromeApi.windows.update(tab.windowId, { focused: true }));
    }

    /** cookies carry a lot of noise; keep the fields a caller can act on */
    function cookieView(cookie) {
      if (!cookie) return null;
      return {
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        secure: cookie.secure === true,
        httpOnly: cookie.httpOnly === true,
        session: cookie.session === true,
        sameSite: cookie.sameSite,
        expirationDate: cookie.expirationDate,
        storeId: cookie.storeId,
      };
    }

    async function browserCommand(payload, signal, effects) {
      throwIfCancelled(signal);
      const client = clientFor(payload.clientId);
      if (payload.sessionId) assertClientSession(payload.sessionId, client.id);
      const method = String(payload.method ?? "");
      const params = payload.params ?? {};
      effects.clientId = client.id;
      effects.method = method;
      const scopedMethods = new Set(["Target.closeTarget", "Target.activateTarget", "Raw.updateTab", "Raw.insertCSS", "Raw.removeCSS"]);
      const explicitTab = params.tabId ?? params.targetId ?? params.sessionId;
      if (scopedMethods.has(method) && explicitTab !== undefined && explicitTab !== null && explicitTab !== "") {
        effects.controlTabs = [tabIdFrom(explicitTab)];
      } else if (["Raw.groupTabs", "Raw.ungroupTabs"].includes(method) && Array.isArray(params.tabIds)) {
        effects.controlTabs = params.tabIds.map(tabIdFrom);
      } else if (method === "Raw.closeBrowser") {
        effects.controlAllTabs = true;
      }
      if (effects.controlAllTabs) assertAllControlsAllowed(client.id);
      if (effects.controlTabs) for (const tabId of effects.controlTabs) assertControlAllowed(tabId, client.id);
      switch (method) {
        case "Raw.pause": {
          const tabId = tabIdFrom(params.tabId ?? params.targetId);
          if (params.scope !== undefined && params.scope !== "tab" && params.scope !== "client") throw handoffError("HANDOFF_SCOPE_INVALID", "scope must be tab or client");
          const scope = params.scope ?? "tab";
          const existing = [...scopedPauses.values()].find((pause) => pause.tabId === tabId && pause.clientId === client.id && pause.scope === scope);
          if (existing?.resuming) throw handoffError("HANDOFF_RESUME_PENDING", "this pause is being resumed; wait for its result and query control state before pausing again");
          if (existing) return { ...publicControlState(tabId, client.id), pauseId: existing.id, resumeToken: existing.token, scope: existing.scope,
            persistence: existing.scope === "client" ? "memory" : existing.persisted ? "session" : persistControls ? "unconfirmed" : "memory" };
          if (scopedPauses.size >= 128) throw handoffError("HANDOFF_LIMIT", "too many unresolved tab pauses");
          const pause = { id: opaqueControlId(), token: opaqueControlId(), tabId, clientId: client.id, scope,
            reason: String(params.reason ?? "manual handoff").slice(0, 256), createdAt: Date.now(), pendingAtPause: activeEffects(tabId, client.id, scope) };
          // No await before admission closes. Previously dispatched work is
          // reported; queued and later writes see this pause before dispatch.
          scopedPauses.set(pause.id, pause);
          drafts?.invalidate(c => c.tabId === tabId && (scope === 'tab' || c.client.id === client.id), 'CONTROL_PAUSED');
          effects.controlStateChanged = true;
          let persistence = "memory";
          try { if (scope === "tab" && await saveControls()) persistence = "session"; } catch { persistence = "unconfirmed"; }
          return { ...publicControlState(tabId, client.id), pauseId: pause.id, resumeToken: pause.token, scope, persistence };
        }
        case "Raw.controlState": {
          const tabId = tabIdFrom(params.tabId ?? params.targetId);
          const state = publicControlState(tabId, client.id);
          if (params.observe !== true) return state;
          const pause = controlRecord(params);
          if (activeEffects(pause.tabId, pause.clientId, pause.scope).length) throw handoffError("HANDOFF_IN_FLIGHT", "previously dispatched writes have not settled; wait before observing the paused page");
          const observed = await observeControl(pause, client, signal);
          const observationId = opaqueControlId();
          pause.observation = { id: observationId, at: Date.now(), revision: observed.revision, signature: JSON.stringify(observed.snapshot) };
          return { ...publicControlState(tabId, client.id), observationId, snapshot: observed.snapshot, observationExpiresInMs: CONTROL_OBSERVATION_TTL_MS,
            observationBounds: { textChars: 6000, formControls: 100, valueChars: 256 }, completePageState: false };
        }
        case "Raw.resume": {
          const pause = controlRecord(params);
          if (pause.resuming) throw handoffError("HANDOFF_RESUME_PENDING", "this pause is already being resumed");
          if (activeEffects(pause.tabId, pause.clientId, pause.scope).length) throw handoffError("HANDOFF_IN_FLIGHT", "previously dispatched writes have not settled; inspect the page and wait before resuming");
          const observation = pause.observation;
          if (!observation || params.observationId !== observation.id || Date.now() - observation.at > CONTROL_OBSERVATION_TTL_MS) {
            throw handoffError("HANDOFF_OBSERVATION_REQUIRED", "observe the paused page with this token immediately before resuming");
          }
          throwIfCancelled(signal);
          if (scopedPauses.get(pause.id) !== pause || pause.resuming) throw handoffError("HANDOFF_RESUME_PENDING", "this pause changed while observing it");
          pause.resuming = true;
          // Confirm the conservative paused record before committing the live
          // transition. Clearing that record is cleanup: a late storage write
          // must never turn a reported failed resume into a durable unpause.
          try {
            if (pause.scope === "tab") await saveControls();
            const observed = await observeControl(pause, client, signal);
            if (observed.revision !== observation.revision || JSON.stringify(observed.snapshot) !== observation.signature ||
                pause.observation !== observation || Date.now() - observation.at > CONTROL_OBSERVATION_TTL_MS) {
              pause.observation = undefined;
              throw handoffError("HANDOFF_STATE_CHANGED", "page state changed after observation; observe again before resuming");
            }
            throwIfCancelled(signal);
            if (scopedPauses.get(pause.id) !== pause) throw handoffError("HANDOFF_STATE_CHANGED", "this pause changed while verifying its state");
            if (activeEffects(pause.tabId, pause.clientId, pause.scope).length) throw handoffError("HANDOFF_IN_FLIGHT", "previously dispatched writes have not settled");
          } catch (error) { pause.resuming = false; throw error; }
          scopedPauses.delete(pause.id);
          effects.controlStateChanged = true;
          let resumePersistence = "memory";
          try { if (pause.scope === "tab" && await saveControls()) resumePersistence = "session"; } catch { resumePersistence = "unconfirmed"; }
          return { ...publicControlState(pause.tabId, client.id), resumed: true, requiresFreshSnapshot: true, replayed: false,
            resumePersistence, restartMayRequireResume: resumePersistence === "unconfirmed" };
        }
        case "Target.getTargets": {
          const tabs = await browserRead(signal, () => chromeApi.tabs.query({}));
          return { targetInfos: tabs.map((tab) => ({ ...targetInfo(tab), attached: attachedClientIds(tab.id).includes(client.id) })) };
        }
        case "Target.getTargetInfo": {
          const tab = await tabFor(params, true, signal);
          return { targetInfo: { ...targetInfo(tab), attached: attachedClientIds(tab.id).includes(client.id) } };
        }
        case "Target.createTarget": {
          if (params.browserContextId) {
            throw new Error("isolated browser contexts are unavailable in extension mode");
          }
          const tab = await browserWrite(signal, effects, () => chromeApi.tabs.create({ url: params.url || "about:blank", active: params.background !== true }));
          return { targetId: String(tab.id) };
        }
        case "Target.closeTarget": {
          const explicit = params.targetId ?? params.tabId ?? params.sessionId;
          if (explicit === undefined || explicit === null || explicit === "") {
            throw new Error("Target.closeTarget requires targetId");
          }
          const tab = await browserRead(signal, () => chromeApi.tabs.get(tabIdFrom(explicit)));
          await browserWrite(signal, effects, () => chromeApi.tabs.remove(tab.id));
          noteDetached(tab.id);
          return { success: true };
        }
        case "Target.activateTarget": {
          const tab = await tabFor(params, true, signal);
          await activate(tab.id, signal, effects);
          return {};
        }
        case "Target.attachToTarget": {
          const tab = await tabFor(params, true, signal);
          if (!clientIsActive(client)) throw new Error("client was released");
          await ensureAttached(tab.id, client.id, "explicit", signal);
          return { sessionId: sessionIdFor(tab.id) };
        }
        case "Target.detachFromTarget": {
          const tab = await tabFor(params, true, signal);
          assertClientSession(tab.id, client.id);
          throwIfCancelled(signal);
          await detach(tab.id, client.id);
          return {};
        }
        case "Target.setDiscoverTargets":
          client.discover = params.discover === true;
          return {};
        case "Target.setAutoAttach": {
          client.autoAttach = params.autoAttach === true;
          if (!client.autoAttach) {
            const releasing = [];
            for (const lease of client.leases.values()) {
              lease.reasons.delete("auto");
              if (lease.reasons.size === 0) releasing.push(releaseLease(lease));
            }
            await Promise.all(releasing);
          }
          return {};
        }
        case "Target.setRemoteLocations":
          return {};
        case "Target.getBrowserContexts":
          return { browserContextIds: [] };
        case "Target.createBrowserContext":
          throw new Error("isolated browser contexts are unavailable in extension mode");
        case "Target.disposeBrowserContext":
          return {};
        case "Browser.getVersion": {
          const brand = (root.navigator?.userAgentData?.brands ?? []).find((item) => /Edge|Chrome/i.test(item.brand));
          return {
            protocolVersion: "1.3",
            product: `${brand?.brand ?? "Chromium"}/${brand?.version ?? "extension"}`,
            revision: "",
            userAgent: root.navigator?.userAgent ?? "",
            jsVersion: "",
          };
        }
        case "Browser.getWindowForTarget": {
          const tab = await tabFor(params, true, signal);
          const win = await browserRead(signal, () => chromeApi.windows.get(tab.windowId));
          return { windowId: win.id, bounds: windowBounds(win) };
        }
        case "Browser.getWindowBounds": {
          const win = await browserRead(signal, () => chromeApi.windows.get(Number(params.windowId)));
          return { bounds: windowBounds(win) };
        }
        case "Browser.setWindowBounds": {
          const bounds = params.bounds ?? {};
          await browserWrite(signal, effects, () => chromeApi.windows.update(Number(params.windowId), {
            left: bounds.left,
            top: bounds.top,
            width: bounds.width,
            height: bounds.height,
            state: bounds.windowState,
          }));
          return {};
        }
        case "Browser.setDownloadBehavior":
          // Edge extensions cannot choose the profile's download directory.
          // Downloads still work; they land in the browser's configured
          // folder and are reported through Browser.download* events.
          client.downloads = params.eventsEnabled === true;
          return { supported: false };
        case "Browser.cancelDownload":
          await browserWrite(signal, effects, () => chromeApi.downloads.cancel(Number(params.guid)));
          return {};
        case "Raw.restoreClosedTab": {
          const restored = await browserWrite(signal, effects, () => chromeApi.sessions.restore(params.sessionId));
          if (restored?.tab) return { tab: serializableTab(restored.tab) };
          if (restored?.window) {
            return {
              window: {
                id: restored.window.id,
                tabs: (restored.window.tabs ?? []).map(serializableTab),
              },
            };
          }
          return {};
        }
        /* ---------------------------------------------------------------- *
         * Extension-only capabilities.
         *
         * CDP has no equivalent for these: proxy configuration, browsing
         * data, history, bookmarks, extension management and system
         * notifications all sit above the debugging protocol. Ported from
         * reasonix-browser-bridge (MIT) so a single bridge covers both.
         * ---------------------------------------------------------------- */
        case "Raw.proxyGet": {
          const settings = await browserRead(signal, () => chromeApi.proxy.settings.get(params.incognito === true ? { incognito: true } : {}));
          return { value: settings.value, levelOfControl: settings.levelOfControl };
        }
        case "Raw.proxySet": {
          const value = params.value;
          if (!value || typeof value !== "object" || typeof value.mode !== "string") {
            throw new Error(
              "Raw.proxySet needs a proxy value object, e.g. { mode: 'direct' } or { mode: 'fixed_servers', rules: { singleProxy: { host, port } } }",
            );
          }
          await browserWrite(signal, effects, () => chromeApi.proxy.settings.set({ value, scope: params.scope ?? "regular" }));
          const applied = await browserRead(signal, () => chromeApi.proxy.settings.get({}));
          return { ok: true, value: applied.value };
        }
        case "Raw.proxyClear": {
          await browserWrite(signal, effects, () => chromeApi.proxy.settings.clear({ scope: params.scope ?? "regular" }));
          const applied = await browserRead(signal, () => chromeApi.proxy.settings.get({}));
          return { ok: true, value: applied.value };
        }
        case "Raw.notify": {
          // notifications.create rejects a missing image, so resolve whatever
          // icon the manifest actually declares instead of a fixed path
          const declared = chromeApi.runtime.getManifest().icons ?? {};
          const icon = declared["128"] ?? declared["48"] ?? declared["32"] ?? declared["16"] ?? "icons/icon128.png";
          const id = await browserWrite(signal, effects, () => chromeApi.notifications.create({
            type: "basic",
            iconUrl: chromeApi.runtime.getURL(icon),
            title: String(params.title ?? "raw"),
            message: String(params.message ?? ""),
            silent: params.silent === true,
          }));
          return { id };
        }
        case "Raw.historySearch": {
          const query = Object.assign({ text: "", maxResults: 100 }, params.query ?? {});
          const items = await browserRead(signal, () => chromeApi.history.search(query));
          return items.map((item) => ({
            url: item.url,
            title: item.title,
            lastVisitTime: item.lastVisitTime,
            visitCount: item.visitCount,
          }));
        }
        case "Raw.bookmarksList":
          return await browserRead(signal, () => chromeApi.bookmarks.getTree());
        case "Raw.managementList": {
          const items = await browserRead(signal, () => chromeApi.management.getAll());
          return items.map((item) => ({
            id: item.id,
            name: item.name,
            enabled: item.enabled,
            type: item.type,
            version: item.version,
            installType: item.installType,
          }));
        }
        case "Raw.clearBrowsingData": {
          const requested = params.dataTypes ?? {};
          const cleared = Object.keys(requested).filter((key) => requested[key] === true);
          // destructive: never remove anything the caller did not name
          if (cleared.length === 0) {
            throw new Error("Raw.clearBrowsingData requires at least one explicit dataTypes flag; it clears nothing by default");
          }
          const options = params.options ?? {};
          await browserWrite(signal, effects, () => chromeApi.browsingData.remove(options, requested));
          return { ok: true, cleared, options };
        }
        case "Raw.cookiesAll":
          return (await browserRead(signal, () => chromeApi.cookies.getAll(params.details ?? {}))).map(cookieView);
        case "Raw.cookiesGet":
          return cookieView(await browserRead(signal, () => chromeApi.cookies.get(params.details ?? {})));
        case "Raw.cookiesSet": {
          const details = params.details ?? {};
          if (!details.url || !details.name) throw new Error("Raw.cookiesSet needs at least { url, name }");
          return cookieView(await browserWrite(signal, effects, () => chromeApi.cookies.set(details)));
        }
        case "Raw.cookiesRemove": {
          const details = params.details ?? {};
          if (!details.url || !details.name) throw new Error("Raw.cookiesRemove needs { url, name }");
          return await browserWrite(signal, effects, () => chromeApi.cookies.remove(details));
        }
        case "Raw.findGroup": {
          const title = String(params.title ?? "");
          if (!title) throw new Error("Raw.findGroup needs title");
          const windowId = Number.isInteger(params.windowId) ? params.windowId : undefined;
          const groups = await browserRead(signal, () => chromeApi.tabGroups.query({ title }));
          const match = groups.find((group) => windowId === undefined || group.windowId === windowId);
          return { groupId: match ? match.id : null };
        }
        case "Raw.groupTabs": {
          const tabIds = (Array.isArray(params.tabIds) ? params.tabIds : []).map((id) => tabIdFrom(id));
          if (tabIds.length === 0) throw new Error("Raw.groupTabs needs tabIds");
          const existing = Number.isInteger(params.groupId) && params.groupId > 0 ? params.groupId : undefined;
          const groupId = await browserWrite(signal, effects, () => chromeApi.tabs.group(existing ? { tabIds, groupId: existing } : { tabIds }));
          const update = {};
          if (params.title !== undefined) update.title = String(params.title);
          if (params.color !== undefined) update.color = String(params.color);
          if (Object.keys(update).length > 0) await browserWrite(signal, effects, () => chromeApi.tabGroups.update(groupId, update));
          return { groupId };
        }
        case "Raw.ungroupTabs": {
          const tabIds = (Array.isArray(params.tabIds) ? params.tabIds : []).map((id) => tabIdFrom(id));
          if (tabIds.length === 0) throw new Error("Raw.ungroupTabs needs tabIds");
          await browserWrite(signal, effects, () => chromeApi.tabs.ungroup(tabIds));
          return { ok: true, tabIds };
        }
        case "Raw.updateTab": {
          const tab = await tabFor(params, true, signal);
          effects.controlTabs = [tab.id];
          const update = params.update ?? {};
          if (Object.keys(update).length === 0) {
            throw new Error("Raw.updateTab needs an update object, e.g. { pinned: true } or { muted: true }");
          }
          return serializableTab(await browserWrite(signal, effects, () => chromeApi.tabs.update(tab.id, update)));
        }
        case "Raw.download": {
          const options = params.options ?? {};
          if (!options.url) throw new Error("Raw.download needs { url }");
          return { id: await browserWrite(signal, effects, () => chromeApi.downloads.download(options)) };
        }
        case "Raw.cancelDownload": {
          if (params.id === undefined || params.id === null) throw new Error("Raw.cancelDownload needs a download id");
          await browserWrite(signal, effects, () => chromeApi.downloads.cancel(params.id));
          return { ok: true, id: params.id };
        }
        case "Raw.setExtensionEnabled": {
          if (!params.id) throw new Error("Raw.setExtensionEnabled needs an extension id");
          if (params.id === chromeApi.runtime.id) {
            throw new Error("refusing to disable the Raw Browser Bridge itself");
          }
          const enabled = params.enabled !== false;
          await browserWrite(signal, effects, () => chromeApi.management.setEnabled(params.id, enabled));
          return { ok: true, id: params.id, enabled };
        }
        case "Raw.frames": {
          const tab = await tabFor(params, true, signal);
          const frames = await browserRead(signal, () => chromeApi.webNavigation.getAllFrames({ tabId: tab.id }));
          return (frames ?? []).map((frame) => ({
            frameId: frame.frameId,
            parentFrameId: frame.parentFrameId,
            url: frame.url,
            errorOccurred: frame.errorOccurred === true,
          }));
        }
        case "Raw.insertCSS": {
          const tab = await tabFor(params, true, signal);
          effects.controlTabs = [tab.id];
          await browserWrite(signal, effects, () => chromeApi.scripting.insertCSS({
            target: { tabId: tab.id, allFrames: params.allFrames === true },
            css: String(params.css ?? ""),
          }));
          return { ok: true, tabId: tab.id };
        }
        case "Raw.removeCSS": {
          const tab = await tabFor(params, true, signal);
          effects.controlTabs = [tab.id];
          await browserWrite(signal, effects, () => chromeApi.scripting.removeCSS({
            target: { tabId: tab.id, allFrames: params.allFrames === true },
            css: String(params.css ?? ""),
          }));
          return { ok: true, tabId: tab.id };
        }
        case "Browser.close":
          // Standard Browser.close takes no confirmation and would close every
          // window in the user's real profile. Require an explicit opt-in.
          throw new Error("Browser.close is disabled in extension mode; call Raw.closeBrowser with { confirm: true } or close tabs individually");
        case "Raw.closeBrowser": {
          if (params.confirm !== true) {
            throw new Error("Raw.closeBrowser requires { confirm: true }");
          }
          const windows = await browserRead(signal, () => chromeApi.windows.getAll({ windowTypes: ["normal"] }));
          for (const win of windows) await browserWrite(signal, effects, () => chromeApi.windows.remove(win.id));
          attachedTabs.clear();
          tabLeases.clear();
          for (const owner of clients.values()) owner.leases.clear();
          for (const timer of overlayTimers.values()) clearTimeout(timer);
          overlayTimers.clear();
          lastOverlayRefresh.clear();
          overlayInFlight.clear();
          lastCursorPaint.clear();
          glowCssTabs.clear();
          tabOverlayEpoch.clear();
          return { ok: true, windows: windows.length };
        }
        default:
          // chrome.debugger exposes all protocol domains supported by the
          // attached Edge build. Forward without a technical allow/deny list;
          // the calling prompt remains the authority for permitted actions.
          return await sendTabCommand({ ...payload, params }, signal);
      }
    }

    async function execute(request, { signal } = {}) {
      throwIfCancelled(signal);
      const effects = { dispatched: false, clientId: clientKey(request.payload?.clientId), method: request.op };
      try {
        const result = await executeRequest(request, signal, effects);
        throwIfCancelled(signal);
        return result;
      } catch (error) {
        if (effects.controlStateChanged && !String(error?.message ?? error).includes("CONTROL_STATE_UNKNOWN")) {
          throw new Error(`${String(error?.message ?? error)}; CONTROL_STATE_UNKNOWN: pause/resume may have committed; query Raw.controlState before retrying; SIDE_EFFECT_UNKNOWN: control state changed before request completion`);
        }
        if (effects.dispatched && !String(error?.message ?? error).includes("SIDE_EFFECT_UNKNOWN")) {
          throw new Error(`${String(error?.message ?? error)}; SIDE_EFFECT_UNKNOWN: a browser operation was dispatched; inspect its state before retrying`);
        }
        throw error;
      }
    }

    async function executeRequest(request, signal, effects) {
      const payload = request.payload ?? {};
      if (request.op === "releaseClient") return await releaseClient(payload.clientId);
      clientFor(payload.clientId);
      switch (request.op) {
        case "listTabs":
          return await browserRead(signal, () => listTabs());
        case "createTab":
          return serializableTab(await browserWrite(signal, effects, () => chromeApi.tabs.create({ url: payload.url || "about:blank", active: payload.active !== false })));
        case "closeTab": {
          const tabId = tabIdFrom(payload.tabId);
          effects.controlTabs = [tabId];
          await browserWrite(signal, effects, () => chromeApi.tabs.remove(tabId));
          noteDetached(tabId);
          return {};
        }
        case "activateTab":
          effects.controlTabs = [tabIdFrom(payload.tabId)];
          await activate(payload.tabId, signal, effects);
          return {};
        case "restoreClosedTab":
          return await browserCommand({ method: "Raw.restoreClosedTab", params: payload, clientId: payload.clientId }, signal, effects);
        case "detachTab":
          await detach(payload.tabId, payload.clientId);
          return {};
        case "cdp":
          return await sendTabCommand(payload, signal);
        case "browserCdp":
          return await browserCommand(payload, signal, effects);
        default:
          throw new Error(`unsupported bridge operation: ${request.op}`);
      }
    }

    function noteDetached(value) {
      const tabId = tabIdFrom(value);
      const generation = debuggerGenerations.get(tabId);
      if (generation?.cleanupDetach) return;
      forgetAttachment(tabId);
      // Our detach call is bounded and will settle its own generation.
      // External detaches retire command chains before they can send input.
      if (generation && generation.state !== "detaching" && generation.state !== "quarantined") quarantineGeneration(generation);
      void hideGlow(tabId);
    }

    function controlSnapshot() {
      const controlling = new Map();
      let tabCount = 0;
      for (const tabId of tabLeases.keys()) {
        const ids = attachedClientIds(tabId);
        if (ids.length) tabCount++;
        for (const id of ids) {
          if (!controlling.has(id)) controlling.set(id, []);
          controlling.get(id).push(tabId);
        }
      }
      return { clientCount: controlling.size, tabCount, clients: [...controlling].map(([id, tabIds]) => ({ id, tabIds })) };
    }

    return {
      execute,
      ensureAttached,
      releaseClient,
      releaseAllClients,
      attachedClientIds,
      controlSnapshot,
      setDraftAvailability(ready) {
        draftsEnabled = ready === true;
        if (!draftsEnabled) drafts?.invalidate(() => true, 'HOST_CHANGED', true);
      },
      exportControlState: exportedControls,
      setControlPersistence(persist) { persistControls = typeof persist === "function" ? persist : null; },
      restoreControlState(records) {
        if (!Array.isArray(records) || records.length > 128) { controlPersistenceFailed = true; throw handoffError("HANDOFF_RECOVERY_REQUIRED", "stored paused controls are invalid"); }
        const restored = [];
        for (const pause of records) {
          if (!pause || typeof pause.id !== "string" || typeof pause.token !== "string" ||
              !/^[a-f0-9-]{36}$/i.test(pause.id) || !/^[a-f0-9-]{36}$/i.test(pause.token) || pause.scope !== "tab" ||
              !Number.isInteger(pause.tabId) || pause.tabId <= 0 || typeof pause.createdAt !== "number" || !Array.isArray(pause.pendingAtPause)) {
            controlPersistenceFailed = true; throw handoffError("HANDOFF_RECOVERY_REQUIRED", "stored paused controls are invalid");
          }
          restored.push({ ...pause, pendingAtPause: pause.pendingAtPause.slice(0, 128), observation: undefined, resuming: false, persisted: true });
        }
        for (const pause of restored) scopedPauses.set(pause.id, pause);
        controlPersistenceFailed = false;
      },
      maintenanceIdle: () => browserOperations.size === 0 && tabQueues.size === 0 &&
        [...debuggerGenerations.values()].every((generation) => generation.pending.size === 0 && generation.state === "active"),
      discoverClientIds: () => subscriptionClientIds("discover"),
      autoAttachClientIds: () => subscriptionClientIds("autoAttach"),
      downloadClientIds: () => subscriptionClientIds("downloads"),
      noteDetached,
      noteRemoved(value) {
        const tabId = tabIdFrom(value);
        noteDetached(tabId);
        navigationRevisions.delete(tabId);
        for (const [id, pause] of scopedPauses) if (pause.tabId === tabId) scopedPauses.delete(id);
        void saveControls().catch(() => {});
      },
      noteNavigated(value) {
        const tabId = tabIdFrom(value);
        drafts?.invalidate(c => c.tabId === tabId, 'DOCUMENT_CHANGED', true);
        navigationRevisions.set(tabId, (navigationRevisions.get(tabId) ?? 0) + 1);
        for (const pause of scopedPauses.values()) if (pause.tabId === tabId) pause.observation = undefined;
        bumpOverlayEpoch(tabId);
        glowCssTabs.delete(tabId);
        lastOverlayRefresh.delete(tabId);
        const timer = overlayTimers.get(tabId);
        if (timer) {
          clearTimeout(timer);
          overlayTimers.delete(tabId);
        }
      },
      isAttached(value) {
        return attachedTabs.has(tabIdFrom(value));
      },
      shouldEmitTargetEvents(clientId) {
        return clientId === undefined ? subscriptionClientIds("discover").length > 0 : clients.get(clientKey(clientId))?.discover === true;
      },
      shouldAutoAttach(clientId) {
        return clientId === undefined ? subscriptionClientIds("autoAttach").length > 0 : clients.get(clientKey(clientId))?.autoAttach === true;
      },
    };
  }

  root.RawEdgeBridgeCore = { createBridgeExecutor, serializableTab, sessionIdFor, tabIdFrom, targetInfo };
})(globalThis);
