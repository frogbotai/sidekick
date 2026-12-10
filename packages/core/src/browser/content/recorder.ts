import type { RecordedStep } from '../../protocol';
import { deepActiveElement, hitTest, isOwn, parentAcross, shadowOf } from './dom';
import {
  clip,
  isChecked,
  looksSecret,
  nameOf,
  REDACT_AUTOCOMPLETE,
  roleOf,
  valueOf,
} from './roles';

const ACTIONABLE = new Set([
  'button',
  'link',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'checkbox',
  'radio',
  'switch',
  'option',
  'treeitem',
]);

const NOT_TYPED = /^(checkbox|radio|file|submit|reset|button|image|range|color|hidden)$/;

const PERSONAL =
  /^(name|honorific-prefix|given-name|additional-name|family-name|honorific-suffix|nickname|email|username|organization|street-address|address-line\d|address-level\d|postal-code|country(-name)?|bday(-day|-month|-year)?|tel(-[a-z-]+)?)$/;

const PERSONAL_TYPE = new Set(['email', 'tel']);

const CONTAINER = new Set(['form', 'dialog', 'alertdialog', 'group', 'region', 'navigation']);

const HEADING = 'h1, h2, h3, h4, h5, h6, [role="heading"]';

const NEARBY_DEPTH = 6;

const FIELDS = 'input, textarea, select, [contenteditable]';

const secrets = new WeakSet<Element>();

const secretSelectors = new Set<string>();

const secretPlaces = new Set<string>();

const personal = new WeakMap<Element, string>();

function targetOf(event: Event) {
  const target = event.composedPath()[0];

  if (!event.isTrusted || !(target instanceof Element) || isOwn(target)) return undefined;

  if (!shadowOf(target)) return target;

  const deep =
    event instanceof MouseEvent && event.detail > 0
      ? hitTest({ x: event.clientX, y: event.clientY })
      : deepActiveElement();

  return deep && !isOwn(deep) ? deep : target;
}

function isNative(element: Element) {
  return (
    element instanceof HTMLSelectElement ||
    element instanceof HTMLOptionElement ||
    (element instanceof HTMLInputElement && /^(checkbox|radio|file)$/.test(element.type))
  );
}

function clickable(start: Element) {
  for (let element: Element | null = start; element; element = parentAcross(element)) {
    if (isOwn(element)) return undefined;

    if (isNative(element)) return undefined;

    const role = roleOf(element);

    if (role && ACTIONABLE.has(role)) return element;
  }

  return undefined;
}

function typedField(start: Element) {
  if (start instanceof HTMLTextAreaElement) return start;

  if (start instanceof HTMLInputElement) return NOT_TYPED.test(start.type) ? undefined : start;

  for (let element: Element | null = start; element; element = parentAcross(element)) {
    if (element instanceof HTMLElement && element.isContentEditable) {
      if (!element.parentElement?.isContentEditable) return element;
    } else {
      return undefined;
    }
  }

  return undefined;
}

function tokensOf(element: Element) {
  return (element.getAttribute('autocomplete') ?? '').toLowerCase().split(/\s+/);
}

function isField(element: Element) {
  return (
    element instanceof HTMLSelectElement ||
    (element instanceof HTMLInputElement &&
      (element.type === 'password' || !NOT_TYPED.test(element.type))) ||
    typedField(element) === element
  );
}

function isSecret(element: Element) {
  if (!isField(element)) return false;

  return (
    (element instanceof HTMLInputElement && element.type === 'password') ||
    REDACT_AUTOCOMPLETE.test(element.getAttribute('autocomplete') ?? '') ||
    looksSecret(element)
  );
}

function fieldsIn(node: Node) {
  if (!(node instanceof Element)) return [];

  const inner = Array.from(node.querySelectorAll(FIELDS));

  return (node.matches(FIELDS) ? [node, ...inner] : inner).filter(isField);
}

function swapped(records: MutationRecord[]) {
  const lost = new Set<Node>();

  for (const { type, target, removedNodes } of records) {
    if (type !== 'childList') continue;

    for (const node of removedNodes) {
      const fields = fieldsIn(node);

      if (fields.length === 1 && fields.some((field) => secrets.has(field))) lost.add(target);
    }
  }

  for (const { type, target, addedNodes } of records) {
    if (type !== 'childList' || !lost.has(target)) continue;

    for (const node of addedNodes) {
      const fields = fieldsIn(node);

      if (fields.length === 1 && fields[0]) rememberSecret(fields[0]);
    }
  }
}

function placesOf(element: Element) {
  const form = element.closest('form');
  const scope = form ? selectorOf(form) : '';
  const field = element.getAttribute('name');
  const label = nameOf(element, roleOf(element) ?? '').trim();

  return [field ? `${scope} name:${field}` : '', label ? `${scope} label:${label}` : ''].filter(
    Boolean,
  );
}

function rememberSecret(element: Element) {
  secrets.add(element);
  secretSelectors.add(selectorOf(element));

  for (const place of placesOf(element)) secretPlaces.add(place);
}

function wasSecret(element: Element) {
  return (
    secrets.has(element) ||
    isSecret(element) ||
    secretSelectors.has(selectorOf(element)) ||
    placesOf(element).some((place) => secretPlaces.has(place))
  );
}

function privacyOf(element: Element): string | undefined {
  if (wasSecret(element)) {
    rememberSecret(element);

    return 'secret';
  }

  const token =
    tokensOf(element).find((entry) => PERSONAL.test(entry)) ??
    (element instanceof HTMLInputElement && PERSONAL_TYPE.has(element.type)
      ? element.type
      : undefined);

  if (token) personal.set(element, token);

  return token ?? personal.get(element);
}

function uniqueId(element: Element) {
  if (!element.id) return undefined;

  const root = element.getRootNode();
  const scope = root instanceof ShadowRoot ? root : element.ownerDocument;
  const id = CSS.escape(element.id);

  return scope.querySelectorAll(`#${id}`).length === 1 ? id : undefined;
}

function segment(element: Element) {
  const tag = element.tagName.toLowerCase();
  const id = uniqueId(element);

  if (id) return { text: `${tag}#${id}`, anchored: true };

  const parent = element.parentElement;

  if (!parent) return { text: tag, anchored: false };

  const same = Array.from(parent.children).filter((child) => child.tagName === element.tagName);

  return {
    text: same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(element) + 1})` : tag,
    anchored: false,
  };
}

function hostOf(element: Element) {
  const root = element.getRootNode();

  return root instanceof ShadowRoot ? root.host : null;
}

/** A CSS path to the element; ` >>> ` steps into a shadow root. A hint for ties, never the match. */
export function selectorOf(element: Element): string {
  const scopes: string[] = [];
  let parts: string[] = [];
  let node: Element | null = element;

  while (node) {
    const { text, anchored } = segment(node);
    const up: Element | null = anchored ? null : node.parentElement;

    parts.unshift(text);

    if (up) {
      node = up;
      continue;
    }

    scopes.unshift(parts.join(' > '));
    parts = [];
    node = hostOf(node);
  }

  return scopes.join(' >>> ');
}

function headingIn(element: Element) {
  const heading = element.querySelector(HEADING);

  return heading instanceof HTMLElement ? heading.innerText || heading.textContent || '' : '';
}

/** The name of the nearest labelled container, or else its first heading, clipped. */
export function nearbyOf(element: Element): string {
  let node = parentAcross(element);

  for (let depth = 0; node && depth < NEARBY_DEPTH; depth++, node = parentAcross(node)) {
    if (node === document.body || node === document.documentElement) break;

    const role = roleOf(node);
    const name =
      node instanceof HTMLFieldSetElement
        ? (node.querySelector('legend')?.textContent ?? '')
        : role && CONTAINER.has(role)
          ? nameOf(node, role)
          : (node.getAttribute('aria-label') ?? '');

    const text = name.trim() || headingIn(node);

    if (text.trim()) return clip(text, 60);
  }

  return '';
}

function base(element: Element) {
  const role = roleOf(element) ?? '';

  return {
    frameUrl: location.href,
    role,
    name: nameOf(element, role),
    nearby: nearbyOf(element),
    selector: selectorOf(element),
  };
}

type Hide = (value: string) => void;

function kept(element: Element, value: string, hide: Hide) {
  const privacy = privacyOf(element);

  if (privacy) hide(value);

  if (privacy === 'secret') return { redacted: true };

  return privacy ? { masked: privacy } : { value };
}

function selectStep(element: HTMLSelectElement, hide: Hide): RecordedStep {
  const privacy = privacyOf(element);
  const labels = Array.from(element.selectedOptions, (option) => option.label || option.text);

  if (privacy) for (const label of labels) hide(label);

  if (privacy === 'secret') return { kind: 'select', ...base(element), redacted: true };

  return {
    kind: 'select',
    ...base(element),
    ...(privacy ? { masked: privacy } : { options: labels }),
  };
}

function inputStep(target: Element, hide: Hide): RecordedStep | undefined {
  if (target instanceof HTMLSelectElement) return selectStep(target, hide);

  if (target instanceof HTMLInputElement && target.type === 'file') {
    return { kind: 'file', ...base(target) };
  }

  if (target instanceof HTMLInputElement && /^(checkbox|radio)$/.test(target.type)) {
    return { kind: 'check', ...base(target), checked: isChecked(target) };
  }

  const field = typedField(target);

  return field && { kind: 'fill', ...base(field), ...kept(field, valueOf(field) ?? '', hide) };
}

function rememberSecrets(root: Document | ShadowRoot) {
  for (const element of root.querySelectorAll('*')) {
    if (element.matches(FIELDS) && isSecret(element)) rememberSecret(element);

    const shadow = shadowOf(element);

    if (shadow) rememberSecrets(shadow);
  }
}

export interface Recorder {
  set(on: boolean): void;
  on(): boolean;
}

/** Where the recorder sends what it saw: each step, and each value typed into a hidden field. */
export interface RecorderSink {
  step(step: RecordedStep): void;
  secret(value: string): void;
}

/**
 * Records the person's clicks on actionable targets, fills, checks, selects and chosen files in
 * this frame (sidekick-21, after browse's `demonstrate`); a chosen file keeps no name. Only
 * trusted events count, so a page can't add steps, and targets inside closed shadow roots are
 * found from the point or the focus. Each step goes to `step` as it happens, so a navigation can't
 * drop it.
 *
 * A secret field keeps no value: a password, an `autocomplete` password, one-time code or card
 * field, a field whose name, id, label or placeholder says password, code or card, or one styled
 * with `-webkit-text-security`. It stays secret after a Show button makes it text, or swaps in a
 * new field at the same selector, with the same name or label in the same form, or in its place:
 * each press re-scans for secret fields, and each press and keystroke first takes the page's
 * pending changes.
 * Personal fields send their autocomplete token as `masked` in place of the value, and stay masked
 * if the page drops the token (D3 B). The value typed into a secret or masked field goes to
 * `secret`, so the worker can scrub it wherever the page echoes it.
 */
export function createRecorder(sink: RecorderSink): Recorder {
  let recording = false;

  const changed = (mutations: MutationRecord[]) => {
    for (const { type, target, oldValue } of mutations) {
      if (
        type === 'attributes' &&
        oldValue?.toLowerCase() === 'password' &&
        target instanceof Element
      ) {
        rememberSecret(target);
      }
    }

    swapped(mutations);
  };

  const revealed = new MutationObserver(changed);

  const catchUp = () => changed(revealed.takeRecords());

  const onPress = (event: Event) => {
    if (!event.isTrusted) return;

    catchUp();
    rememberSecrets(document);
  };

  const onClick = (event: Event) => {
    onPress(event);

    const target = targetOf(event);

    const element = target && clickable(target);

    if (element) sink.step({ kind: 'click', ...base(element) });
  };

  const onInput = (event: Event) => {
    if (event.isTrusted) catchUp();

    const target = targetOf(event);
    const step = target && inputStep(target, sink.secret);

    if (step) sink.step(step);
  };

  const listeners = [
    ['pointerdown', onPress],
    ['click', onClick],
    ['input', onInput],
  ] as const;

  return {
    set: (on) => {
      if (on === recording) return;

      recording = on;

      for (const [type, listener] of listeners) {
        if (on) document.addEventListener(type, listener, true);
        else document.removeEventListener(type, listener, true);
      }

      if (on) {
        secretSelectors.clear();
        secretPlaces.clear();
        rememberSecrets(document);

        revealed.observe(document, {
          subtree: true,
          childList: true,
          attributeFilter: ['type'],
          attributeOldValue: true,
        });
      } else {
        revealed.disconnect();
      }
    },
    on: () => recording,
  };
}
