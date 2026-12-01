const posts = document.getElementById('posts');
const rail = document.getElementById('rail');
const markers = document.getElementById('markers');
const currentLabel = document.getElementById('current-label');

/* ---------- Scroll sync between the texts and the timeline ---------- */

// Each stop pairs a page scroll position with the rail position that centers
// the matching marker. Positions between stops are interpolated.
let stops = [];
let current = null;

// The side the user is scrolling. The other side follows it.
let driver = 'page';
let driverMovedAt = 0;
const TAKEOVER_MS = 200;

const sides = {
  page: { get: () => window.scrollY, set: (y) => window.scrollTo({ top: y, behavior: 'instant' }) },
  rail: { get: () => rail.scrollTop, set: (y) => rail.scrollTo({ top: y, behavior: 'instant' }) },
};
// Where each side was last placed by this script, used to spot other scrolling.
const placed = { page: null, rail: null };

function interpolate(value, from, to) {
  if (value <= stops[0][from]) return stops[0][to];
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1];
    const b = stops[i];
    if (value <= b[from]) {
      const span = b[from] - a[from];
      return span > 0 ? a[to] + ((value - a[from]) / span) * (b[to] - a[to]) : b[to];
    }
  }
  return stops.at(-1)[to];
}

function highlight() {
  const position = driver === 'rail' ? sides.rail.get() : interpolate(sides.page.get(), 'page', 'rail');
  let nearest = stops[0];
  for (const stop of stops) {
    if (Math.abs(stop.rail - position) < Math.abs(nearest.rail - position)) nearest = stop;
  }
  if (nearest.marker === current) return;
  current?.removeAttribute('aria-current');
  current = nearest.marker;
  current.setAttribute('aria-current', 'true');
  // The ticks are too close together for labels, so only this one is shown.
  currentLabel.replaceChildren(...[...current.children].map((child) => child.cloneNode(true)));
}

function sync() {
  if (!stops.length) return;
  const follower = driver === 'page' ? 'rail' : 'page';
  sides[follower].set(interpolate(sides[driver].get(), driver, follower));
  placed[follower] = sides[follower].get();
  highlight();
}

function onScroll(side) {
  if (side !== driver) {
    // Following the driver, unless something else moved this side, such as
    // dragging the scrollbar or tabbing to a link.
    const moved = placed[side] === null || Math.abs(sides[side].get() - placed[side]) > 2;
    if (!moved || performance.now() - driverMovedAt < TAKEOVER_MS) return;
    driver = side;
  }
  driverMovedAt = performance.now();
  sync();
}

function measure() {
  const items = [...document.querySelectorAll('[data-stop]')];
  const marks = [...markers.children];
  document.querySelector('.timeline').hidden = items.length === 0;
  if (!items.length) {
    stops = [];
    return;
  }

  const tops = items.map((item) => item.getBoundingClientRect().top + window.scrollY);
  // Leaves enough room below the last text for it to scroll to the first one's position.
  const room = document.documentElement.clientHeight - tops[0] - items.at(-1).offsetHeight;
  posts.style.paddingBottom = `${Math.max(64, room)}px`;

  stops = items.map((item, i) => ({
    marker: marks[i],
    page: tops[i] - tops[0],
    rail: marks[i].offsetTop + marks[i].offsetHeight / 2 - rail.clientHeight / 2,
  }));
  sync();
}

let measureQueued = false;
function queueMeasure() {
  if (measureQueued) return;
  measureQueued = true;
  requestAnimationFrame(() => {
    measureQueued = false;
    measure();
  });
}

for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
  window.addEventListener(
    type,
    (event) => {
      driver = rail.contains(event.target) ? 'rail' : 'page';
    },
    { passive: true, capture: true },
  );
}
window.addEventListener('scroll', () => onScroll('page'), { passive: true });
rail.addEventListener('scroll', () => onScroll('rail'), { passive: true });

// Mouse dragging. Touchscreens already scroll the timeline by swiping. Moving
// by the pointer's distance means that a plain click never jumps anywhere.
let dragY = null;
rail.addEventListener('pointerdown', (event) => {
  if (event.pointerType !== 'mouse' || event.button !== 0) return;
  dragY = event.clientY;
  rail.setPointerCapture(event.pointerId); // Keeps dragging outside the timeline.
  rail.classList.add('dragging');
});
rail.addEventListener('pointermove', (event) => {
  if (dragY === null) return;
  driver = 'rail';
  sides.rail.set(sides.rail.get() + dragY - event.clientY);
  dragY = event.clientY;
});
// Also fires after the button is released or the drag is cancelled.
rail.addEventListener('lostpointercapture', () => {
  dragY = null;
  rail.classList.remove('dragging');
});

window.addEventListener('resize', queueMeasure);
document.fonts?.ready.then(queueMeasure);

const resizeObserver = new ResizeObserver(queueMeasure);
resizeObserver.observe(rail);
for (const item of document.querySelectorAll('[data-stop]')) resizeObserver.observe(item);
measure();

/* ---------- Writing and publishing ---------- */

const composer = document.getElementById('composer');
if (composer) setUpComposer();

function setUpComposer() {
  const DRAFT_KEY = 'thoughts-draft';
  const titleInput = document.getElementById('title');
  const contentInput = document.getElementById('content');
  const trix = composer.querySelector('trix-editor');
  const status = document.getElementById('status');
  const defaultStatus = status.textContent;

  // Identifies this draft, so retrying can't publish it twice.
  let draftId = newId();
  let draftSaved = false;
  let ready = false;

  // crypto.randomUUID() isn't available over plain HTTP, but this is.
  function newId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  }

  function saveDraft() {
    if (!ready) return;
    try {
      if (titleInput.value || contentInput.value) {
        const draft = { id: draftId, title: titleInput.value, content: contentInput.value };
        localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
      } else {
        localStorage.removeItem(DRAFT_KEY);
      }
      draftSaved = true;
    } catch {
      draftSaved = false;
    }
  }

  function restoreDraft() {
    if (ready) return;
    try {
      const draft = JSON.parse(localStorage.getItem(DRAFT_KEY));
      if (draft) {
        draftId = draft.id;
        titleInput.value = draft.title;
        trix.editor.loadHTML(draft.content);
      }
    } catch {
      // Storage is unavailable or the draft is unreadable, so start empty.
    }
    ready = true;
  }

  function showStatus(message, { error = false, loginLink = false } = {}) {
    status.textContent = message;
    status.classList.toggle('error', error);
    if (loginLink) {
      const link = document.createElement('a');
      link.href = '/login';
      link.textContent = 'Log in';
      status.append(' ', link);
    }
  }

  function insertInOrder(parent, html, seq) {
    if (parent.querySelector(`:scope > [data-seq="${seq}"]`)) return null;
    const template = document.createElement('template');
    template.innerHTML = html;
    const element = template.content.firstElementChild;
    const older = [...parent.children].find((child) => Number(child.dataset.seq) < seq);
    parent.insertBefore(element, older ?? null);
    return element;
  }

  // The server has already sanitized this HTML.
  function addToPage({ seq, article, marker }) {
    document.getElementById('empty')?.remove();
    const element = insertInOrder(posts, article, seq);
    insertInOrder(markers, marker, seq);
    if (element) resizeObserver.observe(element);
    measure();
  }

  async function publish() {
    saveDraft();
    composer.inert = true; // Nothing typed while sending can be lost.
    showStatus('Publishing…');
    try {
      const response = await fetch('/posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: draftId, title: titleInput.value, content: contentInput.value }),
        signal: AbortSignal.timeout(20_000),
      });
      const result = await response.json();

      if (response.ok) {
        draftId = newId();
        titleInput.value = '';
        trix.editor.loadHTML('');
        saveDraft();
        addToPage(result);
        showStatus('Published.');
      } else if (response.status === 409) {
        // An earlier attempt got through, and the draft was edited afterwards.
        draftId = newId();
        saveDraft();
        addToPage(result);
        showStatus('An earlier version was already published. Publish again to add this one as a new text.', {
          error: true,
        });
      } else if (response.status === 401) {
        showStatus(
          draftSaved
            ? 'You’re signed out. Your draft is saved in this browser.'
            : 'You’re signed out. Copy your text before logging in, because this browser couldn’t save it.',
          { error: true, loginLink: true },
        );
      } else {
        showStatus(result.error, { error: true });
      }
    } catch {
      showStatus('Couldn’t confirm that this was published. It’s safe to try again.', { error: true });
    } finally {
      composer.inert = false;
      trix.focus({ preventScroll: true });
    }
  }

  function onEdit() {
    saveDraft();
    if (ready && !composer.inert && (titleInput.value || contentInput.value)) showStatus(defaultStatus);
  }

  titleInput.addEventListener('input', onEdit);
  trix.addEventListener('trix-change', onEdit);
  trix.addEventListener('trix-initialize', restoreDraft);
  if (trix.editor) restoreDraft();

  // Text only: no files, including images inside pasted content.
  trix.addEventListener('trix-file-accept', (event) => event.preventDefault());
  trix.addEventListener('trix-attachment-add', (event) => event.attachment.remove());

  composer.addEventListener('submit', (event) => {
    event.preventDefault();
    if (ready && !composer.inert) publish();
  });
  // Enter in the title moves to the contents instead of publishing.
  titleInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      trix.focus();
    }
  });
}
