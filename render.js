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

// Uses the server's TZ, so every reader sees the same date.
const fullDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeStyle: 'short' });
const shortDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium' });
const time = (post, format) =>
  `<time datetime="${escapeHtml(post.created_at)}">${format.format(new Date(post.created_at))}</time>`;

export function renderArticle(post) {
  return `<article class="post" data-stop data-seq="${post.seq}">
  ${time(post, fullDate)}
  ${post.title ? `<h2>${escapeHtml(post.title)}</h2>` : ''}
  <div class="content">${post.content}</div>
</article>`;
}

// Plain list items, not links: the timeline is for scrolling only.
export function renderMarker(post) {
  return `<li class="marker" data-seq="${post.seq}">
  ${time(post, shortDate)}
  ${post.title ? `<span class="marker-title">${escapeHtml(post.title)}</span>` : ''}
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
  </div>
  <div class="composer-footer">
    <p class="note" id="status" role="status">Once published, a text can’t be changed or removed.</p>
    <button type="submit">Publish</button>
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
