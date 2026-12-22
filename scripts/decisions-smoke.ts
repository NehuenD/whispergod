/**
 * Manual smoke test for the OpenRouter Decisions API.
 *
 * Not part of the automated suite (it hits the network and needs a key).
 * Create a `.env` at the repo root with:
 *   OPENROUTER_API_KEY=sk-or-...
 * then run:
 *   npm run decisions:smoke            # default model
 *   npm run decisions:smoke -- inception/mercury-decide
 */
import { existsSync } from 'node:fs';
import { OpenRouterDecisionProvider } from '../packages/providers/src/decisions/openrouter.js';

async function main(): Promise<void> {
  if (existsSync('.env')) {
    try {
      process.loadEnvFile('.env');
    } catch (err) {
      console.warn(`could not load .env: ${(err as Error).message}`);
    }
  }

  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (!apiKey) {
    console.error('OPENROUTER_API_KEY is not set. Add it to a .env file at the repo root.');
    process.exitCode = 1;
    return;
  }

  const model = process.argv[2] ?? 'typesafe/jev-1.13';
  const provider = new OpenRouterDecisionProvider({ baseUrl: 'https://openrouter.ai', apiKey, model });

  console.log(`deciding with ${model} …`);
  const started = Date.now();
  try {
    const result = await provider.decide({
      state: {
        app: 'whispergod',
        dictated: 'send it to perro and open the MSP server',
        edited: 'send it to PR and open the MCP server',
      },
      questions: {
        c0: {
          type: 'noul',
          instructions:
            "Did the user correct a mis-recognized word to 'PR' (heard as 'perro')? Learn it only if this is a durable vocabulary term, not a typo or rewrite.",
        },
        c1: {
          type: 'noul',
          instructions:
            "Did the user correct a mis-recognized word to 'MCP' (heard as 'MSP')? Learn it only if this is a durable vocabulary term.",
        },
      },
    });
    console.log(JSON.stringify({ ...result, latencyMs: Date.now() - started }, null, 2));
  } catch (err) {
    console.error(`decision failed after ${Date.now() - started}ms: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}

void main();
