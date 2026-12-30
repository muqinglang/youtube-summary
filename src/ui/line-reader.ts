import { escapeHtml as esc } from './dom';
import { dictationText } from './dictation-check';

type Stage = 'ready' | 'normal' | 'slow' | 'done' | 'error';
interface Reading {
  index: number;
  stage: Stage;
  guide: string;
  error?: string;
}
const status = {
  ready: 'Preparing…',
  normal: 'Normal · 1×',
  slow: 'Slow · 0.75×',
  done: 'Replay',
  error: 'Retry',
};

export class LineReader {
  private current?: Reading;
  private timer?: number;
  private utterance?: SpeechSynthesisUtterance;
  constructor(private pause: () => Promise<void>) {}

  get index() {
    return this.current?.index;
  }

  close() {
    const reading = this.current;
    if (!reading) return;
    this.current = undefined;
    clearTimeout(this.timer);
    if (this.utterance) {
      this.utterance = undefined;
      window.speechSynthesis.cancel();
    }
    document.getElementById('line-reader')?.remove();
    document.querySelector('[data-read-line].reading')?.classList.remove('reading');
  }

  paint() {
    const item = this.current;
    if (!item) return;
    const button = document.querySelector<HTMLElement>('[data-read-line="' + item.index + '"]');
    const row = button?.closest('.cue-row');
    if (!button || !row) return;
    button.classList.add('reading');
    const box = document.getElementById('line-reader') ?? document.createElement('section');
    box.id = 'line-reader';
    if (!box.isConnected) {
      box.innerHTML =
        '<div class="read-head"><span><b>Stress</b> &nbsp;<span class="sound-link">‿ Linking</span></span><button class="read-status" aria-live="polite"></button><button data-read-close aria-label="Close pronunciation" title="Close">×</button></div><div class="read-text" lang="en"></div><div class="read-error" role="alert"></div>';
      row.after(box);
    }
    const action = box.querySelector<HTMLButtonElement>('.read-status')!;
    action.textContent = status[item.stage];
    action.dataset.readControl = String(item.index);
    action.title = item.stage === 'done' || item.stage === 'error' ? 'Play again' : 'Stop';
    box.querySelector('.read-text')!.innerHTML = item.guide;
    box.querySelector('.read-error')!.textContent = item.error ?? '';
  }

  async toggle(index: number, raw: string) {
    const previous = this.current;
    this.close();
    if (previous?.index === index && previous.stage !== 'done' && previous.stage !== 'error')
      return;
    const text = dictationText(raw);
    const item: Reading = { index, stage: 'ready', guide: esc(text) };
    this.current = item;
    this.paint();
    document.getElementById('line-reader')?.scrollIntoView({ block: 'nearest' });
    const fail = (message: string) => {
      if (this.current !== item) return;
      this.utterance = undefined;
      item.stage = 'error';
      item.error = message;
      this.paint();
    };
    if (!/[a-z]/i.test(text)) return fail('This line has no spoken English.');
    void import('./pronunciation')
      .then(({ pronunciationGuide }) => {
        if (this.current !== item) return;
        item.guide = pronunciationGuide(text);
        this.paint();
      })
      .catch(() => {
        if (this.current === item) {
          item.error = 'Pronunciation hints unavailable.';
          this.paint();
        }
      });
    try {
      await this.pause();
    } catch {
      return fail('Pause the video and try again.');
    }
    if (this.current !== item) return;
    const synth = window.speechSynthesis;
    const missing =
      'English speech unavailable. Install an English voice in system settings and retry.';
    if (!synth || !window.SpeechSynthesisUtterance) return fail(missing);
    const voices = synth.getVoices().filter((v) => v.localService && /^en[-_]/i.test(v.lang));
    const voice = voices.find((v) => /^en[-_]US$/i.test(v.lang)) ?? voices[0];
    if (!voice && synth.getVoices().length) return fail(missing);
    synth.cancel();
    const read = (slow: boolean) => {
      if (this.current !== item) return;
      try {
        const speech = new SpeechSynthesisUtterance(text);
        this.utterance = speech;
        if (voice) speech.voice = voice;
        speech.lang = voice?.lang ?? 'en-US';
        speech.rate = slow ? 0.75 : 1;
        item.stage = slow ? 'slow' : 'normal';
        this.paint();
        speech.onerror = () => {
          if (this.utterance === speech) fail(missing);
        };
        speech.onend = () => {
          if (this.utterance !== speech || this.current !== item) return;
          this.utterance = undefined;
          if (!slow) this.timer = window.setTimeout(() => read(true), 550);
          else {
            item.stage = 'done';
            this.paint();
          }
        };
        synth.speak(speech);
      } catch {
        fail(missing);
      }
    };
    read(false);
  }
}
