import { activeAnomaly, type ClientState, rumorVisible, type Store } from '../store';
import { createAnomalyPanel } from './anomaly-panel';
import { createDial } from './dial';
import { type Component, changed } from './dom';
import { createNotices } from './notices';
import { createOnAir } from './on-air';
import { createPowerSwitch } from './power';
import { createRumorBand } from './rumor-band';
import { createStation } from './station';
import { createStatusBar } from './status-bar';
import { createSubmitForm } from './submit-form';

export interface AppOptions {
  // Called once from the power button's click (a user gesture).
  onPowerOn: () => void;
}

// Builds the screen once and then updates components from store changes only.
export function mountApp(root: HTMLElement, store: Store, options: AppOptions): () => void {
  let powered = false;
  const rumorBand = createRumorBand(() => powered);
  const components: Component[] = [
    createStatusBar(),
    createDial(store),
    createStation(store),
    createAnomalyPanel(),
    createOnAir(),
    createSubmitForm(store),
    createNotices(),
  ];
  const power = createPowerSwitch(() => {
    powered = true;
    restartClock();
    options.onPowerOn();
  });

  const radio = document.createElement('main');
  radio.className = 'radio';
  radio.append(...components.map((component) => component.element));
  root.replaceChildren(rumorBand.element, radio, power.element);
  const ticking = [rumorBand, ...components];

  // One animation-frame clock for everything that ends by time alone
  // (anomalies, rumors). It runs only while one of them may still be showing.
  let frame: number | null = null;

  function tick(): void {
    frame = null;
    const state = store.getState();
    const nowMs = Date.now();
    for (const component of ticking) component.tick?.(state, nowMs);
    // One weak whole-screen effect per anomaly kind (see style.css).
    const kind = activeAnomaly(state, nowMs)?.kind ?? '';
    if (radio.dataset.anomaly !== kind) radio.dataset.anomaly = kind;
    if (activeAnomaly(state, nowMs) || (powered && rumorVisible(state.rumor, nowMs))) {
      frame = requestAnimationFrame(tick);
    }
  }

  function restartClock(): void {
    if (frame !== null) cancelAnimationFrame(frame);
    tick();
  }

  const render = (state: ClientState, previous: ClientState | null) => {
    for (const component of components) component.update(state, previous);
    if (changed(state, previous, 'anomaly', 'rumor')) restartClock();
  };
  render(store.getState(), null);
  const unsubscribe = store.subscribe(render);

  return () => {
    unsubscribe();
    if (frame !== null) cancelAnimationFrame(frame);
    for (const component of ticking) component.dispose?.();
  };
}
