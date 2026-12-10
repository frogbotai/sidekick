export const REDACT_AUTOCOMPLETE =
  /(^|\s)(current-password|new-password|one-time-code|cc-[a-z-]+)(\s|$)/i;

const SECRET_WORDS =
  /\b(pass(word|wd|code|phrase)?|pwd|pin|otp|totp|one ?time|2fa|mfa|verification|auth(entication)? code|security code|sms code|card ?(number|num|no)|cc ?(number|num|no|csc|cvc|cvv|exp)|credit card|debit card|cvc2?|cvv2?|csc|expiry|expiration|exp (date|month|year)|mm ?yy(yy)?)\b/;

const TEXT_SECURITY = '-webkit-text-security';

function words(text: string) {
  return text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ');
}

function hidesText(element: Element) {
  const computed = getComputedStyle(element).getPropertyValue(TEXT_SECURITY).trim();
  const inline = /-webkit-text-security\s*:\s*([a-z]+)/i.exec(element.getAttribute('style') ?? '');
  const value = computed || inline?.[1] || 'none';

  return value.toLowerCase() !== 'none';
}

/**
 * A field whose name, id, label or placeholder says it holds a password, a one-time code or card
 * details, or that the page styles to hide its characters, as Claude for Chrome treats a password.
 */
export function looksSecret(element: Element) {
  const said = [
    element.getAttribute('name') ?? '',
    element.id,
    nameOf(element, roleOf(element)),
    element.getAttribute('placeholder') ?? '',
  ].join(' ');

  return SECRET_WORDS.test(` ${words(said)} `) || hidesText(element);
}

export const INTERACTIVE = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'checkbox',
  'radio',
  'combobox',
  'listbox',
  'slider',
  'switch',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'treeitem',
  'spinbutton',
  'focusable',
]);

export const OUTLINE = new Set([
  'heading',
  'img',
  'dialog',
  'alertdialog',
  'navigation',
  'main',
  'alert',
  'form',
  'list',
  'table',
  'row',
]);

const NAMED_BY_CONTENT = new Set([
  'button',
  'link',
  'heading',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'treeitem',
  'checkbox',
  'radio',
  'switch',
  'focusable',
]);

const INPUT_ROLE: Record<string, string> = {
  button: 'button',
  submit: 'button',
  reset: 'button',
  image: 'button',
  checkbox: 'checkbox',
  radio: 'radio',
  range: 'slider',
  search: 'searchbox',
  number: 'spinbutton',
};

const TAG_ROLE: Record<string, string> = {
  BUTTON: 'button',
  SELECT: 'combobox',
  TEXTAREA: 'textbox',
  SUMMARY: 'button',
  IFRAME: 'iframe',
  FRAME: 'iframe',
  DIALOG: 'dialog',
  NAV: 'navigation',
  MAIN: 'main',
  FORM: 'form',
  UL: 'list',
  OL: 'list',
  TABLE: 'table',
  TR: 'row',
  H1: 'heading',
  H2: 'heading',
  H3: 'heading',
  H4: 'heading',
  H5: 'heading',
  H6: 'heading',
};

export function roleOf(element: Element): string | undefined {
  const explicit = element.getAttribute('role')?.trim();

  if (explicit) return explicit.split(/\s+/)[0];

  if (element instanceof HTMLAnchorElement) {
    return element.hasAttribute('href') ? 'link' : undefined;
  }

  if (element instanceof HTMLInputElement) {
    return element.type === 'hidden' ? undefined : (INPUT_ROLE[element.type] ?? 'textbox');
  }

  if (element instanceof HTMLSelectElement && (element.multiple || element.size > 1)) {
    return 'listbox';
  }

  if (element instanceof HTMLImageElement) return element.alt ? 'img' : undefined;

  const tag = TAG_ROLE[element.tagName.toUpperCase()];

  if (tag) return tag;

  if (element instanceof HTMLElement) {
    if (element.isContentEditable && !element.parentElement?.isContentEditable) return 'textbox';

    if (element.hasAttribute('tabindex') && element.tabIndex >= 0) return 'focusable';
  }

  return undefined;
}

/** Password fields and the autocomplete values Claude for Chrome hides: their values never leave the page. */
export function isRedacted(element: Element) {
  if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
    return false;
  }

  if (element instanceof HTMLInputElement && element.type === 'password') return true;

  return REDACT_AUTOCOMPLETE.test(element.getAttribute('autocomplete') ?? '');
}

export function clip(text: string, max: number) {
  const flat = text.replace(/\s+/g, ' ').trim();

  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function labelled(element: Element) {
  const ids = element.getAttribute('aria-labelledby');

  if (!ids) return '';

  const root = element.getRootNode();
  const scope = root instanceof Document || root instanceof ShadowRoot ? root : document;

  return ids
    .split(/\s+/)
    .map((id) => {
      const label = scope.getElementById(id);

      return label ? textWithoutControls(label) : '';
    })
    .join(' ');
}

function labels(element: Element) {
  if (!(
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement
  )) {
    return '';
  }

  return Array.from(element.labels ?? [], textWithoutControls).join(' ');
}

function textWithoutControls(label: Element) {
  const copy = label.cloneNode(true);

  if (!(copy instanceof Element)) return '';

  for (const control of copy.querySelectorAll(FORM_CONTROLS)) control.remove();

  return copy.textContent ?? '';
}

const BUTTON_INPUTS = new Set(['submit', 'reset', 'button']);

const FORM_CONTROLS = 'input, textarea, select, [contenteditable]';

export function nameOf(element: Element, role: string | undefined): string {
  for (const text of [
    element.getAttribute('aria-label') ?? '',
    labelled(element),
    labels(element),
  ]) {
    if (text.trim()) return clip(text, 80);
  }

  if (
    element instanceof HTMLInputElement &&
    BUTTON_INPUTS.has(element.type) &&
    element.value.trim()
  ) {
    return clip(element.value, 80);
  }

  const attribute =
    element.getAttribute('alt') ??
    element.getAttribute('title') ??
    element.getAttribute('placeholder');

  if (attribute) return clip(attribute, 80);

  if (!role || !NAMED_BY_CONTENT.has(role) || !(element instanceof HTMLElement)) return '';

  return clip(element.innerText || element.textContent || '', 80);
}

export function valueOf(element: Element): string | undefined {
  if (element instanceof HTMLInputElement) {
    return /^(checkbox|radio|submit|reset|button|image)$/.test(element.type)
      ? undefined
      : element.value;
  }

  if (element instanceof HTMLTextAreaElement) return element.value;

  if (element instanceof HTMLSelectElement) {
    return Array.from(element.selectedOptions, (option) => option.label || option.text).join(', ');
  }

  if (element instanceof HTMLElement && element.isContentEditable) {
    return element.innerText || element.textContent || '';
  }

  return undefined;
}

/** A native checkbox or radio's `checked`, or else `aria-checked="true"`. */
export function isChecked(element: Element) {
  if (element instanceof HTMLInputElement && /^(checkbox|radio)$/.test(element.type)) {
    return element.checked;
  }

  return element.getAttribute('aria-checked') === 'true';
}

export function isDisabled(element: Element) {
  const disabled = 'disabled' in element && element.disabled === true;

  return disabled || element.getAttribute('aria-disabled') === 'true';
}

export function statesOf(element: Element) {
  const states: string[] = [];

  if (isChecked(element)) states.push('checked');

  if (isDisabled(element)) states.push('disabled');

  const expanded = element.getAttribute('aria-expanded');

  if (expanded) states.push(`expanded=${expanded}`);

  if (element.getAttribute('aria-selected') === 'true') states.push('selected');

  return states.length > 0 ? ` (${states.join(', ')})` : '';
}

/** What a ref must still match before acting: role, name and link target. */
export interface Fingerprint {
  role: string;
  name: string;
  href: string;
}

export function fingerprintOf(element: Element): Fingerprint {
  const role = roleOf(element);

  return {
    role: role ?? '',
    name: nameOf(element, role),
    href: element.getAttribute('href') ?? '',
  };
}
