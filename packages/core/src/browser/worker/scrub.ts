import type { RecordedStep } from '../../protocol';

const MIN_LENGTH = 4;

const MARK = '[redacted]';

const CLIPPED = '…';

function escape(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function pattern(value: string) {
  return value.split(/\s+/).filter(Boolean).map(escape).join('\\s+');
}

export type Step = RecordedStep | { kind: 'navigation'; url: string };

/**
 * The values typed into redacted or masked fields during one recording, scrubbed from every string
 * of a step. A value that extends or shortens one already kept replaces it, so the prefixes a
 * person types on the way scrub nothing. Values shorter than four characters are ignored.
 */
export interface Secrets {
  add(value: string): void;
  step(step: Step): Step;
}

function shorten(text: string, values: string[]) {
  if (!text.endsWith(CLIPPED)) return text;

  const body = text.slice(0, -CLIPPED.length);
  const lower = body.toLowerCase();

  for (const value of values) {
    for (let size = Math.min(value.length, body.length); size >= MIN_LENGTH; size--) {
      if (lower.endsWith(value.slice(0, size).toLowerCase())) {
        return `${body.slice(0, -size)}${MARK}${CLIPPED}`;
      }
    }
  }

  return text;
}

function matcherOf(values: string[]) {
  const forms = values.flatMap((value) => {
    const encoded = encodeURIComponent(value);

    return encoded === value ? [value] : [value, encoded];
  });

  return new RegExp(
    forms
      .sort((a, b) => b.length - a.length)
      .map(pattern)
      .join('|'),
    'gi',
  );
}

export function createSecrets(): Secrets {
  let values: string[] = [];
  let matcher: RegExp | undefined;

  const text = (input: string) => {
    if (values.length === 0) return input;

    matcher ??= matcherOf(values);

    return shorten(input.replace(matcher, MARK), values);
  };

  const url = (input: string) => {
    try {
      const { origin, pathname } = new URL(input);

      return origin === 'null' ? text(input) : `${origin}${text(pathname)}`;
    } catch {
      return text(input);
    }
  };

  const scrub = (step: Step): Step => {
    if (step.kind === 'navigation') return { ...step, url: url(step.url) };

    const { value, options } = step;

    return {
      ...step,
      frameUrl: url(step.frameUrl),
      name: text(step.name),
      nearby: text(step.nearby),
      selector: text(step.selector),
      ...(value === undefined ? {} : { value: text(value) }),
      ...(options ? { options: options.map(text) } : {}),
    };
  };

  return {
    add: (raw) => {
      const value = raw.replace(/\s+/g, ' ').trim();

      if (value.length < MIN_LENGTH) return;

      const lower = value.toLowerCase();

      values = values.filter((kept) => {
        const other = kept.toLowerCase();

        return !(lower.startsWith(other) || other.startsWith(lower));
      });

      values.push(value);
      matcher = undefined;
    },
    step: (step) => (values.length === 0 ? step : scrub(step)),
  };
}
