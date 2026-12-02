// Speech to text with Whisper, run locally, so recordings never leave this server.
// The model downloads on first use (or with `node transcribe.js --download`).

export const SAMPLE_RATE = 16_000;
const DEFAULTS = {
  model: 'onnx-community/whisper-base_timestamped',
  language: 'english',
  cacheDir: './models',
};
// A pause this long starts a new sentence even without punctuation.
const SENTENCE_PAUSE = 1.5;
const MAX_SENTENCE_WORDS = 40;

const round = (seconds) => Math.round(seconds * 100) / 100;

/**
 * Groups Whisper's word timestamps into sentences:
 * [{ text, start, end, words: [[start, end], …] }], one pair per word of `text`.
 */
export function toSentences(chunks) {
  const sentences = [];
  let current = null;
  let previousEnd = 0;
  for (const { text, timestamp } of chunks) {
    const word = text.trim();
    if (!word) continue;
    const start = round(timestamp[0] ?? previousEnd);
    const end = round(Math.max(start, timestamp[1] ?? start));
    if (current && start - previousEnd >= SENTENCE_PAUSE) current = null;
    if (!current) {
      current = { text: '', start, end, words: [] };
      sentences.push(current);
    }
    // Rarely, Whisper returns a "word" with spaces in it. Each part gets the same times.
    for (const part of word.split(/\s+/)) {
      current.text += (current.text ? ' ' : '') + part;
      current.words.push([start, end]);
    }
    current.end = end;
    previousEnd = end;
    if (/[.!?…]["')\]]*$/.test(word) || current.words.length >= MAX_SENTENCE_WORDS) current = null;
  }
  return sentences;
}

export function createTranscriber({
  model = DEFAULTS.model,
  language = DEFAULTS.language,
  cacheDir = DEFAULTS.cacheDir,
} = {}) {
  let loading = null;
  let queue = Promise.resolve();

  function load() {
    // Imported here so that the server and tests start without the model runtime.
    loading ??= import('@huggingface/transformers')
      .then(({ env, pipeline }) => {
        env.cacheDir = cacheDir;
        return pipeline('automatic-speech-recognition', model, { dtype: 'q8' });
      })
      .catch((error) => {
        loading = null; // Lets the next request try again.
        throw error;
      });
    return loading;
  }

  return {
    load,

    /** Takes 16 kHz mono samples. One recording at a time, because each one uses every core. */
    transcribe(samples) {
      const run = queue.then(async () => {
        const recognize = await load();
        const { chunks } = await recognize(samples, {
          language,
          task: 'transcribe',
          return_timestamps: 'word',
          chunk_length_s: 30,
        });
        return toSentences(chunks ?? []);
      });
      queue = run.catch(() => {});
      return run;
    },
  };
}

export function transcriberFromEnv(env = process.env) {
  return createTranscriber({
    model: env.WHISPER_MODEL || undefined,
    language: env.WHISPER_LANGUAGE || undefined,
    cacheDir: env.MODELS_PATH || undefined,
  });
}

// `node transcribe.js --download` fetches the model ahead of time, such as while building the image.
if (import.meta.main && process.argv.includes('--download')) {
  await transcriberFromEnv().load();
  console.log('Model ready.');
}
