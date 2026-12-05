import sanitizeHtml from 'sanitize-html';

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text) => text.replace(/[&<>"']/g, (char) => ESCAPES[char]);

/** Keeps only the formatting that Trix can produce. */
export function cleanContent(html) {
  return sanitizeHtml(html, {
    allowedTags: ['div', 'p', 'br', 'strong', 'b', 'em', 'i', 'del', 'a', 'h3', 'blockquote', 'pre', 'ul', 'ol', 'li'],
    allowedAttributes: { a: ['href', 'rel'] },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowProtocolRelative: false,
    nestingLimit: 50,
    transformTags: {
      // The page and each title already use h1 and h2.
      h1: 'h3',
      a: (tagName, { href = '' }) => ({
        tagName,
        attribs: /^(https?:\/\/|mailto:)/i.test(href) ? { href, rel: 'noopener nofollow' } : {},
      }),
    },
  }).trim();
}

export function isBlank(html) {
  const text = sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} });
  return text.replace(/&nbsp;|[\s\u200B-\u200D\u2060\uFEFF]/g, '') === '';
}

// Dates are stored and rendered in UTC. app.js rewrites each one in the reader's
// own time zone, using the same options, which data-format names.
const DATE_FORMATS = {
  full: { dateStyle: 'long', timeStyle: 'short' },
  short: { dateStyle: 'medium' },
};
const formatters = Object.fromEntries(
  Object.entries(DATE_FORMATS).map(([name, options]) => [name, new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' })]),
);
const time = (post, format) =>
  `<time datetime="${escapeHtml(post.created_at)}" data-format="${format}">${formatters[format].format(new Date(post.created_at))}</time>`;

// A silence this long between sentences starts a new paragraph.
const PARAGRAPH_PAUSE = 2;

export function formatDuration(seconds) {
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const rest = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

// Every sentence and word carries its times, so app.js can follow along with the audio.
function renderSentence({ text, start, end, words }) {
  const inner = words
    ? text
        .split(' ')
        .map((word, i) => `<span data-start="${words[i][0]}" data-end="${words[i][1]}">${escapeHtml(word)}</span>`)
        .join(' ')
    : escapeHtml(text);
  return `<span class="sentence" data-start="${start}" data-end="${end}">${inner}</span>`;
}

function renderTranscript(sentences) {
  const paragraphs = [];
  let previousEnd = -Infinity;
  for (const sentence of sentences) {
    if (sentence.start - previousEnd >= PARAGRAPH_PAUSE) paragraphs.push([]);
    paragraphs.at(-1).push(renderSentence(sentence));
    previousEnd = sentence.end;
  }
  return paragraphs.map((sentences) => `<p>${sentences.join(' ')}</p>`).join('\n');
}

// The recording comes first. Its transcript is folded away until opened.
// Older browsers can't play every format another browser records (Safari and
// WebM, for one). For them the player gives way to a download link.
const EXTENSIONS = { webm: 'webm', ogg: 'ogg', mp4: 'm4a' };

function renderRecording(post) {
  const { type, transcript } = post.recording;
  const extension = EXTENSIONS[type.match(/^audio\/(\w+)/)?.[1]] ?? 'audio';
  return `<div class="player">
    <audio controls preload="metadata" src="/recordings/${post.id}" data-type="${escapeHtml(type)}"></audio>
    <p class="note unplayable" hidden>This browser can’t play this recording. <a href="/recordings/${post.id}" download="recording.${extension}">Download it</a>${transcript.length ? ' or read the transcript below' : ''}.</p>
  </div>
  ${
    transcript.length
      ? `<details class="transcript">
    <summary>Transcript</summary>
    <div class="content" data-transcript>${renderTranscript(transcript)}</div>
  </details>`
      : ''
  }`;
}

export function renderArticle(post) {
  const { recording } = post;
  return `<article class="post${recording ? ' voice' : ''}" data-stop data-seq="${post.seq}">
  ${time(post, 'full')}${recording ? `<span class="duration"> · ${formatDuration(recording.duration)}</span>` : ''}
  ${post.title ? `<h2>${escapeHtml(post.title)}</h2>` : ''}
  ${recording ? renderRecording(post) : `<div class="content">${post.content}</div>`}
</article>`;
}

// Plain list items, not links: the timeline is for scrolling only.
export function renderMarker(post) {
  const title = post.title || (post.recording ? 'Voice recording' : '');
  return `<li class="marker" data-seq="${post.seq}">
  ${time(post, 'short')}
  ${title ? `<span class="marker-title">${escapeHtml(title)}</span>` : ''}
</li>`;
}

function layout({ body, head = '' }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Thoughts</title>
<link rel="icon" href="data:,">
${head}
<link rel="stylesheet" href="/assets/style.css">
</head>
<body>
${body}
</body>
</html>`;
}

// Laid out like renderArticle, so a draft looks the way it will once published.
// The toolbar is placed here because Trix would otherwise put it inside the box.
const EDITOR = `<form class="composer" id="composer" data-stop>
  <trix-toolbar id="toolbar"></trix-toolbar>
  <div class="post">
    <div><span class="post-date">Now</span></div>
    <input class="title-input" id="title" type="text" maxlength="200" placeholder="Title (optional)" aria-label="Title (optional)" autocomplete="off">
    <input id="content" type="hidden">
    <trix-editor class="content" input="content" toolbar="toolbar" placeholder="What are you thinking?" aria-label="Contents"></trix-editor>
    <div class="voice-draft" id="voice-draft" hidden>
      <div class="player"><audio id="draft-audio" controls></audio></div>
      <p class="note" id="transcript-note">Transcript. Click any sentence to correct it.</p>
      <div class="content transcript-editor" id="transcript-editor" data-transcript aria-label="Transcript"></div>
    </div>
  </div>
  <div class="composer-footer">
    <p class="note" id="status" role="status">Once published, a text can’t be changed or removed.</p>
    <div class="actions">
      <button type="button" class="secondary" id="record" hidden>Record</button>
      <button type="button" class="quiet" id="remove-recording" hidden>Remove recording</button>
      <button type="submit">Publish</button>
    </div>
  </div>
  <noscript><p>Writing needs JavaScript. You can still read below.</p></noscript>
</form>`;

export function renderHome({ posts, signedIn }) {
  // app.js loads before Trix so that it's listening when the editor starts.
  const head = signedIn
    ? `<link rel="stylesheet" href="/assets/trix.css">
<script src="/assets/app.js" defer></script>
<script src="/assets/trix.js" defer></script>`
    : '<script src="/assets/app.js" defer></script>';

  return layout({
    head,
    body: `<div class="page">
<main>
  <header>
    <h1>Thoughts</h1>
    ${signedIn ? '<form method="post" action="/logout"><button class="quiet">Log out</button></form>' : '<a class="quiet" href="/login">Log in</a>'}
  </header>
  ${signedIn ? EDITOR : ''}
  <div class="posts" id="posts">
${posts.length ? posts.map(renderArticle).join('\n') : '<p class="empty" id="empty">Nothing here yet.</p>'}
  </div>
</main>
<aside class="timeline">
  <div class="rail" id="rail" role="region" aria-label="Timeline" tabindex="0">
    <ol id="markers">
${signedIn ? '<li class="marker"><span>Now</span></li>' : ''}
${posts.map(renderMarker).join('\n')}
    </ol>
  </div>
  <div class="current-label" id="current-label" aria-hidden="true"></div>
</aside>
</div>`,
  });
}

export function renderLogin({ error = '' } = {}) {
  return layout({
    body: `<main class="login">
  <h1>Thoughts</h1>
  <form method="post" action="/login">
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
    ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
    <button type="submit">Log in</button>
  </form>
</main>`,
  });
}
