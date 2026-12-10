import { h } from './dom';

export interface PowerSwitch {
  readonly element: HTMLElement;
}

// Overlay with the "전원 ON" button. Audio may only start from a user gesture,
// so the radio stays off until this click.
export function createPowerSwitch(onPowerOn: () => void): PowerSwitch {
  const button = h('button', {
    className: 'btn btn-power',
    text: '전원 ON',
    attrs: { type: 'button' },
  });
  const element = h('div', { className: 'power-overlay' }, [
    h('div', { className: 'power-box' }, [
      h('p', { className: 'power-title', text: 'FREQUENCY' }),
      h('p', { className: 'hint', text: '라디오를 켜면 소리가 납니다' }),
      button,
    ]),
  ]);
  button.addEventListener('click', () => {
    element.hidden = true;
    onPowerOn();
  });
  return { element };
}
