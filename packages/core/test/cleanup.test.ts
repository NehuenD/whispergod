import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanDictationLocally, needsNeuralCleanup } from '../src/cleanup.js';

test('cleanDictationLocally strips hesitation fillers and stutters in English and Spanish', () => {
  assert.equal(
    cleanDictationLocally('Um, we need the the quarterly report, uh, by Friday.', { language: 'en' }),
    'We need the quarterly report, by Friday.',
  );
  assert.equal(
    cleanDictationLocally('Eh, creo que el el documento está listo, mmm.', { language: 'es' }),
    'Creo que el documento está listo.',
  );
  // Spanish demonstrative "este" must not be confused with a filler word.
  assert.equal(
    cleanDictationLocally('Este documento es importante para este proyecto.', { language: 'es' }),
    'Este documento es importante para este proyecto.',
  );
});

test('cleanDictationLocally resolves guarded self-corrections when neural tagger did not run', () => {
  assert.equal(
    cleanDictationLocally('Meet on Tuesday, no wait, Thursday.', { language: 'en', taggerApplied: false }),
    'Meet on Thursday.',
  );
  assert.equal(
    cleanDictationLocally('Envía el archivo el martes, no perdón, el jueves.', { language: 'es', taggerApplied: false }),
    'Envía el archivo el jueves.',
  );
  // When neural tagger already ran, skip regex self-correction heuristics.
  assert.equal(
    cleanDictationLocally('Wait no one told me.', { language: 'en', taggerApplied: true }),
    'Wait no one told me.',
  );
});

test('cleanDictationLocally formats spoken emails and URLs in English and Spanish', () => {
  assert.equal(
    cleanDictationLocally('Send it to John dot Doe at gmail dot com', { language: 'en' }),
    'Send it to john.doe@gmail.com.',
  );
  assert.equal(
    cleanDictationLocally('Escríbeme a maria punto gomez arroba empresa punto com punto ar', { language: 'es' }),
    'Escríbeme a maria.gomez@empresa.com.ar.',
  );
  assert.equal(
    cleanDictationLocally('Open https colon slash slash docs dot whispergod dot dev', { language: 'en' }),
    'Open https://docs.whispergod.dev.',
  );
  // Ordinary prepositional phrase "at ... dot ..." must not turn into an email or dot.
  assert.equal(
    cleanDictationLocally('Meet me at the office dot by five.', { language: 'en' }),
    'Meet me at the office dot by five.',
  );
});

test('cleanDictationLocally formats spoken times, percentages, and currencies', () => {
  assert.equal(
    cleanDictationLocally('Call me at two thirty pm or 9 am for fifty percent off', { language: 'en' }),
    'Call me at 2:30 PM or 9:00 AM for 50% off.',
  );
  assert.equal(
    cleanDictationLocally('The budget is twenty five dollars and 10 euros', { language: 'en' }),
    'The budget is $25 and €10.',
  );
  assert.equal(
    cleanDictationLocally('Nos vemos a las tres y media de la tarde con cincuenta por ciento', { language: 'es' }),
    'Nos vemos a las 3:30 PM con 50%.',
  );
  assert.equal(
    cleanDictationLocally('El precio es cincuenta dólares a las diez menos cuarto', { language: 'es' }),
    'El precio es $50 a las 9:45.',
  );
  // Plain Spanish count "dos personas" must not become a time.
  assert.equal(
    cleanDictationLocally('Vienen a las dos personas del equipo.', { language: 'es' }),
    'Vienen a las dos personas del equipo.',
  );
});

test('cleanDictationLocally handles spoken punctuation commands and preserves line breaks', () => {
  assert.equal(
    cleanDictationLocally('Hi team comma new line Let us ship today period new paragraph Thanks', { language: 'en' }),
    'Hi team,\nLet us ship today.\n\nThanks.',
  );
  assert.equal(
    cleanDictationLocally('Hola equipo coma nueva línea Seguimos mañana signo de interrogación', { language: 'es' }),
    'Hola equipo,\nSeguimos mañana?',
  );
  // Idiomatic "period of time" must stay prose.
  assert.equal(
    cleanDictationLocally('We waited for a period of time.', { language: 'en' }),
    'We waited for a period of time.',
  );
});

test('cleanDictationLocally respects removeFillers=false and punctuate=false', () => {
  assert.equal(
    cleanDictationLocally('um hello world', { language: 'en', removeFillers: false, punctuate: false }),
    'um hello world',
  );
  assert.equal(
    cleanDictationLocally('um john at gmail dot com', { language: 'en', removeFillers: true, punctuate: false }),
    'john@gmail.com',
  );
});

test('needsNeuralCleanup bypasses clean punctuated prose and deterministic-only hesitations', () => {
  assert.equal(needsNeuralCleanup('Send the quarterly report to Sarah by Friday.'), false);
  assert.equal(needsNeuralCleanup('Can we reschedule the meeting to 3 PM?'), false);
  // Unambiguous hesitation fillers & adjacent stutters are handled deterministically in <0.1 ms.
  assert.equal(needsNeuralCleanup('Um, send the report to Sarah by Friday.'), false);
  assert.equal(needsNeuralCleanup('We need the the quarterly report, uh, by Friday.'), false);
  // Recurring ordinary articles/prepositions must not trigger false-start restarts.
  assert.equal(needsNeuralCleanup('The cat in the hat went to the store to buy milk.'), false);
  // Empty, code fences, bare URLs/emails, and both flags off bypass.
  assert.equal(needsNeuralCleanup('   '), false);
  assert.equal(needsNeuralCleanup('```ts'), false);
  assert.equal(needsNeuralCleanup('https://docs.whispergod.dev'), false);
  assert.equal(needsNeuralCleanup('john.doe@gmail.com'), false);
  assert.equal(needsNeuralCleanup('like um actually whatever', { removeFillers: false, punctuate: false }), false);
  // With punctuate=false, clean unpunctuated text bypasses the tagger.
  assert.equal(needsNeuralCleanup('send the report to sarah by friday', { removeFillers: true, punctuate: false }), false);
});

test('needsNeuralCleanup triggers on ambiguous discourse fillers, corrections, restarts, and unpunctuated text', () => {
  assert.equal(needsNeuralCleanup('I was like basically thinking we should ship it.'), true);
  assert.equal(needsNeuralCleanup('We should actually move the launch to Friday.'), true);
  assert.equal(needsNeuralCleanup('You know, this design is much faster.'), true);
  assert.equal(needsNeuralCleanup('Well, let us check the numbers first.'), true);
  assert.equal(needsNeuralCleanup('Meet on Tuesday, no wait, Thursday.'), true);
  assert.equal(needsNeuralCleanup('Scratch that, send it tomorrow.'), true);
  assert.equal(needsNeuralCleanup('Please send send the deck right now.'), true);
  assert.equal(needsNeuralCleanup('I was going to I was hoping to finish early.'), true);
  assert.equal(needsNeuralCleanup('I think we should... never mind.'), true);
  // Unpunctuated / lowercase raw ASR needs neural punctuation & casing.
  assert.equal(needsNeuralCleanup('um send it to john dot doe at gmail dot com at two thirty pm'), true);
  // Long unpunctuated run-on clause (>14 words without internal punctuation).
  assert.equal(
    needsNeuralCleanup(
      'We should review the quarterly numbers with the finance team before sending the final board deck tomorrow morning.',
    ),
    true,
  );
});
