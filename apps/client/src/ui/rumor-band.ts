import { type ClientState, rumorVisible } from '../store';
import { type Component, h, setHidden, setText } from './dom';

const GLITCH_CHARS = '▒░▓█';
const GLITCH_RATE = 0.14;
const GLITCH_INTERVAL_MS = 80;

// Replaces a few characters with block glyphs (spaces stay) for a broken-signal look.
function corrupt(text: string): string {
  return Array.from(text, (char) =>
    char !== ' ' && Math.random() < GLITCH_RATE
      ? GLITCH_CHARS[Math.floor(Math.random() * GLITCH_CHARS.length)]
      : char,
  ).join('');
}

// Band at the top of the screen for a global rumor, whatever the frequency.
// Hidden until the radio is powered on. Driven by tick() only.
export function createRumorBand(isPowered: () => boolean): Component {
  const text = h('span', { className: 'rumor-text' });
  const element = h('div', { className: 'rumor-band', attrs: { role: 'status' } }, [text]);
  element.hidden = true;
  let lastGlitchMs = 0;

  return {
    element,
    update() {
      // Visibility depends on time; see tick().
    },
    tick(state: ClientState, nowMs: number) {
      const { rumor } = state;
      const visible = isPowered() && rumorVisible(rumor, nowMs);
      setHidden(element, !visible);
      if (!visible || !rumor) return;
      if (nowMs - lastGlitchMs < GLITCH_INTERVAL_MS && text.textContent !== '') return;
      lastGlitchMs = nowMs;
      setText(text, corrupt(`…${rumor.frequencyHint} ${rumor.message}`));
    },
  };
}
