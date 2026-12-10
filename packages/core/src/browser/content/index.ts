import { contentProtocol, EVAL_TAG, type frameProtocol, type RecordedStep } from '../../protocol';
import { callWorker } from '../../rpc/content';
import type { Handlers } from '../../rpc/define';
import { ToolError, type ToolErrorCode, type ToolErrorDetail } from '../../tool/tool';
import type { HandoffCard } from '../worker/types';
import {
  assignFrames,
  type Identify,
  isShown,
  listenForFrames,
  nextFrame,
  renderedText,
} from './dom';
import {
  checkState,
  focusedField,
  focusElement,
  focusField,
  maxLengthOf,
  selectContents,
  selectOptions,
} from './fields';
import { setFiles } from './files';
import { frameSources, stripFrames } from './frames';
import { createIndicator, type Indicator } from './indicator';
import { probePage } from './probe';
import { domQuiet } from './quiet';
import { createRecorder } from './recorder';
import { createRefs, navigated } from './refs';
import { fingerprintOf, isRedacted } from './roles';
import { frameBox, scrollBegin, scrollFallback, scrollFinish, scrollToElement } from './scroll';
import { snapshotFrame } from './snapshot';
import { readText } from './text';
import { callTool, cancelTool, listTools } from './webmcp';

export type PageHandlers = Omit<Handlers<(typeof frameProtocol)['methods']>, 'frame.ping'>;

type Outcome<T> =
  { ok: T } | { error: { code: ToolErrorCode; message: string; detail?: ToolErrorDetail } };

async function guard<T>(run: () => T | Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: await run() };
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;

    return { error: { code: error.code, message: error.message, detail: error.detail } };
  }
}

const PAINT_CAP_MS = 200;

function painted() {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, PAINT_CAP_MS);

    void nextFrame()
      .then(nextFrame)
      .then(() => {
        clearTimeout(timer);
        resolve();
      });
  });
}

export interface ContentOptions {
  /** Whether this frame shows the indicator: the top frame only. */
  top?: boolean;
  /**
   * Asks the worker whether this tab is in a run or waits on a handoff, and which frame this is,
   * and tells it about a trusted Stop or Continue.
   */
  worker?: {
    state: () => Promise<{ visible: boolean; handoff?: HandoffCard }>;
    stop: () => Promise<void>;
    resolve: (id: string) => Promise<void>;
    identify: Identify;
    /** Whether the person's tab is being recorded, for a frame that loads mid-recording. */
    recording: () => Promise<boolean>;
    step: (step: RecordedStep) => Promise<void>;
    /** A value typed into a redacted or masked field, which the worker scrubs from the steps. */
    secret: (value: string) => Promise<void>;
  };
}

const chromeWorker: NonNullable<ContentOptions['worker']> = {
  state: () => callWorker(contentProtocol, 'indicator.state', {}),
  stop: async () => void (await callWorker(contentProtocol, 'indicator.stop', {})),
  resolve: async (id) => void (await callWorker(contentProtocol, 'handoff.continue', { id })),
  identify: () => callWorker(contentProtocol, 'frame.identify', {}),
  recording: async () => (await callWorker(contentProtocol, 'recorder.state', {})).on,
  step: async (step) => void (await callWorker(contentProtocol, 'recorder.step', step)),
  secret: async (value) => void (await callWorker(contentProtocol, 'recorder.secret', { value })),
};

/** The content script's answers to the worker for one frame's document (req. 9–12, 16–17, 23). */
export function createContent({
  top = window === window.top,
  worker = chromeWorker,
}: ContentOptions = {}) {
  const doc = crypto.randomUUID();
  let frameId = 0;
  const refs = createRefs(() => frameId);
  let indicator: Indicator | undefined;
  const recorder = createRecorder({
    step: (step) => void worker.step(step).catch(() => undefined),
    secret: (value) => void worker.secret(value).catch(() => undefined),
  });

  listenForFrames(worker.identify);

  void worker
    .recording()
    .then((on) => on && recorder.set(true))
    .catch(() => undefined);

  const resolve = (ref: string, expected?: string) => {
    if (expected !== undefined && expected !== doc) throw navigated(ref);

    return refs.resolve(ref);
  };

  const showIndicator = () => {
    indicator ??= createIndicator({
      onStop: () => void worker.stop().catch(() => undefined),
      onContinue: (id) => void worker.resolve(id).catch(() => undefined),
    });

    return indicator;
  };

  if (top) {
    void worker
      .state()
      .then(({ visible, handoff }) => {
        if (visible) showIndicator().set({ visible: true });

        if (handoff) showIndicator().handoff(handoff);
      })
      .catch(() => undefined);
  }

  const handlers: PageHandlers = {
    'page.snapshot': (input) =>
      guard(async () => {
        frameId = input.frameId;
        refs.from(input.base);

        if (input.children) await assignFrames(input.children, { key: input.key, wait: true });

        const root = input.ref === undefined ? undefined : resolve(input.ref, input.doc);
        const snapshot = snapshotFrame({
          refs,
          scope: input.scope,
          root,
          rootRef: input.ref,
          maxChars: input.max_chars,
        });

        return { ...snapshot, doc, next: refs.next() };
      }),
    'page.text': ({ ref, doc: expected, max_chars }) =>
      guard(() =>
        readText({
          root: ref === undefined ? undefined : resolve(ref, expected),
          maxChars: max_chars,
        }),
      ),
    'page.inspect': ({ ref, doc: expected }) =>
      guard(() => {
        const element = resolve(ref, expected);
        const max = maxLengthOf(element);
        const { role, name } = fingerprintOf(element);

        return {
          frameOrigin: location.origin,
          redacted: isRedacted(element),
          role,
          name,
          ...(max === undefined ? {} : { max_length: max }),
        };
      }),
    'page.scrollTo': ({ ref, doc: expected }) =>
      guard(() => scrollToElement(resolve(ref, expected))),
    'page.frameBox': ({ frameId: child, reveal, point, children, key }) =>
      guard(async () => {
        if (children) await assignFrames(children, { key });

        return frameBox(child, reveal, point);
      }),
    'page.focus': ({ ref, doc: expected, end }) =>
      guard(() => {
        if (end) focusField(resolve(ref, expected), ref);
        else focusElement(resolve(ref, expected));

        return null;
      }),
    'page.selectContents': ({ ref, doc: expected }) =>
      guard(() => {
        selectContents(resolve(ref, expected), ref);

        return null;
      }),
    'page.focused': ({ children, key }) =>
      guard(async () => {
        if (children) await assignFrames(children, { key });

        return { ...focusedField(), frameOrigin: location.origin };
      }),
    'page.checkState': ({ ref, doc: expected }) =>
      guard(() => checkState(resolve(ref, expected), ref)),
    'page.selectOptions': ({ ref, doc: expected, values }) =>
      guard(() => selectOptions(resolve(ref, expected), ref, values)),
    'page.setFiles': ({ ref, doc: expected, files }) =>
      guard(() => setFiles(resolve(ref, expected), ref, files)),
    'page.scrollStart': ({ ref, doc: expected, point, direction, amount, children, key }) =>
      guard(async () => {
        if (children) await assignFrames(children, { key });

        return scrollBegin({
          element: ref === undefined ? undefined : resolve(ref, expected),
          point,
          direction,
          amount,
        });
      }),
    'page.scrollEnd': ({ token }) => guard(() => scrollFinish(token)),
    'page.scrollFallback': ({ token }) => guard(() => scrollFallback(token)),
    'page.domQuiet': ({ quiet, cap }) => guard(() => domQuiet(quiet, cap)),
    'page.viewport': () => guard(() => ({ width: innerWidth, height: innerHeight })),
    'page.iframes': () => guard(frameSources),
    'page.probe': ({ selectors }) => guard(() => probePage(selectors)),
    'page.strip': ({ reported, surplus }) => guard(() => stripFrames(reported, surplus)),
    'page.indicator': (state) =>
      guard(async () => {
        if (!top || (state.visible !== true && !indicator)) return null;

        showIndicator().set(state);

        if (state.hidden !== undefined) await painted();

        return null;
      }),
    'page.stopAt': ({ point }) => guard(() => top && indicator?.covers(point) === true),
    'page.handoff': ({ card }) =>
      guard(() => {
        if (top && (card || indicator)) showIndicator().handoff(card);

        return null;
      }),
    'page.hasText': ({ text }) =>
      guard(() => renderedText(document.body?.innerText ?? '').includes(renderedText(text))),
    'page.isVisible': ({ ref, doc: expected }) => guard(() => isShown(resolve(ref, expected))),
    'page.tag': ({ ref, doc: expected, token }) =>
      guard(() => {
        const element = resolve(ref, expected);

        if (token === null) element.removeAttribute(EVAL_TAG);
        else element.setAttribute(EVAL_TAG, token);

        return null;
      }),
    'page.record': ({ on }) =>
      guard(() => {
        recorder.set(on);

        return null;
      }),
    'page.webmcpList': ({ fromOrigins }) => guard(() => listTools(fromOrigins)),
    'page.webmcpCall': (input) => guard(() => callTool(input)),
    'page.webmcpCancel': ({ token }) =>
      guard(() => {
        cancelTool(token);

        return null;
      }),
  };

  return { handlers, indicator: () => indicator, recorder };
}
