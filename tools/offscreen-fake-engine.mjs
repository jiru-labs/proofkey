// A stand-in for WebLLM for `tools/offscreen-check.ts`, which has no GPU: the
// three functions the offscreen document loads, plus `interruptGenerate` and a
// device that can be lost. Driven and read through `globalThis.__fake`.

const fake = (globalThis.__fake = {
  engines: 0,
  /** Every CreateMLCEngine call, failed ones included. */
  loads: 0,
  /** Pause inside each CreateMLCEngine call. */
  createMs: 0,
  /** userText of every generation that started, in order. */
  generations: [],
  /** How many messages each of those generations was sent. */
  lengths: [],
  interrupts: 0,
  /** Chunks per reply and the pause before each: a reply takes chunks × chunkMs. */
  chunks: 1,
  chunkMs: 0,
  /** Errors the next engine creations throw, one per creation. */
  createErrors: [],
  /** Errors the next generations on a loaded engine throw, one per generation: [name, message]. */
  generateErrors: [],
  /** Custom reply contents to yield on the next generations, one per generation. */
  contents: [],
  inCache: true,
  /** Loses the device of every engine created so far, as WebLLM's `device.lost` handler does (`this.unload()`). */
  lose: () => {},
});

function named(name, message) {
  const error = new Error(message);
  error.name = name;
  return error;
}

export async function CreateMLCEngine(_model, config) {
  fake.loads++;
  if (fake.createMs) await new Promise((resolve) => setTimeout(resolve, fake.createMs));
  const failure = fake.createErrors.shift();
  if (failure) throw named(failure, `${failure} while loading`);
  const id = ++fake.engines;
  config?.initProgressCallback?.({ progress: 1, text: 'loaded' });
  let loaded = true;
  let interrupt = false;
  const loseEarlier = fake.lose;
  fake.lose = () => {
    loseEarlier();
    loaded = false;
  };
  return {
    chat: {
      completions: {
        create: async (request) => {
          if (!loaded) {
            throw named('ModelNotLoadedError', 'Model not loaded before trying to complete ChatCompletionRequest.');
          }
          const failure = fake.generateErrors.shift();
          if (failure) throw named(...failure);
          const userText = request.messages.at(-1).content;
          fake.generations.push(userText);
          fake.lengths.push(request.messages.length);
          interrupt = false; // as WebLLM's asyncGenerate does at its start
          const chunks = fake.chunks;
          const customContent = fake.contents.shift();
          return (async function* () {
            for (let i = 0; i < chunks; i++) {
              if (fake.chunkMs) await new Promise((resolve) => setTimeout(resolve, fake.chunkMs));
              if (interrupt) {
                yield { choices: [{ delta: { content: '' }, finish_reason: 'abort' }] };
                return;
              }
              const last = i === chunks - 1;
              const text = customContent !== undefined ? customContent : `ok from engine ${id}`;
              yield { choices: [{ delta: { content: last ? text : '' }, finish_reason: last ? 'stop' : null }] };
            }
          })();
        },
      },
    },
    async interruptGenerate() {
      fake.interrupts++;
      interrupt = true;
    },
    async unload() {
      loaded = false;
    },
  };
}

export async function hasModelInCache() {
  return fake.inCache;
}

export async function deleteModelAllInfoInCache() {
  fake.inCache = false;
}
