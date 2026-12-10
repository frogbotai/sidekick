// @vitest-environment happy-dom
// @vitest-environment-options { "url": "https://example.com/form", "settings": { "disableIframePageLoading": true } }
import { describe, expect, it } from 'vitest';

import type { RecordedStep } from '../../protocol';
import { fakePage, fakeTabs } from '../worker/fakes';
import { createRecordings } from '../worker/recordings';
import { setup, unwrap, useContentDom } from './harness';

useContentDom();

function byId(id: string) {
  const element = document.getElementById(id);

  if (!element) throw new Error(`No #${id}`);

  return element;
}

function field(id: string) {
  const element = byId(id);

  if (!(element instanceof HTMLInputElement)) throw new Error(`#${id} isn’t an input`);

  return element;
}

function trusted<T extends Event>(event: T) {
  Object.defineProperty(event, 'isTrusted', { value: true });

  return event;
}

function input(element: Element) {
  element.dispatchEvent(trusted(new Event('input', { bubbles: true, composed: true })));
}

function type(target: HTMLInputElement, value: string) {
  target.value = value;
  input(target);
}

function click(element: Element) {
  element.dispatchEvent(
    trusted(new MouseEvent('click', { bubbles: true, composed: true, detail: 1 })),
  );
}

async function recording() {
  const context = setup();

  unwrap(await context.handlers['page.record']({ on: true }));

  const steps = () => context.worker.step.mock.calls.map(([step]: [RecordedStep]) => step);

  const recorded = async () => {
    const recordings = createRecordings({
      page: fakePage([]),
      tabs: fakeTabs(
        [],
        [{ id: 1, windowId: 1, groupId: -1, url: 'https://example.com/', title: '', active: true }],
      ),
    });

    await recordings.start(1);

    for (const [value] of context.worker.secret.mock.calls) recordings.secret(1, value);

    for (const step of steps()) recordings.step(1, 0, step);

    return recordings.stop(1);
  };

  return { steps, recorded };
}

function swapOnClick(button: Element, from: string, make: () => HTMLInputElement) {
  button.addEventListener('click', () => {
    const shown = make();

    shown.value = field(from).value;
    field(from).replaceWith(shown);
  });
}

describe('secret fields without type=password or autocomplete (PR #56 re-check)', () => {
  it('A: keeps a password secret when Show swaps in a text input with another label', async () => {
    document.body.innerHTML = `
      <form aria-label="Sign in">
        <span><input id="hidden" type="password" aria-label="Password"></span>
        <button id="show" type="button">Show</button>
      </form>`;

    const { steps } = await recording();

    type(field('hidden'), 'hunter');

    swapOnClick(byId('show'), 'hidden', () => {
      const shown = document.createElement('input');

      shown.id = 'shown';
      shown.setAttribute('aria-label', 'Password (visible)');

      return shown;
    });

    click(byId('show'));
    type(field('shown'), 'hunter2');

    expect(steps().filter((step) => step.kind === 'fill')).toEqual([
      expect.objectContaining({ redacted: true }),
      expect.objectContaining({ redacted: true }),
    ]);

    expect(JSON.stringify(steps())).not.toMatch(/hunter/);
  });

  it('A: keeps a swapped-in field secret when nothing about it says password', async () => {
    document.body.innerHTML = `
      <div><span><input id="hidden" type="password" aria-label="Secret"></span></div>
      <button id="show" type="button">Show</button>`;

    const { steps } = await recording();

    type(field('hidden'), 'hunter');

    swapOnClick(byId('show'), 'hidden', () => {
      const shown = document.createElement('input');

      shown.id = 'shown';
      shown.setAttribute('aria-label', 'Your word');

      return shown;
    });

    click(byId('show'));
    type(field('shown'), 'hunter2');

    expect(JSON.stringify(steps())).not.toMatch(/hunter/);
  });

  it('A: keeps a placeholder-only password secret after a Show swap outside a form', async () => {
    document.body.innerHTML = `<div><input id="a" type="password" placeholder="Password"></div><button id="show">Show</button>`;

    const { steps } = await recording();

    type(field('a'), 'hunter');

    swapOnClick(byId('show'), 'a', () => {
      const shown = document.createElement('input');

      shown.id = 'b';
      shown.placeholder = 'Password';

      return shown;
    });

    click(byId('show'));
    type(field('b'), 'hunter2');

    expect(JSON.stringify(steps())).not.toMatch(/hunter/);
  });

  it('B: redacts a one-time code field known only by its name, input mode and label', async () => {
    document.body.innerHTML = `
      <input id="otp" name="otp" inputmode="numeric" maxlength="6" aria-label="Verification code">
      <label>Enter the 2FA code <input id="tfa"></label>
      <input id="pin" name="userPin">`;

    const { steps } = await recording();

    type(field('otp'), '482913');
    type(field('tfa'), '771204');
    type(field('pin'), '9911');

    expect(steps().map((step) => step.redacted)).toEqual([true, true, true]);
    expect(JSON.stringify(steps())).not.toMatch(/482913|771204|9911/);
  });

  it('C: redacts card number, security code and expiry fields with no autocomplete', async () => {
    document.body.innerHTML = `
      <input id="cc" name="cardnumber" aria-label="Card number">
      <input id="cvc" name="cvc" placeholder="CVC">
      <label>Security code (CVV) <input id="cvv"></label>
      <input id="exp" name="exp-date" placeholder="MM / YY">
      <label>Expiration date <input id="expiry"></label>
      <select id="month" aria-label="Expiry month"><option>01</option><option>12</option></select>`;

    const { steps } = await recording();

    type(field('cc'), '4242424242424242');
    type(field('cvc'), '123');
    type(field('cvv'), '987');
    type(field('exp'), '12 / 29');
    type(field('expiry'), '11/30');
    input(byId('month'));

    expect(steps().map((step) => step.redacted)).toEqual([true, true, true, true, true, true]);
    expect(JSON.stringify(steps())).not.toMatch(/4242|123|987|29|11\/30/);
  });

  it('C: keeps a promo code, a zip code and a name field readable', async () => {
    document.body.innerHTML = `
      <label>Promo code <input id="promo"></label>
      <label>Zip code <input id="zip"></label>
      <label>Company <input id="company"></label>`;

    const { steps } = await recording();

    type(field('promo'), 'SPRING');
    type(field('zip'), '02139');
    type(field('company'), 'Acme');

    expect(steps().map((step) => step.value)).toEqual(['SPRING', '02139', 'Acme']);
  });

  it('F: redacts a text input styled to hide its characters', async () => {
    document.body.innerHTML = `<label>Word <input id="pw" type="text" style="-webkit-text-security: disc"></label>`;

    const { steps } = await recording();

    type(field('pw'), 'hunter2');

    expect(steps()).toEqual([expect.objectContaining({ kind: 'fill', redacted: true })]);
    expect(JSON.stringify(steps())).not.toMatch(/hunter2/);
  });

  it('G: masks nicknames and honorifics', async () => {
    document.body.innerHTML = `
      <input id="nick" autocomplete="nickname" aria-label="Nick">
      <input id="title" autocomplete="honorific-prefix" aria-label="Title">`;

    const { steps } = await recording();

    type(field('nick'), 'Jojo');
    type(field('title'), 'Dr.');

    expect(steps().map((step) => step.masked)).toEqual(['nickname', 'honorific-prefix']);
  });
});

describe('typed values the page echoes elsewhere (PR #56 re-check)', () => {
  it('D: scrubs a masked address from the suggestion clicked after typing it', async () => {
    document.body.innerHTML = `
      <label>Address <input id="addr" autocomplete="street-address"></label>
      <ul role="listbox"><li id="pick" role="option">1 Main St, Springfield</li></ul>`;

    const { recorded } = await recording();

    type(field('addr'), '1 Main');
    click(byId('pick'));

    const steps = await recorded();

    expect(JSON.stringify(steps)).not.toMatch(/Main/);

    expect(steps.at(-1)).toEqual(
      expect.objectContaining({ kind: 'click', name: '[redacted] St, Springfield' }),
    );
  });

  it('E: scrubs a masked email the page writes into a heading that becomes nearby text', async () => {
    document.body.innerHTML = `
      <section><h2 id="h">Your details</h2>
        <label>Email <input id="email" type="email"></label>
        <button id="go">Continue</button></section>`;

    const { recorded } = await recording();

    type(field('email'), 'jane@example.com');
    byId('h').textContent = 'Sending to jane@example.com';
    click(byId('go'));

    const steps = await recorded();

    expect(JSON.stringify(steps)).not.toMatch(/jane@/);
    expect(steps.at(-1)).toEqual(expect.objectContaining({ nearby: 'Sending to [redacted]' }));
  });

  it('E: scrubs a password the page echoes into a button name', async () => {
    document.body.innerHTML = `
      <input id="pw" type="password" aria-label="Password">
      <button id="go">Go</button>`;

    const { steps, recorded } = await recording();

    type(field('pw'), 'hunter2');
    byId('go').textContent = 'Use hunter2';
    click(byId('go'));

    expect(JSON.stringify(steps())).not.toMatch(/"value"/);
    expect(JSON.stringify(await recorded())).not.toMatch(/hunter2/);
  });
});
