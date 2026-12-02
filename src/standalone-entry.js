import { startApp } from './app.js';

const embeddedData = globalThis.__BEAT_THE_FLY_DATA__ ?? {};

const embeddedFetch = async (url) => {
  const key = String(url).replace(/^\.\//, '');
  if (!(key in embeddedData)) {
    return new Response(JSON.stringify({ error: `Missing embedded file: ${key}` }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  return new Response(JSON.stringify(embeddedData[key]), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

startApp({ doc: document, fetchFn: embeddedFetch });
