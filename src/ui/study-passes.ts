interface Passes {
  date: string;
  today: number;
  total: number;
}

export function localDay(now = new Date()) {
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].join('-');
}

export function readPasses(raw: string | null, date: string): Passes {
  const empty = { date, today: 0, total: 0 };
  if (!raw) return empty;
  try {
    const data = JSON.parse(raw) as Passes;
    if (!Number.isSafeInteger(data.total) || data.total < 0 ||
        !Number.isSafeInteger(data.today) || data.today < 0 || data.today > data.total) return empty;
    // Preserve completed passes from older versions, ignoring partial playback ranges.
    return { date, today: date === data.date ? data.today : 0, total: data.total };
  } catch {
    return empty;
  }
}

export function changePasses(data: Passes, delta: 1 | -1): Passes {
  if (data.today + delta < 0 || !Number.isSafeInteger(data.total + delta)) return data;
  return { date: data.date, today: data.today + delta, total: data.total + delta };
}

function passCount(count: number) {
  return count + (count === 1 ? ' pass' : ' passes');
}

export function studyMeter(videoId: string, owner: string, output: HTMLElement) {
  const storageKey = (id: string) => 'sidenote:passes:' + id + ':' + videoId;
  let key = storageKey(owner);
  const complete = output.querySelector<HTMLButtonElement>('#pass-complete')!;
  const undo = output.querySelector<HTMLButtonElement>('#pass-undo')!;
  const today = output.querySelector('.pass-round')!;
  const total = output.querySelector('.pass-total')!;
  let shownDay = '';

  function refresh(delta?: 1 | -1) {
    try {
      const data = readPasses(localStorage.getItem(key), localDay());
      const next = delta ? changePasses(data, delta) : data;
      if (next !== data) localStorage.setItem(key, JSON.stringify(next));
      shownDay = next.date;
      today.textContent = 'Today: ' + passCount(next.today);
      total.textContent = 'Total: ' + passCount(next.total);
      undo.disabled = next.today === 0;
    } catch {
      today.textContent = delta ? 'Could not save passes' : 'Could not load passes';
    }
  }

  complete.addEventListener('click', () => refresh(1));
  undo.addEventListener('click', () => refresh(-1));
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) refresh();
  });
  const checkDay = () => {
    if (localDay() !== shownDay) refresh();
  };
  window.setInterval(checkDay, 60_000);
  document.addEventListener('visibilitychange', checkDay);
  refresh();
  complete.disabled = false;
  return (nextOwner: string) => {
    key = storageKey(nextOwner);
    refresh();
  };
}
