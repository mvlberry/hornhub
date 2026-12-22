import { validateRom, romURL, readRomResponse, createRomLibrary, cartridgeProfile } from './nes-rom.mjs';
import { createNesInput, createMenuInput } from './nes-input.mjs';
import { enableOverclock } from './nes-clock.mjs';

const root = document.querySelector('[data-nes-player]');
if (root) setupPlayer(root);

function setupPlayer(player) {
  const page = player.closest('.games-page');
  const viewport = player.querySelector('.nes-viewport');
  const canvas = player.querySelector('canvas');
  const context = canvas.getContext('2d', { alpha: false });
  const status = page.querySelector('.nes-status');
  const hint = page.querySelector('.nes-format');
  const defaultHint = hint.textContent;
  const title = player.querySelector('[data-current-game]');
  const overlayTitle = player.querySelector('[data-overlay-title]');
  const overlayHint = player.querySelector('[data-overlay-hint]');
  const control = action => player.querySelector(`[data-action="${action}"]`);
  const libraryElement = page.querySelector('[data-rom-library]');
  const librarySelect = libraryElement.querySelector('[data-library-select]');
  const libraryPlay = libraryElement.querySelector('[data-library-play]');
  const libraryRefresh = libraryElement.querySelector('[data-library-refresh]');
  const libraryStatus = libraryElement.querySelector('[data-library-status]');
  const touchButtons = [...player.querySelectorAll('[data-nes-button]')];
  if (!window.jsnes || !context) {
    status.textContent = '模拟器加载失败，请刷新页面，或使用支持 Canvas 的现代浏览器。';
    status.dataset.error = 'true';
    libraryElement.dataset.state = 'error';
    libraryElement.setAttribute('aria-busy', 'false');
    libraryStatus.textContent = '模拟器未就绪，请刷新页面后重试。';
    libraryRefresh.disabled = true;
    return;
  }
  const { NES, Controller } = window.jsnes;
  const frame = context.createImageData(256, 240);
  const pixels = new Uint32Array(frame.data.buffer);
  let nes = null;
  let menuInput = null;
  let profile = {};
  let overclock = null;
  let overclockEnabled = true;
  let romData = null;
  let gameName = '';
  let running = false;
  let loading = false;
  let animation = 0;
  let previousTime = 0;
  let elapsed = 0;
  let loadSequence = 0;
  let request = null;
  let muted = false;
  let audioPlayback = null;
  let audioContext = null;
  let audioNode = null;
  let audioPromise = null;
  const sampleLeft = new Float32Array(256);
  const sampleRight = new Float32Array(256);
  let sampleCount = 0;

  function announce(message, error = false) {
    status.textContent = message;
    status.dataset.error = String(error);
  }
  function controls() {
    control('pause').disabled = !nes || loading;
    control('pause').textContent = nes && !running ? '继续' : '暂停';
    control('restart').disabled = !nes || loading;
    const clockButton = control('overclock');
    clockButton.hidden = !overclock || loading;
    clockButton.textContent = overclock?.enabled ? '超频已开' : '超频已关';
    clockButton.setAttribute('aria-pressed', String(!!overclock?.enabled));
    control('sound').disabled = !nes || loading;
    control('sound').textContent = muted ? '开启声音' : '关闭声音';
    control('sound').setAttribute('aria-pressed', String(!muted));
    touchButtons.forEach(button => { button.disabled = !running; });
  }
  function overlay(state, heading, hint) {
    player.dataset.state = state;
    overlayTitle.textContent = heading;
    overlayHint.textContent = hint;
  }
  function syncTouchButtons() {
    for (const button of touchButtons) {
      button.classList.toggle('is-held', input.isHeld(button.dataset.nesButton));
    }
  }
  const input = createNesInput({
    buttonDown(port, name) {
      menuInput.buttonDown(port, name);
      if (port === 1) syncTouchButtons();
    },
    buttonUp(port, name) {
      menuInput.buttonUp(port, name);
      if (port === 1) syncTouchButtons();
    },
  });
  const { release } = input;
  function updateLayout(port, swapped) {
    input.setSwapped(port, swapped);
    if (port === 1) player.querySelector('.nes-action-buttons').classList.toggle('is-swapped', swapped);
    const keys = input.actionKeys(port);
    for (const key of page.querySelectorAll(`[data-port="${port}"] [data-button]`)) {
      key.textContent = keys[key.dataset.button];
    }
    const describe = ({ A, B, TURBO_A, TURBO_B }) => `${A}、${B} 为 A、B，${TURBO_A}、${TURBO_B} 为连发 A、B。`;
    viewport.setAttribute('aria-label', '游戏画面。1P 用 WASD 移动，主键盘 1 选择、2 开始，' +
      describe(input.actionKeys(1)) + '2P 用方向键移动，小键盘 7 选择、8 开始，小键盘 ' +
      describe(input.actionKeys(2)) + '空格暂停或继续。');
  }
  for (const toggle of page.querySelectorAll('[data-swap]')) {
    const port = Number(toggle.dataset.swap);
    // Store the physical A key so changing a default never flips a saved layout.
    const preference = `nes.keyA.${port}`;
    const { A, B } = input.actionKeys(port);
    try {
      const saved = localStorage.getItem(preference);
      if (saved === null) {
        // The old switch was relative to J/K for 1P and 1/2 for 2P.
        const previous = localStorage.getItem(`nes.swapAB.${port}`);
        toggle.checked = previous === (port === 1 ? 'false' : 'true');
      } else {
        toggle.checked = saved === B;
      }
    } catch { /* Storage is optional. */ }
    updateLayout(port, toggle.checked);
    toggle.addEventListener('change', () => {
      updateLayout(port, toggle.checked);
      try { localStorage.setItem(preference, toggle.checked ? B : A); } catch { /* Keep the in-memory layout. */ }
      if (running) viewport.focus({ preventScroll: true });
    });
  }
  function releaseAll() {
    input.releaseAll();
    menuInput?.reset();
  }
  function stopAudio() {
    audioPlayback = null;
    sampleCount = 0;
    audioNode?.port.postMessage({ reset: true });
    audioContext?.suspend().catch(() => {});
  }
  function pause(report = true) {
    running = false;
    cancelAnimationFrame(animation);
    animation = 0;
    releaseAll();
    stopAudio();
    if (nes && !loading) {
      overlay('paused', '游戏已暂停', '点击「继续」或在画面内按空格，回到游戏。');
      if (report) announce(`${gameName} · 已暂停`);
    }
    controls();
  }
  function flushSamples() {
    if (!audioNode || !sampleCount) return;
    audioNode.port.postMessage({ left: sampleLeft.slice(0, sampleCount), right: sampleRight.slice(0, sampleCount) });
    sampleCount = 0;
  }
  function writeSample(left, right) {
    if (muted || !running || !audioNode) return;
    sampleLeft[sampleCount] = left;
    sampleRight[sampleCount++] = right;
    if (sampleCount === sampleLeft.length) flushSamples();
  }
  async function ensureAudio() {
    if (!audioPromise) {
      audioPromise = (async () => {
        const Audio = window.AudioContext || window.webkitAudioContext;
        if (!Audio) throw new Error('Audio unavailable');
        audioContext = new Audio({ sampleRate: 48000, latencyHint: 'interactive' });
        if (!audioContext.audioWorklet) throw new Error('AudioWorklet unavailable');
        await audioContext.audioWorklet.addModule(player.dataset.audioWorklet);
        audioNode = new AudioWorkletNode(audioContext, 'nes-audio-queue', { outputChannelCount: [2] });
        audioNode.connect(audioContext.destination);
      })().catch(error => {
        audioContext?.close().catch(() => {});
        audioContext = audioNode = audioPromise = null;
        throw error;
      });
    }
    // Resume within the user's gesture, without waiting for the worklet or ROM download.
    await Promise.all([audioPromise, audioContext?.resume()]);
  }
  function playAudio() {
    if (muted || audioPlayback) return;
    const playback = ensureAudio();
    audioPlayback = playback;
    playback.catch(() => {
      if (audioPlayback !== playback) return;
      stopAudio();
      muted = true;
      controls();
      if (running) announce('声音暂不可用，可点击「开启声音」重试。', true);
    });
  }
  function tick(time) {
    if (!running) return;
    if (!previousTime) previousTime = time - 1000 / 60;
    elapsed += Math.min(time - previousTime, 50);
    previousTime = time;
    try {
      while (elapsed >= 1000 / 60) { menuInput.frame(); elapsed -= 1000 / 60; }
      flushSamples();
    } catch {
      pause(false);
      overlay('error', '这盘卡带暂时无法运行', '可尝试重新开始，或从卡带架选择其他游戏。');
      announce('游戏运行异常，请重新开始或选择其他游戏。', true);
      return;
    }
    animation = requestAnimationFrame(tick);
  }
  function start() {
    if (!nes || loading || running) return;
    if (document.hidden || !document.hasFocus()) { pause(); return; }
    running = true;
    previousTime = elapsed = 0;
    overlay('running', '', '');
    announce(`${gameName} · 正在运行${muted ? '（静音）' : ''}`);
    controls();
    viewport.focus({ preventScroll: true });
    playAudio();
    animation = requestAnimationFrame(tick);
  }
  function install(bytes, name, settings) {
    validateRom(bytes);
    const candidate = new NES({
      sampleRate: 48000,
      onFrame(buffer) {
        for (let i = 0; i < pixels.length; i++) pixels[i] = 0xff000000 | buffer[i];
        context.putImageData(frame, 0, 0);
      },
      onAudioSample: writeSample,
    });
    try { candidate.loadROM(bytes); } catch { throw new Error('这款游戏暂不兼容，请从卡带架选择其他游戏。'); }
    // This revision reads an uninitialized world index on boot (0xff becomes 0-1).
    if (settings.timedSelect) candidate.cpu.mem.fill(0, 0, 0x800);
    overclock = settings.overclock ? enableOverclock(candidate) : null;
    if (overclock) overclock.enabled = overclockEnabled;
    profile = settings;
    menuInput = createMenuInput(candidate, Controller, settings.timedSelect);
    nes = candidate;
    romData = bytes;
    gameName = name;
    title.textContent = name;
    hint.textContent = settings.hint || defaultHint;
  }
  async function load(read, name) {
    const sequence = ++loadSequence;
    request?.abort();
    request = new AbortController();
    const controller = request;
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 20000);
    pause(false);
    loading = true;
    playAudio();
    overlay('loading', '正在读取卡带', '稍等片刻，八位世界就要开始了。');
    announce('正在加载游戏…');
    controls();
    try {
      const bytes = await read(controller.signal);
      const settings = await cartridgeProfile(bytes);
      if (sequence !== loadSequence) return;
      if (controller.signal.aborted) throw new DOMException('ROM reading aborted', 'AbortError');
      install(bytes, name, settings);
      loading = false;
      start();
    } catch (error) {
      if (sequence !== loadSequence) return;
      controller.abort();
      stopAudio();
      loading = false;
      overlay('error', '卡带没有读出来', nes ? '上一盘游戏还在，可以点击「继续」，或从卡带架选择其他游戏。' : '请刷新列表重试，或从卡带架选择其他游戏。');
      const message = timedOut ? '加载超时，请检查网络后重试。' : error.name === 'TypeError' ? '无法加载游戏，请检查网络后重试。' : error.message;
      announce(message, true);
    } finally {
      clearTimeout(timeout);
      if (sequence === loadSequence) { loading = false; controls(); }
    }
  }
  let selectedGameURL = '';
  let libraryGames = new Map();
  const library = createRomLibrary({
    directory: libraryElement.dataset.directory,
    base: document.baseURI,
    onChange({ state, games, message }) {
      libraryElement.dataset.state = state;
      libraryElement.setAttribute('aria-busy', String(state === 'loading'));
      libraryRefresh.disabled = state === 'loading';
      librarySelect.disabled = state !== 'ready';
      libraryPlay.disabled = state !== 'ready';
      player.querySelectorAll('[data-action="choose"]').forEach(button => { button.disabled = state === 'loading'; });
      if (state === 'ready') {
        libraryGames = new Map(games.map(game => [game.url, game]));
        const options = games.map(game => {
          const option = document.createElement('option');
          option.value = game.url;
          option.textContent = game.title;
          return option;
        });
        librarySelect.replaceChildren(...options);
        if (libraryGames.has(selectedGameURL)) librarySelect.value = selectedGameURL;
        selectedGameURL = librarySelect.value;
        libraryStatus.textContent = `共有 ${games.length} 盘卡带。选择后点击「开始游戏」。`;
      } else {
        libraryGames.clear();
        const option = document.createElement('option');
        option.value = '';
        option.textContent = state === 'loading' ? '正在读取游戏列表…' : state === 'empty' ? '暂无可用游戏' : '游戏列表暂不可用';
        librarySelect.replaceChildren(option);
        libraryStatus.textContent = state === 'loading' ? '正在读取游戏列表…' : state === 'empty' ? '卡带架还是空的，稍后刷新看看。' : message;
      }
    },
  });
  libraryRefresh.addEventListener('click', () => library.refresh());
  librarySelect.addEventListener('change', () => {
    selectedGameURL = librarySelect.value;
    libraryPlay.disabled = !libraryGames.has(selectedGameURL);
  });
  libraryPlay.addEventListener('click', () => {
    const game = libraryGames.get(librarySelect.value);
    if (!game) return;
    load(async signal => {
      const url = romURL(game.url, document.baseURI);
      const response = await fetch(url, { signal, mode: 'same-origin', credentials: 'same-origin', redirect: 'error' });
      return readRomResponse(response);
    }, game.title);
  });
  library.refresh();
  player.addEventListener('click', async event => {
    const button = event.target.closest('[data-action]');
    if (!button || button.disabled) return;
    switch (button.dataset.action) {
      case 'choose':
        if (running) pause();
        libraryElement.scrollIntoView({ behavior: 'smooth', block: 'center' });
        (librarySelect.disabled ? libraryRefresh : librarySelect).focus({ preventScroll: true });
        break;
      case 'pause': running ? pause() : start(); break;
      case 'restart':
        pause(false);
        try { install(romData, gameName, profile); start(); }
        catch { overlay('error', '这盘卡带暂时无法运行', '请从卡带架选择其他游戏。'); announce('重新开始失败，请选择其他游戏。', true); }
        break;
      case 'overclock':
        if (!overclock || loading) break;
        overclockEnabled = !overclock.enabled;
        overclock.enabled = overclockEnabled;
        controls();
        announce(`${gameName} · ${overclockEnabled ? '已开启超频' : '已恢复原速'}`);
        if (running) viewport.focus({ preventScroll: true });
        break;
      case 'sound':
        muted = !muted;
        controls();
        if (muted) stopAudio();
        else if (running) playAudio();
        announce(`${gameName} · ${muted ? '声音已关闭' : '声音已开启'}`);
        if (running) viewport.focus({ preventScroll: true });
        break;
      case 'fullscreen':
        try { if (document.fullscreenElement) await document.exitFullscreen(); else await player.requestFullscreen(); }
        catch { announce('当前浏览器不支持全屏，可以继续在页面内游玩。'); }
        if (running) viewport.focus({ preventScroll: true });
        break;
    }
  });
  const interactive = target => target.closest('button, input, a, select, textarea');
  player.addEventListener('keydown', event => {
    if (interactive(event.target) || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    if (event.code === 'Space' && nes && !loading) {
      event.preventDefault();
      if (!event.repeat) running ? pause() : start();
    } else if (running && input.keyDown(event.code)) {
      event.preventDefault();
    }
  });
  window.addEventListener('keyup', event => input.keyUp(event.code));
  viewport.addEventListener('pointerdown', () => viewport.focus({ preventScroll: true }));
  viewport.addEventListener('blur', releaseAll);
  touchButtons.forEach(button => {
    const name = button.dataset.nesButton;
    button.addEventListener('pointerdown', event => {
      if (!running || event.button > 0) return;
      event.preventDefault();
      button.setPointerCapture(event.pointerId);
      input.press(name, `pointer-${event.pointerId}`);
    });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      button.addEventListener(type, event => release(name, `pointer-${event.pointerId}`));
    }
    button.addEventListener('keydown', event => {
      if (running && ['Enter', 'Space'].includes(event.code)) { event.preventDefault(); input.press(name, `touch-key-${event.code}`); }
    });
    button.addEventListener('keyup', event => {
      if (['Enter', 'Space'].includes(event.code)) { event.preventDefault(); release(name, `touch-key-${event.code}`); }
    });
    button.addEventListener('blur', () => { release(name, 'touch-key-Enter'); release(name, 'touch-key-Space'); });
  });
  window.addEventListener('blur', () => { if (running) pause(); else releaseAll(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden && running) pause(); });
  document.addEventListener('fullscreenchange', () => { control('fullscreen').textContent = document.fullscreenElement ? '退出全屏' : '全屏'; });
  window.addEventListener('pagehide', event => {
    library.cancel();
    ++loadSequence;
    request?.abort();
    loading = false;
    pause(false);
    if (!nes) overlay('empty', '选一盘游戏', '从上方卡带架选择游戏，再点击「开始游戏」。');
    if (!event.persisted) audioContext?.close().catch(() => {});
  });
  window.addEventListener('pageshow', event => { if (event.persisted) library.refresh(); });
  control('fullscreen').disabled = !player.requestFullscreen;
  controls();
}
