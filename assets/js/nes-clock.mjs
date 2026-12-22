// JSNES 3.1.0 runs 3 PPU dots per CPU cycle. Extend only the blank line
// after the visible picture and before VBlank, leaving all 240 image lines
// and the number of frame interrupts per second unchanged.
const extraCycles = 240 * 341 / 3;

export function enableOverclock(nes) {
  const { ppu, papu, cpu } = nes;
  const clock = { enabled: true };
  const nextLine = ppu._nextLine;
  ppu._nextLine = function () {
    nextLine.call(this);
    if (!clock.enabled || this.line !== 240) return;
    this.dot = -3 * extraCycles;
    // Keep the APU on the original time base. JSNES schedules both of
    // these timestamps in absolute CPU cycles, including its audio DMA.
    papu.catchUp(cpu.cycles);
    papu.lastCycle += extraCycles;
    papu.nextEventCycle += extraCycles;
  };
  return clock;
}
