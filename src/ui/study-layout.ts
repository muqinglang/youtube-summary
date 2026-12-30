import { createElement, SkipBack, SkipForward, RotateCcw, Pause, Columns2, BookOpen, Settings, CircleHelp, Star, Maximize, CircleCheck, Undo2 } from 'lucide';
import { element as $ } from './dom';

export function studyLayout(repaint: () => void) {
  for (const [id, icon] of Object.entries({
    'pass-complete': CircleCheck, 'pass-undo': Undo2,
    'previous-line': SkipBack, 'next-line': SkipForward, 'replay-line': RotateCcw,
    'center-link': BookOpen, 'focus-toggle': Columns2, guide: CircleHelp,
    favorite: Star, settings: Settings, fullscreen: Maximize,
  })) $('#' + id).replaceChildren(createElement(icon, { width: '18', height: '18', 'stroke-width': '1.8' }));
  $('#auto-pause').prepend(createElement(Pause, { width: '13', height: '13' }));
  const splitter = $('#splitter');
  const container = $('.workspace');
  const key = 'sidenote:panel-width';
  const pref = () => Number(localStorage.getItem(key)) || (innerWidth >= 1700 ? 560 : innerWidth <= 1150 ? 420 : 500);
  function resize(width: number) {
    const max = Math.max(360, Math.min(850, innerWidth - 495));
    width = Math.round(Math.max(360, Math.min(width, max)));
    container.style.setProperty('--panel-width', width + 'px');
    splitter.setAttribute('aria-valuemin', '360');
    splitter.setAttribute('aria-valuemax', String(max));
    splitter.setAttribute('aria-valuenow', String(width));
  }
  resize(pref());
  window.addEventListener('resize', () => resize(pref()));
  splitter.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    splitter.setPointerCapture(event.pointerId);
    document.body.classList.add('resizing');
  });
  splitter.addEventListener('pointermove', (event) => {
    if (!splitter.hasPointerCapture(event.pointerId)) return;
    resize($('.study').getBoundingClientRect().right - event.clientX - splitter.offsetWidth / 2);
  });
  splitter.addEventListener('lostpointercapture', () => {
    document.body.classList.remove('resizing');
    localStorage.setItem(key, splitter.getAttribute('aria-valuenow')!);
  });
  splitter.addEventListener('dblclick', () => {
    localStorage.removeItem(key);
    resize(pref());
  });
  splitter.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    resize(Number(splitter.getAttribute('aria-valuenow')) + (event.key === 'ArrowLeft' ? 20 : -20));
    localStorage.setItem(key, splitter.getAttribute('aria-valuenow')!);
  });

  for (const [id, variable] of [['caption-size', '--text-scale'], ['caption-spacing', '--leading']] as const) {
    const control = $<HTMLSelectElement>('#' + id);
    const saved = localStorage.getItem('sidenote:' + id);
    if (saved && [...control.options].some((option) => option.value === saved)) control.value = saved;
    const apply = () => $('#subtitles').style.setProperty(variable, control.value);
    apply();
    control.onchange = () => {
      apply();
      localStorage.setItem('sidenote:' + id, control.value);
      repaint();
    };
  }
}
