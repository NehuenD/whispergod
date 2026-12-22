import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAiCompatibleAsr, normalizeTranscriptText } from '../src/asr/openai-compatible.js';
import { encodeWav } from '../src/audio/wav.js';

test('normalizeTranscriptText folds whisper.cpp newline-joined segments into one line', () => {
  const raw = "There's something that happens with the copy/paste or\n however it works.\n It seems to wrap at a width.";
  assert.equal(
    normalizeTranscriptText(raw),
    "There's something that happens with the copy/paste or however it works. It seems to wrap at a width.",
  );
});

test('normalizeTranscriptText tolerates null/undefined and collapses tabs', () => {
  assert.equal(normalizeTranscriptText(undefined), '');
  assert.equal(normalizeTranscriptText(null), '');
  assert.equal(normalizeTranscriptText('  a\t\tb  '), 'a b');
});

test('transcribe collapses newlines in text and segment text', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        text: 'hello there\n how are you',
        language: 'en',
        duration: 1.5,
        segments: [
          { start: 0, end: 0.5, text: 'hello there\n' },
          { start: 0.5, end: 1.5, text: ' how are you' },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;

  try {
    const asr = new OpenAiCompatibleAsr({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'x', model: 'whisper-1' });
    const samples = new Float32Array(16000).fill(0.5);
    const result = await asr.transcribe(samples, 16000);
    assert.equal(result.text, 'hello there how are you');
    assert.deepEqual(
      result.segments?.map((s) => s.text),
      ['hello there', 'how are you'],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('transcribeChunks uploads the same WAV the joined array would produce', async () => {
  const originalFetch = globalThis.fetch;
  let uploaded: Uint8Array | null = null;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const form = init.body as FormData;
    const file = form.get('file') as Blob;
    uploaded = new Uint8Array(await file.arrayBuffer());
    return new Response(JSON.stringify({ text: 'hello', duration: 1 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  try {
    const asr = new OpenAiCompatibleAsr({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'x', model: 'whisper-1' });
    const chunks = [
      new Float32Array(8000).fill(0.25),
      new Float32Array(8000).fill(-0.5),
      new Float32Array(400).fill(0.1),
    ];
    const joined = new Float32Array(16_400);
    joined.set(chunks[0]!, 0);
    joined.set(chunks[1]!, 8000);
    joined.set(chunks[2]!, 16_000);

    const result = await asr.transcribeChunks(chunks, 16000);
    assert.equal(result.text, 'hello');
    assert.ok(uploaded);
    assert.deepEqual(Buffer.from(uploaded!), Buffer.from(encodeWav(joined, 16000)));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('transcribeChunks resamples once when the capture rate differs', async () => {
  const originalFetch = globalThis.fetch;
  let uploaded: Uint8Array | null = null;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const form = init.body as FormData;
    const file = form.get('file') as Blob;
    uploaded = new Uint8Array(await file.arrayBuffer());
    return new Response(JSON.stringify({ text: 'ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  try {
    const asr = new OpenAiCompatibleAsr({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'x', model: 'whisper-1' });
    // 48 kHz in, 16 kHz target: the header must say 16000 and the data must be
    // one third of the input length.
    const chunks = [new Float32Array(4800).fill(0.4), new Float32Array(4800).fill(0.4)];
    await asr.transcribeChunks(chunks, 48000);
    assert.ok(uploaded);
    const view = new DataView(uploaded!.buffer, uploaded!.byteOffset, uploaded!.byteLength);
    assert.equal(view.getUint32(24, true), 16000);
    assert.equal(view.getUint32(40, true), 3200 * 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('transcribe reconstructs text from segments when the text field is missing', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        segments: [
          { start: 0, end: 0.5, text: 'one' },
          { start: 0.5, end: 1, text: 'two' },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;

  try {
    const asr = new OpenAiCompatibleAsr({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'x', model: 'whisper-1' });
    const samples = new Float32Array(16000).fill(0.5);
    const result = await asr.transcribe(samples, 16000);
    assert.equal(result.text, 'one two');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const BUG_PROMPT = 'Qwen, Whispergod. Qwen, Whispergod';

/** Run the client against a canned backend response. */
async function transcribeWith(body: unknown, prompt?: string) {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    // Record what the prompt field carried, to prove the request itself is
    // unchanged and the scrub is a response-side guard.
    const form = init.body as FormData;
    requests.push(String(form.get('prompt') ?? ''));
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  try {
    const asr = new OpenAiCompatibleAsr({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'x', model: 'whisper-1' });
    const samples = new Float32Array(16000).fill(0.5);
    const result = await asr.transcribe(samples, 16000, prompt ? { prompt } : {});
    return { result, requests };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('transcribe drops a prompt echo decoded from silence', async () => {
  // whisper.cpp answers a silent hold with the initial prompt it was primed
  // with. That is not a transcript, and it used to be pasted into the document.
  const { result } = await transcribeWith(
    { text: ' Qwen, Whispergod\n', language: 'en', segments: [{ start: 0, end: 30, text: ' Qwen, Whispergod' }] },
    BUG_PROMPT,
  );
  assert.equal(result.text, '');
  assert.equal(result.segments, undefined);
});

test('transcribe strips a prompt echo prepended to real speech', async () => {
  const { result } = await transcribeWith(
    {
      text: ' Qwen, Whispergod\n Okay, before I restart, I got two other tasks.\n',
      language: 'en',
      segments: [
        { start: 0, end: 2, text: ' Qwen, Whispergod' },
        { start: 2, end: 5, text: ' Okay, before I restart, I got two other tasks.' },
      ],
    },
    BUG_PROMPT,
  );
  assert.equal(result.text, 'Okay, before I restart, I got two other tasks.');
  assert.deepEqual(
    result.segments?.map((s) => s.text),
    ['Okay, before I restart, I got two other tasks.'],
  );
});

test('transcribe drops punctuation-only decoder output', async () => {
  // A 2 s clip of room tone comes back as " ." from whisper.cpp.
  const { result } = await transcribeWith({ text: ' .\n', segments: [{ start: 0, end: 2, text: ' .' }] }, BUG_PROMPT);
  assert.equal(result.text, '');
});

test('transcribe sends the prompt as before; the guard is response-side', async () => {
  const { result, requests } = await transcribeWith({ text: 'Hello there.' }, BUG_PROMPT);
  assert.equal(result.text, 'Hello there.');
  assert.deepEqual(requests, [BUG_PROMPT]);
});

test('transcribe keeps a genuine dictation that mentions a dictionary word', async () => {
  const { result } = await transcribeWith(
    { text: 'Qwen is the model I run locally.' },
    BUG_PROMPT,
  );
  assert.equal(result.text, 'Qwen is the model I run locally.');
});

test('the speech.cpp request omits model, temperature and prompt when the backend refuses them', async () => {
  // speech.cpp names the model it serves (a mismatched `model` is a 404) and
  // answers 400 for a request option the model does not implement, so its
  // client must send only what is accepted.
  const originalFetch = globalThis.fetch;
  const fields = new Map<string, string>();
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const form = init.body as FormData;
    for (const [key, value] of form.entries()) {
      fields.set(key, typeof value === 'string' ? value : `file:${(value as File).name}`);
    }
    return new Response(JSON.stringify({ text: 'hola' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  try {
    const asr = new OpenAiCompatibleAsr({
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: '',
      model: '',
      sendModel: false,
      sendTemperature: false,
      sendPrompt: false,
    });
    const samples = new Float32Array(16000).fill(0.5);
    await asr.transcribe(samples, 16000, { language: 'es', prompt: 'Qwen, whistle', temperature: 0.2 });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fields.get('model'), undefined);
  assert.equal(fields.get('temperature'), undefined);
  assert.equal(fields.get('prompt'), undefined);
  assert.equal(fields.get('file'), 'file:audio.wav');
  assert.equal(fields.get('response_format'), 'verbose_json');
  assert.equal(fields.get('language'), 'es');
});

test('the OpenAI-shaped request still sends model, temperature and prompt by default', async () => {
  const originalFetch = globalThis.fetch;
  const fields = new Map<string, string>();
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const form = init.body as FormData;
    for (const [key, value] of form.entries()) {
      if (typeof value === 'string') fields.set(key, value);
    }
    return new Response(JSON.stringify({ text: 'ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  try {
    const asr = new OpenAiCompatibleAsr({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'x', model: 'whisper-1' });
    await asr.transcribe(new Float32Array(16000).fill(0.5), 16000, { prompt: 'Qwen', temperature: 0.2 });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fields.get('model'), 'whisper-1');
  assert.equal(fields.get('prompt'), 'Qwen');
  assert.equal(fields.get('temperature'), '0.2');
});
