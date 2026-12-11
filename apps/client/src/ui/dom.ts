import type { ClientState } from '../store';

export interface ElementOptions {
  className?: string;
  text?: string;
  attrs?: Record<string, string>;
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: ElementOptions = {},
  children: readonly Node[] = [],
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (options.className) element.className = options.className;
  if (options.text !== undefined) element.textContent = options.text;
  for (const [name, value] of Object.entries(options.attrs ?? {})) {
    element.setAttribute(name, value);
  }
  element.append(...children);
  return element;
}

// Write only when the value differs, so untouched nodes are never re-laid out.
export function setText(element: Element, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

export function setHidden(element: HTMLElement, hidden: boolean): void {
  if (element.hidden !== hidden) element.hidden = hidden;
}

export function setDisabled(
  element: HTMLButtonElement | HTMLInputElement | HTMLTextAreaElement,
  disabled: boolean,
): void {
  if (element.disabled !== disabled) element.disabled = disabled;
}

// A piece of the screen. update() gets the previous state (null on the first
// render) and touches only the nodes whose slice of state changed.
// tick() is for time-based display (anomalies and rumors end with no state
// change): the app calls it every animation frame while one may be running,
// and once more right after it is replaced or cleared. It must only write
// what differs (setText, classList.toggle, ...).
export interface Component {
  readonly element: HTMLElement;
  update(state: ClientState, previous: ClientState | null): void;
  tick?(state: ClientState, nowMs: number): void;
  dispose?(): void;
}

export function changed<K extends keyof ClientState>(
  state: ClientState,
  previous: ClientState | null,
  ...keys: K[]
): boolean {
  return previous === null || keys.some((key) => state[key] !== previous[key]);
}
