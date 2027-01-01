// SPDX-License-Identifier: MIT

/** Mount over the viewport. Analog Y is positive up, matching SOCD throttleAxis. */
export function createVirtualJoystick(container, inputStack, options = {}) {
  const {
    radius = 52,
    deadzone = 0.16,
    emitDigitalSocd = true,
    side = "left",
    safeBottomPx = 22,
  } = options;
  const doc = container.ownerDocument;
  const view = doc.defaultView;
  const travel = Number.isFinite(radius) ? Math.max(1, radius) : 52;
  const threshold = Number.isFinite(deadzone) ? Math.min(0.99, Math.max(0, deadzone)) : 0.16;
  const margin = Number.isFinite(safeBottomPx) ? Math.max(0, safeBottomPx) : 22;
  const edge = side === "right" ? "right" : "left";
  const pad = doc.createElement("div");
  const thumb = doc.createElement("div");
  pad.style.cssText =
    "position:fixed;touch-action:none;user-select:none;pointer-events:auto;box-sizing:border-box;border-radius:50%;border:1px solid rgba(255,255,255,.45);background:rgba(0,0,0,.24);";
  pad.style.width = pad.style.height = `${travel * 2}px`;
  pad.style[edge] = "16px";
  pad.style[edge] = `max(16px, env(safe-area-inset-${edge}))`;
  pad.style.bottom = `${margin}px`;
  pad.style.bottom = `calc(${margin}px + env(safe-area-inset-bottom, 0px))`;
  thumb.style.cssText =
    "position:absolute;top:30%;left:30%;width:40%;height:40%;border-radius:50%;background:rgba(255,255,255,.74);pointer-events:none;";
  pad.appendChild(thumb);
  container.appendChild(pad);

  let x = 0;
  let y = 0;
  let magnitude = 0;
  let angle = 0;
  let pointerId = null;
  let horizontal = null;
  let vertical = null;

  function setDirections(nextHorizontal, nextVertical) {
    if (!emitDigitalSocd || !inputStack) return;
    if (horizontal !== nextHorizontal) {
      if (horizontal) inputStack.release(horizontal);
      if (nextHorizontal) inputStack.press(nextHorizontal);
      horizontal = nextHorizontal;
    }
    if (vertical !== nextVertical) {
      if (vertical) inputStack.release(vertical);
      if (nextVertical) inputStack.press(nextVertical);
      vertical = nextVertical;
    }
  }

  function move(ev) {
    if (pointerId !== ev.pointerId) return;
    ev.preventDefault();
    const px = Number.isFinite(ev.clientX) ? ev.clientX : (ev.x ?? 0);
    const py = Number.isFinite(ev.clientY) ? ev.clientY : (ev.y ?? 0);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return;
    const bounds = pad.getBoundingClientRect();
    const dx = px - (bounds.left + bounds.width / 2);
    const dy = py - (bounds.top + bounds.height / 2);
    const distance = Math.hypot(dx, dy);
    const rawMagnitude = Math.min(1, distance / travel);
    magnitude = rawMagnitude > threshold ? (rawMagnitude - threshold) / (1 - threshold) : 0;
    x = magnitude ? (dx / distance) * magnitude : 0;
    y = magnitude ? (-dy / distance) * magnitude : 0;
    angle = magnitude ? Math.atan2(y, x) : 0;
    const scale = distance > travel ? travel / distance : 1;
    thumb.style.transform = `translate(${dx * scale}px, ${dy * scale}px)`;
    // Only emit an axis when it is meaningful relative to the stroke angle.
    setDirections(
      Math.abs(x) > magnitude * 0.35 ? (x > 0 ? "right" : "left") : null,
      Math.abs(y) > magnitude * 0.35 ? (y > 0 ? "up" : "down") : null,
    );
  }

  function reset() {
    const captured = pointerId;
    pointerId = null;
    x = y = magnitude = angle = 0;
    thumb.style.transform = "";
    setDirections(null, null);
    if (captured !== null && pad.hasPointerCapture?.(captured)) pad.releasePointerCapture(captured);
  }

  function down(ev) {
    if (pointerId !== null || (ev.button !== undefined && ev.button !== 0)) return;
    pointerId = ev.pointerId;
    try {
      pad.setPointerCapture?.(pointerId);
    } catch {
      // Window listeners cover releases in containers that reject pointer capture.
    }
    move(ev);
  }

  function moveOutside(ev) {
    if (!ev.defaultPrevented) move(ev);
  }

  function up(ev) {
    if (pointerId === ev.pointerId) reset();
  }

  function visibilityChanged() {
    if (doc.hidden || doc.visibilityState === "hidden") reset();
  }

  const listeners = [
    [pad, "pointerdown", down],
    [pad, "pointermove", move],
    [pad, "pointerup", up],
    [pad, "pointercancel", up],
    [pad, "lostpointercapture", up],
    [view, "pointermove", moveOutside],
    [view, "pointerup", up],
    [view, "pointercancel", up],
    [view, "blur", reset],
    [doc, "visibilitychange", visibilityChanged],
  ];
  for (const [target, event, handler] of listeners) target?.addEventListener(event, handler);

  return {
    getVector: () => ({ x, y, magnitude, angle, active: pointerId !== null }),
    reset,
    destroy() {
      reset();
      for (const [target, event, handler] of listeners) target?.removeEventListener(event, handler);
      pad.remove();
    },
  };
}
