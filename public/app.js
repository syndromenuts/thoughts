const posts = document.getElementById('posts');
const rail = document.getElementById('rail');
const markers = document.getElementById('markers');
const currentLabel = document.getElementById('current-label');

/* ---------- Dates in the reader's time zone ---------- */

// The same options as DATE_FORMATS in render.js, without a time zone, so the
// browser uses the reader's own.
const dateFormats = {
  full: new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeStyle: 'short' }),
  short: new Intl.DateTimeFormat('en-US', { dateStyle: 'medium' }),
};

function localizeDates(root) {
  for (const time of root.querySelectorAll('time[datetime][data-format]')) {
    const format = dateFormats[time.dataset.format];
    const date = new Date(time.dateTime);
    if (format && !Number.isNaN(date.getTime())) time.textContent = format.format(date);
  }
}
localizeDates(document);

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

/* ---------- Following a recording in its transcript ---------- */

function formatDuration(seconds) {
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const rest = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

const transcriptOf = (audio) => audio.closest('.post')?.querySelector('[data-transcript]');
const timed = (element) => ({ element, start: Number(element.dataset.start), end: Number(element.dataset.end) });

// The sentence being spoken stays marked until the next one starts, so the
// highlight doesn't flicker during short pauses. The same goes for words.
function latestStarted(items, time) {
  let found = null;
  for (const item of items) {
    if (item.start > time) break;
    found = item;
  }
  return found && time <= found.end + 1 ? found : null;
}

function highlightSpoken(audio) {
  const transcript = transcriptOf(audio);
  if (!transcript) return;
  const time = audio.currentTime;
  const sentence = latestStarted([...transcript.querySelectorAll('.sentence')].map(timed), time);
  const words = sentence ? [...sentence.element.querySelectorAll('[data-start]')].map(timed) : [];
  const word = latestStarted(words, time);
  for (const element of transcript.querySelectorAll('.speaking, .spoken')) {
    if (element !== sentence?.element && element !== word?.element) element.classList.remove('speaking', 'spoken');
  }
  sentence?.element.classList.add('speaking');
  word?.element.classList.add('spoken');
}

// Media events don't bubble, but they can be caught on the way down.
document.addEventListener(
  'play',
  (event) => {
    const audio = event.target;
    // One recording at a time.
    for (const other of document.querySelectorAll('audio')) if (other !== audio) other.pause();
    // timeupdate fires only a few times a second, which is too slow for words.
    const frame = () => {
      highlightSpoken(audio);
      if (!audio.paused && !audio.ended) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  },
  true,
);
document.addEventListener('seeked', (event) => highlightSpoken(event.target), true);

// A recording made in one browser may be in a format another can't play.
function showUnplayable(audio) {
  const note = audio.parentElement.querySelector('.unplayable');
  if (!note) return;
  audio.hidden = true;
  note.hidden = false;
}
for (const audio of document.querySelectorAll('audio[data-type]')) {
  if (!audio.canPlayType(audio.dataset.type)) showUnplayable(audio);
}
// canPlayType can say "maybe" and still fail, so a decoding error counts too.
document.addEventListener(
  'error',
  (event) => {
    const { target } = event;
    const code = target instanceof HTMLAudioElement && target.error?.code;
    if (code === MediaError.MEDIA_ERR_DECODE || code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) showUnplayable(target);
  },
  true,
);

// Clicking a published word plays the recording from there.
posts.addEventListener('click', (event) => {
  const word = event.target.closest('[data-transcript] [data-start]');
  const audio = word?.closest('.post').querySelector('audio');
  if (!audio || window.getSelection().toString()) return;
  audio.currentTime = Number(word.dataset.start);
  audio.play();
});

/* ---------- Writing and publishing ---------- */

const composer = document.getElementById('composer');
if (composer) setUpComposer();

function setUpComposer() {
  const DRAFT_KEY = 'thoughts-draft';
  const MAX_SECONDS = 10 * 60; // The server's limit too.
  const SAMPLE_RATE = 16_000; // What Whisper takes.
  const titleInput = document.getElementById('title');
  const contentInput = document.getElementById('content');
  const trix = composer.querySelector('trix-editor');
  const status = document.getElementById('status');
  const recordButton = document.getElementById('record');
  const removeButton = document.getElementById('remove-recording');
  const voiceDraft = document.getElementById('voice-draft');
  const draftAudio = document.getElementById('draft-audio');
  const transcriptEditor = document.getElementById('transcript-editor');
  const transcriptNote = document.getElementById('transcript-note');
  const defaultStatus = status.textContent;

  const canRecord = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder && window.OfflineAudioContext);
  recordButton.hidden = !canRecord;

  // Identifies this draft, so retrying can't publish it twice.
  let draftId = newId();
  let draftSaved = false;
  let started = false;
  let ready = false;
  // The draft's recording: { blob, duration, savedFor }. savedFor is the draft
  // id that the copy in IndexedDB belongs to.
  let voice = null;
  let recorder = null;

  // crypto.randomUUID() isn't available over plain HTTP, but this is.
  function newId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  }

  /* --- The recording's copy in IndexedDB, which can hold more than localStorage --- */

  function audioStore(mode, action) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('thoughts', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('drafts');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const transaction = db.transaction('drafts', mode);
        const result = action(transaction.objectStore('drafts'));
        transaction.oncomplete = () => {
          db.close();
          resolve(result.result);
        };
        transaction.onerror = transaction.onabort = () => {
          db.close();
          reject(transaction.error);
        };
      };
    });
  }
  const storeAudio = (value) => audioStore('readwrite', (store) => store.put(value, 'audio'));
  const loadAudio = () => audioStore('readonly', (store) => store.get('audio'));
  const forgetAudio = () => audioStore('readwrite', (store) => store.delete('audio')).catch(() => {});

  async function saveAudio() {
    const attached = voice;
    const id = draftId;
    attached.saving = id;
    try {
      await storeAudio({ id, blob: attached.blob, duration: attached.duration });
      attached.savedFor = id;
    } catch {
      // draftSaved stays false, so a sign-out warns that the recording could be lost.
    } finally {
      attached.saving = null;
    }
    saveDraft();
  }

  /* --- Drafts --- */

  // Times stay with each sentence. Word times stay while the number of words
  // does, so correcting a word keeps them.
  function readTranscript() {
    return [...transcriptEditor.children]
      .map((element) => {
        const text = element.textContent.replace(/\s+/g, ' ').trim();
        const { start, end, words } = element.sentence;
        return { text, start, end, words: words?.length === text.split(' ').length ? words : null };
      })
      .filter((sentence) => sentence.text);
  }

  function saveDraft() {
    if (!ready) return;
    if (voice && voice.savedFor !== draftId && voice.saving !== draftId) saveAudio();
    try {
      if (titleInput.value || contentInput.value || voice) {
        const draft = { id: draftId, title: titleInput.value, content: contentInput.value };
        if (voice) draft.transcript = readTranscript();
        localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
      } else {
        localStorage.removeItem(DRAFT_KEY);
      }
      draftSaved = !voice || voice.savedFor === draftId;
    } catch {
      draftSaved = false;
    }
  }

  async function restoreDraft() {
    if (started) return;
    started = true;
    let draft = null;
    try {
      draft = JSON.parse(localStorage.getItem(DRAFT_KEY));
      if (draft) {
        draftId = draft.id;
        titleInput.value = draft.title;
        trix.editor.loadHTML(draft.content);
      }
    } catch {
      // Storage is unavailable or the draft is unreadable, so start empty.
    }
    if (draft?.transcript) {
      let saved = null;
      try {
        saved = await loadAudio();
      } catch {
        // Handled below, like a missing recording.
      }
      if (saved?.id === draftId) attachVoice({ ...saved, savedFor: draftId }, draft.transcript);
      else if (!draft.content) {
        // The recording is gone, but its words don't have to be.
        const paragraph = document.createElement('div');
        paragraph.textContent = draft.transcript.map((sentence) => sentence.text).join(' ');
        trix.editor.loadHTML(paragraph.outerHTML);
      }
    }
    ready = true;
    saveDraft();
  }

  /* --- Status and the page --- */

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

  function showSignedOut() {
    showStatus(
      draftSaved
        ? 'You’re signed out. Your draft is saved in this browser.'
        : 'You’re signed out. Copy your text before logging in, because this browser couldn’t save it.',
      { error: true, loginLink: true },
    );
  }

  function insertInOrder(parent, html, seq) {
    if (parent.querySelector(`:scope > [data-seq="${seq}"]`)) return null;
    const template = document.createElement('template');
    template.innerHTML = html;
    const element = template.content.firstElementChild;
    localizeDates(element);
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

  /* --- Recording --- */

  function setTranscript(sentences) {
    transcriptEditor.replaceChildren(
      ...sentences.map((sentence) => {
        const element = document.createElement('p');
        element.className = 'sentence';
        element.contentEditable = 'plaintext-only';
        if (element.contentEditable !== 'plaintext-only') element.contentEditable = 'true';
        element.spellcheck = true;
        element.textContent = sentence.text;
        element.dataset.start = sentence.start;
        element.dataset.end = sentence.end;
        element.sentence = sentence;
        return element;
      }),
    );
    transcriptNote.textContent = sentences.length
      ? 'Transcript. Click a sentence to correct it.'
      : 'No speech was recognized. You can still publish the recording.';
  }

  // Shows a recording in the draft, in place of the text editor.
  function attachVoice(attached, transcript = []) {
    if (draftAudio.src) URL.revokeObjectURL(draftAudio.src);
    voice = attached;
    draftAudio.src = URL.createObjectURL(attached.blob);
    setTranscript(transcript);
    showVoice(true);
  }

  function detachVoice() {
    voice = null;
    draftAudio.pause();
    if (draftAudio.src) URL.revokeObjectURL(draftAudio.src);
    draftAudio.removeAttribute('src');
    transcriptEditor.replaceChildren();
    showVoice(false);
    forgetAudio();
  }

  function showVoice(on) {
    composer.classList.toggle('has-recording', on);
    voiceDraft.hidden = !on;
    removeButton.hidden = !on;
    recordButton.hidden = on || !canRecord;
    measure();
  }

  // Whisper takes 16 kHz mono. Browsers can decode their own recordings, so
  // the server doesn't need to.
  async function decode(blob) {
    const context = new OfflineAudioContext(1, 1, SAMPLE_RATE);
    const audio = await context.decodeAudioData(await blob.arrayBuffer());
    const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
    const pcm = new Int16Array(audio.length);
    for (let i = 0; i < pcm.length; i++) {
      let sum = 0;
      for (const channel of channels) sum += channel[i];
      pcm[i] = Math.max(-1, Math.min(1, sum / channels.length)) * 0x7fff;
    }
    return { pcm, duration: audio.duration };
  }

  async function startRecording() {
    let stream;
    try {
      // Mono: a second channel would spend bits on the same voice.
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
    } catch {
      showStatus('Couldn’t use the microphone. Check that this site is allowed to use it.', { error: true });
      return;
    }
    const type = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find((type) =>
      MediaRecorder.isTypeSupported(type),
    );
    const chunks = [];
    // Opus keeps speech clear at 24 kbps. Safari's AAC needs more to sound right.
    const bitrate = type?.includes('opus') ? 24_000 : 48_000;
    recorder = new MediaRecorder(stream, { mimeType: type, audioBitsPerSecond: bitrate });
    recorder.addEventListener('dataavailable', (event) => {
      if (event.data.size) chunks.push(event.data);
    });
    const startedAt = performance.now();
    const timer = setInterval(() => {
      const seconds = (performance.now() - startedAt) / 1000;
      recordButton.textContent = `Stop ${formatDuration(seconds)}`;
      if (seconds >= MAX_SECONDS) recorder.stop();
    }, 250);
    recorder.addEventListener(
      'stop',
      () => {
        clearInterval(timer);
        for (const track of stream.getTracks()) track.stop();
        const blob = new Blob(chunks, { type: recorder.mimeType || type || chunks[0]?.type });
        recorder = null;
        recordButton.textContent = 'Record';
        recordButton.classList.remove('recording');
        transcribe(blob);
      },
      { once: true },
    );
    recorder.start(1000);
    recordButton.textContent = 'Stop 0:00';
    recordButton.classList.add('recording');
    showStatus(`Recording. It stops by itself after ${MAX_SECONDS / 60} minutes.`);
  }

  async function transcribe(blob) {
    composer.inert = true;
    showStatus('Transcribing…');
    try {
      let decoded;
      try {
        decoded = await decode(blob);
      } catch {
        showStatus('Couldn’t read this recording. Try recording again.', { error: true });
        return;
      }
      blob = await withDuration(blob, decoded.duration);
      attachVoice({ blob, duration: decoded.duration, savedFor: null });
      transcriptNote.textContent = 'Transcribing…';
      saveDraft();
      const noTranscript = 'There’s no transcript, but you can still publish the recording.';
      try {
        const response = await fetch('/transcriptions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: decoded.pcm,
          signal: AbortSignal.timeout(10 * 60_000),
        });
        const result = await response.json();
        if (response.ok) {
          setTranscript(result.transcript);
          saveDraft();
          showStatus(result.transcript.length ? 'Check the transcript, then publish.' : defaultStatus);
        } else if (response.status === 401) {
          transcriptNote.textContent = noTranscript;
          showSignedOut();
        } else {
          transcriptNote.textContent = noTranscript;
          showStatus(`${result.error} The recording is still attached.`, { error: true });
        }
      } catch {
        transcriptNote.textContent = noTranscript;
        showStatus('Couldn’t transcribe this recording. It’s still attached.', { error: true });
      }
    } finally {
      composer.inert = false;
    }
  }

  function toBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  /* --- WebM duration --- */

  // MediaRecorder writes WebM without its duration, and browsers can't seek
  // in it then. Returns the file with the duration written in, or null when
  // its layout isn't one this understands.
  function setWebmDuration(bytes, seconds) {
    const SEGMENT = 0x18538067, INFO = 0x1549a966, CLUSTER = 0x1f43b675, SEEK_HEAD = 0x114d9b74;
    const TIMECODE_SCALE = 0x2ad7b1, DURATION = 0x4489;

    // An element's ID keeps its length marker. Its size doesn't, and all ones means unknown.
    function element(position) {
      const idLength = Math.clz32(bytes[position]) - 23;
      const sizeLength = Math.clz32(bytes[position + idLength]) - 23;
      if (idLength < 1 || idLength > 4 || sizeLength < 1 || sizeLength > 8) return null;
      let id = 0;
      for (let i = 0; i < idLength; i++) id = id * 256 + bytes[position + i];
      let size = bytes[position + idLength] & (0xff >> sizeLength);
      let unknown = size === 0xff >> sizeLength;
      for (let i = 1; i < sizeLength; i++) {
        const byte = bytes[position + idLength + i];
        size = size * 256 + byte;
        unknown &&= byte === 0xff;
      }
      const dataStart = position + idLength + sizeLength;
      return { id, position, sizeLength, dataStart, size: unknown ? Infinity : size, end: dataStart + size };
    }
    function children(parent, stopAt = Infinity) {
      const found = [];
      for (let position = parent.dataStart; position < Math.min(parent.end, bytes.length); ) {
        const child = element(position);
        if (!child || child.id === stopAt) break;
        found.push(child);
        position = child.end;
      }
      return found;
    }
    function writeSize(target, value) {
      if (value >= 2 ** (7 * target.sizeLength) - 1) return false;
      for (let i = target.sizeLength - 1; i > 0; i--) {
        bytes[target.dataStart - target.sizeLength + i] = value % 256;
        value = Math.floor(value / 256);
      }
      bytes[target.dataStart - target.sizeLength] = (0x80 >> (target.sizeLength - 1)) | value;
      return true;
    }

    const header = element(0);
    const segment = header && element(header.end);
    if (segment?.id !== SEGMENT) return null;
    const top = children(segment, CLUSTER);
    const info = top.find((child) => child.id === INFO);
    if (!info) return null;
    const fields = children(info);
    const scale = fields.find((field) => field.id === TIMECODE_SCALE);
    let ticks = 1_000_000;
    if (scale) {
      ticks = 0;
      for (let i = scale.dataStart; i < scale.end; i++) ticks = ticks * 256 + bytes[i];
    }
    const value = (seconds * 1e9) / ticks;

    const existing = fields.find((field) => field.id === DURATION);
    if (existing?.size === 8 || existing?.size === 4) {
      const view = new DataView(bytes.buffer, bytes.byteOffset + existing.dataStart, existing.size);
      if (existing.size === 8) view.setFloat64(0, value);
      else view.setFloat32(0, value);
      return bytes;
    }
    // Inserting moves everything after it, which would break a seek index.
    if (existing || top.some((child) => child.id === SEEK_HEAD && child.size > 0)) return null;
    const added = new Uint8Array(11);
    added.set([0x44, 0x89, 0x88]);
    new DataView(added.buffer).setFloat64(3, value);
    if (!writeSize(info, info.size + added.length)) return null;
    if (segment.size !== Infinity && !writeSize(segment, segment.size + added.length)) return null;
    const result = new Uint8Array(bytes.length + added.length);
    result.set(bytes.subarray(0, info.end));
    result.set(added, info.end);
    result.set(bytes.subarray(info.end), info.end + added.length);
    return result;
  }

  async function withDuration(blob, seconds) {
    if (!/^audio\/webm/i.test(blob.type)) return blob;
    try {
      const fixed = setWebmDuration(new Uint8Array(await blob.arrayBuffer()), seconds);
      return fixed ? new Blob([fixed], { type: blob.type }) : blob;
    } catch {
      return blob; // Still plays, just without seeking in some browsers.
    }
  }

  /* --- Publishing --- */

  async function publish() {
    saveDraft();
    composer.inert = true; // Nothing typed while sending can be lost.
    showStatus('Publishing…');
    try {
      const post = { id: draftId, title: titleInput.value, content: contentInput.value };
      if (voice) {
        post.content = '';
        post.recording = {
          type: voice.blob.type,
          audio: await toBase64(voice.blob),
          duration: voice.duration,
          transcript: readTranscript(),
        };
      }
      const response = await fetch('/posts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(post),
        signal: AbortSignal.timeout(voice ? 5 * 60_000 : 20_000),
      });
      const result = await response.json();

      if (response.ok) {
        draftId = newId();
        titleInput.value = '';
        // Text written before recording stays for the next draft.
        if (voice) detachVoice();
        else trix.editor.loadHTML('');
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
        showSignedOut();
      } else {
        showStatus(result.error, { error: true });
      }
    } catch {
      showStatus('Couldn’t confirm that this was published. It’s safe to try again.', { error: true });
    } finally {
      composer.inert = false;
      if (!voice) trix.focus({ preventScroll: true });
    }
  }

  function onEdit() {
    saveDraft();
    if (ready && !composer.inert && !recorder && (titleInput.value || contentInput.value || voice)) {
      showStatus(defaultStatus);
    }
  }

  titleInput.addEventListener('input', onEdit);
  trix.addEventListener('trix-change', onEdit);
  transcriptEditor.addEventListener('input', onEdit);
  // Each sentence is one line, with its own times.
  transcriptEditor.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') event.preventDefault();
  });
  trix.addEventListener('trix-initialize', restoreDraft);
  if (trix.editor) restoreDraft();

  // Text only: no files, including images inside pasted content.
  trix.addEventListener('trix-file-accept', (event) => event.preventDefault());
  trix.addEventListener('trix-attachment-add', (event) => event.attachment.remove());

  recordButton.addEventListener('click', () => {
    if (recorder) recorder.stop();
    else if (ready && !composer.inert) startRecording();
  });
  removeButton.addEventListener('click', () => {
    if (!confirm('Remove this recording and its transcript?')) return;
    detachVoice();
    saveDraft();
    showStatus(defaultStatus);
  });

  composer.addEventListener('submit', (event) => {
    event.preventDefault();
    if (ready && !composer.inert && !recorder) publish();
  });
  // Enter in the title moves to the contents instead of publishing.
  titleInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      if (voice) transcriptEditor.firstElementChild?.focus();
      else trix.focus();
    }
  });
}
