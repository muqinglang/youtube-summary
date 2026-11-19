import { LISTENER_ICON } from '../shared/listener-icon';

const TITLE = 'Sidenote AI · Open in study page';

/**
 * A small page entry; the video and learning tools live in a separate extension tab. A round icon
 * the size of YouTube's own buttons, in the brand gold of the toolbar icon so it is easy to find.
 */
export class LearningLauncher {
  private readonly host = document.createElement('div');
  private readonly button = document.createElement('button');

  constructor(onOpen: () => void) {
    this.host.id = 'sidenote-launcher';
    const root = this.host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; display: inline-flex; flex: 0 0 auto; align-self: center;
        margin-inline-end: 8px; vertical-align: middle; }
      :host([hidden]) { display: none; }
      button { position: relative; display: inline-grid; place-items: center; width: 36px; height: 36px;
        box-sizing: border-box; padding: 0; border: 0; border-radius: 50%; background: #f4ca64;
        color: #211b0f; cursor: pointer; --gold: #211b0f; }
      button:hover { background: #ffdc82; }
      svg { width: 24px; height: 24px; }
      button:disabled { opacity: .5; cursor: wait; }
      button:focus-visible { outline: 2px solid #987013; outline-offset: 2px; }
      /* No words to change on an icon: a failure shows as a dot, its reason in the tooltip. */
      button.is-error::after { content: ''; position: absolute; top: 2px; right: 2px; width: 8px;
        height: 8px; border-radius: 50%; background: #e53935; }
    `;
    this.button.type = 'button';
    this.button.innerHTML = LISTENER_ICON;
    this.button.title = TITLE;
    this.button.setAttribute('aria-label', 'Open the Sidenote study page');
    this.button.addEventListener('click', onOpen);
    root.append(style, this.button);
  }

  attach(available: boolean) {
    this.host.hidden = !available;
    if (!available) return;
    const actions = [
      ...document.querySelectorAll<HTMLElement>(
        'ytd-watch-metadata #actions #top-level-buttons-computed, #info #menu-container #top-level-buttons-computed',
      ),
    ].find((element) => element.getClientRects().length && !element.closest('[hidden]'));
    if (!actions) {
      this.host.remove();
      return;
    }
    if (this.host.parentElement === actions) return;
    let anchor = actions.querySelector(
      'segmented-like-dislike-button-view-model, ytd-segmented-like-dislike-button-renderer',
    );
    while (anchor?.parentElement && anchor.parentElement !== actions) anchor = anchor.parentElement;
    if (anchor) actions.insertBefore(this.host, anchor);
    else actions.prepend(this.host);
  }

  setBusy(busy: boolean) {
    this.button.disabled = busy;
  }
  reportError(message: string) {
    this.button.title = message;
    this.button.classList.add('is-error');
  }
  clearError() {
    this.button.title = TITLE;
    this.button.classList.remove('is-error');
  }
  destroy() {
    this.host.remove();
  }
}
