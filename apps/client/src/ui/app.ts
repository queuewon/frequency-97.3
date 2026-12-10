import type { ClientState, Store } from '../store';
import { createDial } from './dial';
import type { Component } from './dom';
import { createNotices } from './notices';
import { createOnAir } from './on-air';
import { createPowerSwitch } from './power';
import { createStation } from './station';
import { createStatusBar } from './status-bar';
import { createSubmitForm } from './submit-form';

export interface AppOptions {
  // Called once from the power button's click (a user gesture).
  onPowerOn: () => void;
}

// Builds the screen once and then updates components from store changes only.
export function mountApp(root: HTMLElement, store: Store, options: AppOptions): () => void {
  const components: Component[] = [
    createStatusBar(),
    createDial(store),
    createStation(store),
    createOnAir(),
    createSubmitForm(store),
    createNotices(),
  ];
  const power = createPowerSwitch(options.onPowerOn);

  const radio = document.createElement('main');
  radio.className = 'radio';
  radio.append(...components.map((component) => component.element));
  root.replaceChildren(radio, power.element);

  const render = (state: ClientState, previous: ClientState | null) => {
    for (const component of components) component.update(state, previous);
  };
  render(store.getState(), null);
  const unsubscribe = store.subscribe(render);

  return () => {
    unsubscribe();
    for (const component of components) component.dispose?.();
  };
}
