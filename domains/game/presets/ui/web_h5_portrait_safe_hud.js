/**
 * Portrait-mobile & landscape-PC safe-area HUD mount with touch pointer binding
 * and responsive keyboard hint strip. Zero external assets or CDN dependencies.
 */
export function mountDualPlatformHud(container, inputStack, callbacks = {}) {
  const root = document.createElement("div");
  root.className = "af-hud-root";
  root.style.cssText =
    "position:fixed;inset:0;pointer-events:none;font-family:system-ui,-apple-system,sans-serif;color:#fff;user-select:none;";

  root.innerHTML = `
    <div style="position:absolute;top:max(12px,env(safe-area-inset-top));left:14px;right:14px;display:flex;justify-content:space-between;align-items:center;gap:8px;">
      <div data-af-hud="status" style="background:rgba(12,16,28,.72);padding:6px 12px;border-radius:10px;font-weight:700;font-size:14px;">READY</div>
      <div data-af-hud="speed" style="background:rgba(12,16,28,.72);padding:6px 12px;border-radius:10px;font-weight:700;font-size:14px;">0 KM/H</div>
    </div>
    <div style="position:absolute;bottom:max(16px,env(safe-area-inset-bottom));left:14px;right:14px;display:flex;justify-content:space-between;align-items:flex-end;">
      <div style="display:flex;gap:10px;pointer-events:auto;">
        <button data-af-act="left" style="width:58px;height:58px;border-radius:16px;border:2px solid rgba(255,255,255,.35);background:rgba(18,24,42,.78);color:#fff;font-size:20px;font-weight:800;">◀</button>
        <button data-af-act="right" style="width:58px;height:58px;border-radius:16px;border:2px solid rgba(255,255,255,.35);background:rgba(18,24,42,.78);color:#fff;font-size:20px;font-weight:800;">▶</button>
      </div>
      <div style="display:flex;gap:10px;pointer-events:auto;">
        <button data-af-act="drift" style="padding:0 16px;height:54px;border-radius:16px;border:2px solid rgba(255,210,90,.6);background:rgba(48,32,12,.82);color:#ffd56a;font-weight:800;">DRIFT</button>
        <button data-af-act="nitro" style="padding:0 16px;height:54px;border-radius:16px;border:2px solid rgba(255,110,80,.7);background:rgba(82,20,18,.84);color:#ffb49e;font-weight:800;">BOOST</button>
      </div>
    </div>
  `;

  const bindBtn = (el) => {
    const act = el.getAttribute("data-af-act");
    const down = (ev) => {
      ev.preventDefault();
      inputStack.press(act);
    };
    const up = (ev) => {
      ev.preventDefault();
      inputStack.release(act);
    };
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener("pointerleave", up);
  };
  root.querySelectorAll("[data-af-act]").forEach(bindBtn);
  container.appendChild(root);

  const statusEl = root.querySelector('[data-af-hud="status"]');
  const speedEl = root.querySelector('[data-af-hud="speed"]');
  return {
    update(telemetry) {
      if (statusEl && telemetry.statusText) statusEl.textContent = telemetry.statusText;
      if (speedEl && typeof telemetry.speed === "number") {
        speedEl.textContent = `${Math.round(Math.abs(telemetry.speed) * 3.6)} KM/H`;
      }
    },
    destroy() {
      root.remove();
      callbacks.onDestroy?.();
    },
  };
}
