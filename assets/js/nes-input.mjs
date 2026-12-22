// Bind physical keys to JSNES ports. JSNES clocks TURBO_A/B on each emulated frame.
const bindings = new Map([
  ['KeyW', [1, 'UP']], ['KeyS', [1, 'DOWN']], ['KeyA', [1, 'LEFT']], ['KeyD', [1, 'RIGHT']],
  ['KeyJ', [1, 'A']], ['KeyK', [1, 'B']], ['KeyU', [1, 'TURBO_A']], ['KeyI', [1, 'TURBO_B']],
  ['Digit1', [1, 'SELECT']], ['Digit2', [1, 'START']],
  ['Enter', [1, 'START']], ['ShiftLeft', [1, 'SELECT']], ['ShiftRight', [1, 'SELECT']],
  ['ArrowUp', [2, 'UP']], ['ArrowDown', [2, 'DOWN']], ['ArrowLeft', [2, 'LEFT']], ['ArrowRight', [2, 'RIGHT']],
  ['Numpad1', [2, 'A']], ['Numpad2', [2, 'B']], ['Numpad4', [2, 'TURBO_A']], ['Numpad5', [2, 'TURBO_B']],
  ['Numpad7', [2, 'SELECT']], ['Numpad8', [2, 'START']],
  ['Digit4', [2, 'TURBO_A']], ['Digit5', [2, 'TURBO_B']],
]);
const swappedButtons = { A: 'B', B: 'A', TURBO_A: 'TURBO_B', TURBO_B: 'TURBO_A' };

export function createNesInput({ buttonDown, buttonUp }) {
  const layout = new Map(bindings);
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
    const binding = layout.get(code);
    if (!binding) return false;
    action(...binding, code);
    return true;
  }

  return {
    actionKeys(port) {
      const keys = {};
      for (const [code, [player, name]] of layout) {
        if (player === port && swappedButtons[name] && !keys[name]) {
          keys[name] = code.replace(/^(Key|Numpad)/, '');
        }
      }
      return keys;
    },
    setSwapped(port, enabled) {
      for (const [code, [player, name]] of bindings) {
        if (player !== port || !swappedButtons[name]) continue;
        const previous = layout.get(code)[1];
        const next = enabled ? swappedButtons[name] : name;
        if (previous === next) continue;
        layout.set(code, [port, next]);
        // Move only this physical key. Touch input still follows its visible label.
        if (held.get(port).get(previous)?.has(code)) {
          release(port, previous, code);
          press(port, next, code);
        }
      }
    },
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

// This title menu accepts only a new SELECT edge on the last tick of its
// 16-frame countdown. Read the timer without changing the game or its clock.
export function createMenuInput(nes, Controller, timedSelect) {
  const ram = nes.cpu.mem;
  const inMenu = () => timedSelect && ram[0x770] === 0 && ram[0x772] === 3;
  let selectQueued = false;
  let startQueued = false;
  function reset() {
    selectQueued = startQueued = false;
  }
  return {
    buttonDown(port, name) {
      if (port === 1 && name === 'SELECT' && inMenu()) {
        selectQueued = true;
      } else if (port === 1 && name === 'START' && inMenu()) {
        // Sample even a sub-frame Enter tap, after any pending player selection.
        startQueued = true;
      } else {
        nes.buttonDown(port, Controller[`BUTTON_${name}`]);
      }
    },
    buttonUp(port, name) {
      nes.buttonUp(port, Controller[`BUTTON_${name}`]);
    },
    frame() {
      if (!inMenu()) reset();
      let pulse;
      if (selectQueued && ram[0x780] === 1) {
        pulse = Controller.BUTTON_SELECT;
        selectQueued = false;
      } else if (!selectQueued && startQueued) {
        pulse = Controller.BUTTON_START;
        startQueued = false;
      }
      if (pulse === undefined) return nes.frame();
      nes.buttonDown(1, pulse);
      try { nes.frame(); } finally { nes.buttonUp(1, pulse); }
    },
    reset,
  };
}
