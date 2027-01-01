/**
 * Deterministic SOCD input stack (last-input-wins by default) unifying
 * keyboard and touch pointer buttons with clean blur/reset release.
 */
export function createSocdInputStack(options = {}) {
  const policy = options.socdPolicy ?? "last_input_wins";
  const horizontalStack = [];
  const verticalStack = [];
  const held = new Set();

  const pushUnique = (stack, dir) => {
    const idx = stack.indexOf(dir);
    if (idx !== -1) stack.splice(idx, 1);
    stack.push(dir);
  };
  const remove = (stack, dir) => {
    const idx = stack.indexOf(dir);
    if (idx !== -1) stack.splice(idx, 1);
  };

  function resolveAxis(stack) {
    if (stack.length === 0) return 0;
    if (policy === "neutral" && stack.includes(-1) && stack.includes(1)) return 0;
    if (policy === "first_input_wins") return stack[0];
    return stack[stack.length - 1];
  }

  return {
    press(action) {
      held.add(action);
      if (action === "left") pushUnique(horizontalStack, -1);
      else if (action === "right") pushUnique(horizontalStack, 1);
      else if (action === "up") pushUnique(verticalStack, 1);
      else if (action === "down") pushUnique(verticalStack, -1);
    },
    release(action) {
      held.delete(action);
      if (action === "left") remove(horizontalStack, -1);
      else if (action === "right") remove(horizontalStack, 1);
      else if (action === "up") remove(verticalStack, 1);
      else if (action === "down") remove(verticalStack, -1);
    },
    clearAll() {
      held.clear();
      horizontalStack.length = 0;
      verticalStack.length = 0;
    },
    snapshot() {
      return {
        steer: resolveAxis(horizontalStack),
        throttleAxis: resolveAxis(verticalStack),
        accel: held.has("accel") || held.has("up"),
        brake: held.has("brake") || held.has("down"),
        drift: held.has("drift"),
        nitro: held.has("nitro"),
        active: [...held],
      };
    },
  };
}
