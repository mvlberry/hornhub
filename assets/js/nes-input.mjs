// Bind physical keys to JSNES ports. JSNES clocks TURBO_A/B on each emulated frame.
const bindings = new Map([
  ['KeyW', [1, 'UP']], ['KeyS', [1, 'DOWN']], ['KeyA', [1, 'LEFT']], ['KeyD', [1, 'RIGHT']],
  ['KeyJ', [1, 'A']], ['KeyK', [1, 'B']], ['KeyU', [1, 'TURBO_A']], ['KeyI', [1, 'TURBO_B']],
  ['Enter', [1, 'START']], ['ShiftLeft', [1, 'SELECT']], ['ShiftRight', [1, 'SELECT']],
  ['ArrowUp', [2, 'UP']], ['ArrowDown', [2, 'DOWN']], ['ArrowLeft', [2, 'LEFT']], ['ArrowRight', [2, 'RIGHT']],
]);
for (const prefix of ['Digit', 'Numpad']) {
  bindings.set(prefix + '1', [2, 'A']);
  bindings.set(prefix + '2', [2, 'B']);
  bindings.set(prefix + '4', [2, 'TURBO_A']);
  bindings.set(prefix + '5', [2, 'TURBO_B']);
}

export function createNesInput({ buttonDown, buttonUp }) {
  const held = new Map([[1, new Map()], [2, new Map()]]);

  // A touch and a key (or two numeric keys) can hold the same button.
  function press(port, name, source) {
    const buttons = held.get(port);
    if (buttons.has(name)) {
      buttons.get(name).add(source);
      return;
    }
    buttons.set(name, new Set([source]));
    buttonDown(port, name);
  }

  function release(port, name, source) {
    const buttons = held.get(port);
    const sources = buttons.get(name);
    if (!sources?.delete(source) || sources.size) return;
    buttons.delete(name);
    buttonUp(port, name);
  }

  function key(code, action) {
    const binding = bindings.get(code);
    if (!binding) return false;
    action(...binding, code);
    return true;
  }

  return {
    keyDown: code => key(code, press),
    keyUp: code => key(code, release),
    press: (name, source) => press(1, name, source),
    release: (name, source) => release(1, name, source),
    isHeld: name => held.get(1).has(name) || held.get(1).has('TURBO_' + name),
    releaseAll() {
      for (const [port, buttons] of held) {
        for (const name of buttons.keys()) {
          buttons.delete(name);
          buttonUp(port, name);
        }
      }
    },
  };
}
