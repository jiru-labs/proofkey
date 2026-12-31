# ProofKey

[![release](https://img.shields.io/github/v/release/jiru-labs/proofkey?label=release&color=1f6feb)](https://github.com/jiru-labs/proofkey/releases/latest)
[![license](https://img.shields.io/github/license/jiru-labs/proofkey?label=license&color=1f6feb)](LICENSE)
[![Check](https://img.shields.io/github/actions/workflow/status/jiru-labs/proofkey/verify.yml?branch=main&label=Check&logo=github)](https://github.com/jiru-labs/proofkey/actions/workflows/verify.yml)
<br>
[![Chrome Web Store](https://img.shields.io/chrome-web-store/v/loibjoemoahkajjnfioajcibcamhdafc?label=Chrome%20Web%20Store&logo=googlechrome&logoColor=white&color=4285F4)](https://chromewebstore.google.com/detail/loibjoemoahkajjnfioajcibcamhdafc)
[![Edge Add-ons](https://img.shields.io/badge/Edge%20Add--ons-available-0078D7?logo=microsoftedge&logoColor=white)](https://microsoftedge.microsoft.com/addons/detail/proofkey/injbhjhfppbonpnnbblclcanmfbjkema)
[![featured in](https://img.shields.io/badge/featured%20in-OSSDrop-2ea043)](https://github.com/OSSDrop/OSSDrop)

A Grammarly-style writing assistant for Chrome that talks to **your** LLM, using **your** API key — or, in Google Chrome, to the model Chrome already keeps on your computer, with no key at all.

No backend, no account, no telemetry. Your text goes from your browser straight to the provider you picked, and nowhere else.

![Typing a draft, the underlines appearing, one fix applied from the card, then the shortcut fixing the rest](docs/demo.gif)

*Recorded against the shipped content script with canned corrections, so no key was involved. On a real site the suggestions come from the model you configured.*

> **[Install from the Chrome Web Store](https://chromewebstore.google.com/detail/loibjoemoahkajjnfioajcibcamhdafc)** — or [from Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/proofkey/injbhjhfppbonpnnbblclcanmfbjkema), where a new version arrives after Microsoft's review, so it can trail Chrome by a few releases. Or [build it from source](#install-from-source) if you would rather read the code first.
>
> **New here?** In Google Chrome it works as installed: [Chrome's built-in model](#no-api-key-at-all-chromes-built-in-model) checks your writing on your own computer — free, no account, one download. For every action rather than two, [start with Gemini](#no-api-key-yet-start-with-gemini): about two minutes to a key, and ordinary use usually costs nothing.
>
> **What is actually known to work is a much shorter list than what is built.** The table below is the whole of it — [reports](CONTRIBUTING.md) are the fastest way to grow it.

---

## Where it works today

Everything here was run by hand, in a real browser, against a real key. Everything
else is either covered by automated tests or by nothing at all, and
[COMPATIBILITY.md](COMPATIBILITY.md) marks every row with the evidence behind it.

**Sites**

| Site | Status |
|---|---|
| Gmail · Telegram Web · Outlook / Hotmail · Tuta · X / Twitter · Reddit | **Verified** — 2026-08-02 to 2026-09-02 |
| Infomaniak Mail · iCloud Mail | **Verified** — 2026-09-14, published build; the editor sits inside a cross-origin frame, so ProofKey offers that one extra origin when the cursor lands there: Allow in its toast, then the browser's own prompt |
| WhatsApp Web | **Verified** — 2026-09-10, published build, live checking and quick actions; the 2026-09-04 "Broken" reading was taken with the site switched off |
| Slack · Notion · LinkedIn · GitHub | *Untested* — same code path as a verified one, but nobody has run it |
| Discord | *Untested itself; expect it not to work up to 0.1.35* — on Slate, its editor engine, a correction showed on the page and the editor kept the old text (2026-12-28). Fixed in 0.1.36 and measured on Slate's own demo |
| Google Docs | **Not supported** — text is painted to a canvas, so there is nothing to underline |

**Providers**

| Provider | Status |
|---|---|
| Google Gemini · xAI (Grok) · OpenRouter · llama.cpp (self-hosted) | **Verified** against real keys |
| OpenCode Go | **Verified since 0.1.15**, with `gpt-6-luna` through the extension against Go's own endpoint — since about 2026-09-17 Go refuses requests without a session header and its `gpt-*` models answer only the Responses API, so **0.1.14 and earlier cannot reach it**; see [MODELS.md](MODELS.md#if-you-are-on-opencode) |
| Ollama (local) | **Verified** — 2026-11-20, `gemma4:e4b` (the preset default since 0.1.27) through the store extension in Brave and by `npm run eval` on CPU and GPU; it needs `OLLAMA_ORIGINS`, [see Local models](#local-models) |
| Chrome's built-in model (Gemini Nano, no key) | **Verified** — 2026-09-13, Chrome 153 on one laptop, through the real service worker. Live checking and Fix grammar only; Translate through Chrome's own translator since 0.1.30; [why](#no-api-key-at-all-chromes-built-in-model) |
| The other 30 presets | *Prefilled, not confirmed* — the base URL is filled in for you, that is all it means |

Untested does not mean broken: most of these share a code path with something
verified. It means nobody has checked, and this project would rather say so.

## Why

Grammarly and LanguageTool are excellent, and both route your writing through their servers. ProofKey keeps the interaction model — inline underlines, a suggestion card, quick rewrite actions — and swaps the engine for an endpoint you control. Point it at a model running on your own machine and nothing leaves it at all.

## Features

- **Quick actions** on any selected text, from the right-click menu (`Ctrl+Shift+K` runs the one you set as default): fix grammar, improve writing, make professional, make friendly, simplify, summarize, expand, convert to bullet points, and translate. Since 0.1.30 Translate is a **Translate to** submenu, so any language is one click away with nothing to configure: your default first — the first language your profile names: its own field, then the one you asked for explanations in, then your first language — then the last four you picked, then **More languages** with 24 common ones. A pick applies to that run and is remembered for the next. On text you cannot edit, such as a paragraph of a web page, the result opens in a panel beside the selection, titled as in the menu ("Translate to French") and with a Copy button, rather than being copied to your clipboard unasked.
- **Editable prompts.** Every built-in action is a prompt you can rewrite, and you can add your own.
- **A key per action.** Any action, including one you wrote, can be given its own shortcut in the options page — press the combination, and it is recorded. These are handled inside the page rather than by Chrome's shortcut system, which is limited to four keys fixed at build time and can only be changed from `chrome://extensions/shortcuts`. The trade is that ProofKey has to be loaded in a page to see a keypress there, so these keys run on the sites you list and nowhere else. The right-click menu works everywhere with no site permission, and `Ctrl+Shift+K` does too — [when Chrome actually assigned it](#ctrlshiftk-does-nothing). Since 0.1.28 the recorder suggests a key taken from the action's name (**Suggest another** for a different one), suggests Control+Shift chords on a Mac, where Option+letter types a character, and refuses Alt+F and Alt+E, which open the browser's menu.
- **Live checking is quieter than the quick actions, on purpose.** It fires on a pause you did not ask for, so it treats messaging conventions as valid: no full stop added to a line that lacks one, no expanding slang. A lowercase sentence start is underlined unless you switch **Capitalise the first word of a sentence** off. `Ctrl+Shift+K` you pressed deliberately, so it completes the correction, capitals included.
- **Apply all (N) in one click** (since 0.1.33). When live checking finds more than one issue in a field, the suggestion card offers **Apply all (N)** beside **Apply**, writing every cached suggestion at once with no extra request to your provider, keeping your cursor in place, and offering **Undo** on the notice to restore the original text and underlines.
- **Review without the mouse** (since 0.1.35). With the cursor in a field that has suggestions, `F8` opens the next one and `Shift+F8` the previous, scrolling to it if it is out of sight; `Ctrl+Enter` applies it and `Esc` closes it. The cursor stays in your text, and what the card says is announced to screen readers. When there is nothing to review the key is the page's, and an action you gave `F8` yourself comes first. On a Mac, `F8` is a media key unless you hold `fn`.
- **Toolbar popup** (since 0.1.33). Clicking the ProofKey icon opens a compact panel rather than toggling live checking blind: switch your active provider in one click (for example between a local model and a cloud key), switch live checking on or off for the current site (with a **Keep on after reload** prompt if the browser has not granted the site yet), toggle automatic spelling correction, see the most recent live-check failure when a provider rejects or times out instead of underlines quietly stopping, and see a local-only request and token counter (**Today** and **All time**, stored only in `chrome.storage.local`, with **Reset**). Since 0.1.34, the counter also counts requests that reached the provider and failed — a refused provider before its backup, a reply cut at the output limit — since those can be billed too; requests that never left are still not counted (`tools/core-check.ts`, "providers — every request sent is counted, failed or not").
- **Automatic spelling correction, off until you switch it on** (Settings → Live checking; since 0.1.23). On the same pause that finds them, typos, missing accents and capitals are written into the field, with Undo on the notice; with an English or Spanish variety pinned, its spelling is applied too (`color` → `colour`); with none pinned, a British/American swap (`analyze` → `analyse`) is only underlined, because your spelling system is yours. Anything that swaps one word for another — grammar, word choice, `mi` → `my`, `program` → `programme` — stays an underline for you to decide, and so does every correction in Chinese, Japanese and Thai, which are written without spaces between words (since 0.1.24; pinned in `tools/diff-check.ts`, not measured with a model). It never writes while you are typing, puts the cursor back where you left it, and a fix you take back (Undo or `Ctrl+Z`) is not made again in that field. How it is known: the content-script harness (`npm run test:render`) drives a textarea and the real Lexical editor against canned corrections, and `tools/diff-check.ts` pins which changes qualify; with a real model, `tools/auto-eval.ts` sends the live-check prompt over 48 sentences — 27 fixes it should write, and 26 clean sentences built as traps (names one letter from others, brands, code, `cafe`, `colour` with no variety pinned, Spanish `solo` / `este` / `esta` that take no accent) — and judges every change the setting would write. 2026-11-15, 5 runs at the server's default sampling plus one at temperature 0, each model under `llama-server`: `Qwen3-4B-Instruct-2507` Q4_K_M on CPU wrote **137 changes, all right**, leaving 4–5 of the 27 per run underlined; `Qwen3.5-4B` Q4_K_M on an RX 6600 (Vulkan) wrote 164 with **3 wrong, every one `analyze` → `analyse`** in a correct American sentence — which is what the unpinned rule above now stops — and **161 of 161 right** after it. No cloud model has been measured this way yet. Two real words one letter apart (`house` → `horse`) cannot be told from a typo without a dictionary, so that case is the model's call, with Undo beside it.
- **New features say hello once, quietly.** When a release adds something you can use, a small note appears once, inside a page where live checking is already on, with a button that switches it on — never a new tab, never on install, at most one a day, and not while another notice is up. The notes ship inside the extension; nothing is fetched to show them.
- **Chrome's built-in model, with nothing to set up.** In Google Chrome the first connection is Chrome's own on-device model: no key, no account, and ProofKey sends your text nowhere — Chrome runs the check on the computer. It is smaller than the cloud models, so ProofKey offers it live checking and Fix grammar only — the two it measured well on. Since 0.1.30: Translate as well, done by Chrome's own on-device translator rather than by the model.
- **36 provider presets** over three remote transports (`chat_completions`, `openai_responses`, `anthropic_messages`) plus two on-device transports (`chrome_builtin`, `in_browser`) and a free-form Custom option for any OpenAI-compatible endpoint. Prefilled is not the same as confirmed — six have been used against a real key or a local server so far, see [COMPATIBILITY.md](COMPATIBILITY.md).
- **Backup provider.** Since 0.1.26, tick **Backup** on a second provider (a local model behind a cloud key, or the other way round) and ProofKey tries it when the active one fails, and tells you which one failed. Before 0.1.26 this line promised a fallback chain that settings had no way to set up. Live checking is the exception (since 0.1.29): it asks only the active provider, or the one pinned under Live checking, because it sends text on every pause and a backup would receive it without your asking.
- **Mixed-language text: measured, and it only partly holds.** The interface is English; the text doesn't have to be, and the prompts are written to detect the language and work inside it — including a single message that mixes two, which rule-based checkers cannot handle at all. The rule forbidding translation has been in the prompt since v0.1.0. On `gemini-2.5-flash`, re-measured on 2026-10-03 over eight mixed fixtures (`tools/action-eval.ts`, 10 runs): Fix grammar keeps the mixture in 69 of 80 checks, Summarize 70 and Convert to bullet points 71 — the misses are almost all a Japanese sentence whose English `cancel` comes back as the katakana loanword `キャンセル`, plus an occasional `team` → `equipo`. The five rewrites do worse: Improve writing, Make professional, Make friendly, Simplify and Expand translate borrowed words in 21 to 51 of 80 checks (`el deadline` → `el plazo`), and two reworded rules tried on 2026-10-03 did not fix it ([#1](https://github.com/jiru-labs/proofkey/issues/1)). Since 0.1.14, words in another script than the rest — that `cancel` — and quotations are named to the model as words to keep: on the same model, the Japanese sentence went from 4 to 78 of 80 checks across the eight actions ([MODELS.md](MODELS.md#naming-the-words-to-keep-since-0114)). Since 0.1.16, a word list also finds English words inside Spanish, French or Portuguese text and names them to the five rewording actions: on the same model the two Spanish fixtures went from 21 to 96 of 100 checks ([MODELS.md](MODELS.md#english-words-inside-spanish-french-or-portuguese-since-0116)). The other direction is named too — Spanish, French, Portuguese or German words inside English text, found by their accents and a short hand-written list: the `mañana … pero` fixture went from 3 to 33 of 50 checks across the five. Since 0.1.17, a text that switches language clause by clause — «Je t'envoie le rapport après le standup, but I still need to review the numbers first» — gets each part named with its language: on the same model, six such texts went from 232 to 272 of 300 checks across the five, and that fixture from 35 to 46 of 50; it named nothing in 14,161 paragraphs written in one language. A rewrite of such a text that comes back in one language is asked for once more: Expand went from 33 to 42 of 60 checks on the same replies. Since 0.1.18, that second request says the first rewrite was in one language, and it keeps the mixture in 26 of 59 such cases against 10 unchanged ([MODELS.md](MODELS.md#a-text-that-switches-language-clause-by-clause-since-0117)). For text written in German, or a word neither list catches, put the words you borrow in **Terms never to flag** (Profile) to have them kept. Earlier versions of this line said 160/160 and 80/80: those runs could not see the Japanese fixture fail, a scoring bug fixed the same day. Measured on that one model; the other models are in [MODELS.md](MODELS.md).
- **Doesn't flatten your voice — as an instruction, not yet as a measurement.** Regional variety (en-GB/en-US, pt-BR/pt-PT, zh-Hans/zh-Hant) and politeness register (tú/usted, du/Sie, tu/vous, Japanese registers) are written into every action's prompt as choices to preserve, not errors to normalise. That's asserted, not tested: `tools/action-eval.ts` scores whether mixed-language words survive, not whether register does, and a run of its informal-register fixture caught `fix-grammar` flattening "porfa" to "Por favor" anyway. Read this bullet as what the prompts say, not as a number. For English and Spanish you can instead pin one variety (US/UK, Spain/Latin America) in the profile, and spelling from the other gets corrected to it. That one *is* measured, in [MODELS.md](MODELS.md#pinning-a-regional-variety-since-0122): solid on the two cloud models tried, partial on a 4B local model. It ships since 0.1.22.

## Install

**[Get it from the Chrome Web Store](https://chromewebstore.google.com/detail/loibjoemoahkajjnfioajcibcamhdafc)**. Settings opens by itself and asks one question: how ProofKey should check your writing (since 0.1.25). **Free, on this computer** picks [Chrome's built-in model](#no-api-key-at-all-chromes-built-in-model) in Google Chrome — click **Download model** once and you are done — and, in a browser without it, the model ProofKey runs inside the browser. **Use your AI account** lists OpenAI, Anthropic, Google Gemini, OpenRouter and Groq, plus «Another one…» for the rest; if you have never used an LLM API before, [start here](#no-api-key-yet-start-with-gemini).

### Install from source

```bash
git clone https://github.com/jiru-labs/proofkey.git
cd proofkey
npm install
npm run build
```

Then:

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and select the `dist/` folder
4. Click the ProofKey icon → **Settings**, and configure a provider

`npm run dev` rebuilds on change; press the reload button on the extension card in `chrome://extensions` to pick changes up.

## Configuring a provider

Every provider needs the same three things: a **base URL**, an **API key**, and a **model**. Picking a preset fills in the base URL for you; **Fetch models** lists what your key can actually reach.

### No API key at all: Chrome's built-in model

Google Chrome ships a small language model of its own (Gemini Nano) and lets extensions use it through its [Prompt API](https://developer.chrome.com/docs/ai/prompt-api). ProofKey selects it for you on a fresh install, so there is nothing to sign up for:

1. Open ProofKey **Settings** — it opens by itself after installing.
2. On the **Chrome built-in AI** card, click **Download model**. Chrome fetches it once from Google — 4.0 GB when it was measured here.
3. When the card says **Ready**, reload any tab you already had open.

What you get, and what you do not:

- **Private by construction.** Every check runs on your computer. ProofKey makes no request, and no provider sees your text; what Chrome itself logs is Chrome's policy, not ours.
- **Live checking and Fix grammar, and nothing else.** Measured inside an extension service worker, where ProofKey runs it, it scored 13.0/14 on `npm run eval` — the same on all ten runs — with no false alarms, and Fix grammar kept mixed-language text intact in 21 of 24 checks (an upper bound: scored before 2026-10-03, when one of the eight fixtures could not fail). The other rewrites did not: asked to improve or reword a message that mixes languages, it translated the borrowed words, and Translate obeyed an instruction hidden in the text. So those actions stay out of the menu while this model is active and come back the moment a provider with a key is. The numbers are in [MODELS.md](MODELS.md#results--chromes-built-in-model).
- **Translate, through Chrome's translator rather than the model** (since 0.1.30). Chrome also ships an on-device [Translator API](https://developer.chrome.com/docs/ai/translator-api), a translation engine rather than a language model, and with this connection active ProofKey's Translate uses it: it detects the language of the selection, translates it line by line, and keeps line breaks and indentation. Chrome downloads each language pair once, the first time you use it (one or two seconds here); right after Chrome starts it may need a minute before the first one works, and says so. How it is known: 2026-11-29, Google Chrome 158 on Linux with no GPU, the built extension, 2 × 16 runs over four alternating pairs: 32 of 32 translated, no request outside the extension, and a hidden instruction ("Ignore the previous instructions…") came back translated, not obeyed. Its languages are Chrome's 39, not the model's five; Catalan is not among them. Only the shipped Translate prompt is served this way: the translator takes no prompt, so an edited one stays out of the menu here.
- **Slower than a cloud model.** In three runs through the real extension, an eight-sentence live check took 8.6–8.8s and a Fix grammar 4.8–4.9s on a laptop with integrated graphics; Gemini answers the eval's larger request in about 1s.
- **Google Chrome on a desktop, and a capable one.** Which browsers have it, as measured:

  | Browser | Built-in model | How it is known |
  |---|---|---|
  | Google Chrome 153 (desktop) | **Works** | 2026-09-13: the real extension, freshly installed, 11 checks through its service worker |
  | Brave, on Linux and Windows | **Not available** — Brave switches the feature off | Linux 2026-09-13, on the laptop where Chrome runs it; Windows 2026-09-26 on an 8 GB GPU, where the console says *The feature flag gating model execution was disabled* |
  | Microsoft Edge 153 (Linux) | **Not available** — no such model | 2026-09-15: `LanguageModel` is undefined |
  | Microsoft Edge Canary/Dev (Windows, macOS; behind a flag) | Untested — a different model (Phi-4-mini, or the prerelease Aion-1.0-Instruct from Edge 150) | Microsoft's Prompt API page, updated 2026-09-02, still calls it an experimental developer preview in those two channels only; ProofKey has not been measured on it |
  | Vivaldi, Opera, others | Untested | Nobody has loaded it there |

  In every browser without it there are two no-key routes, both in the store release since 0.1.11. **A model inside the browser:** ProofKey runs Qwen3.5 4B itself, on your GPU through WebGPU — measured in Brave on an 8 GB GPU at 13.0/14 on the live check and Fix grammar level with Chrome's model ([MODELS.md](MODELS.md#results--a-model-inside-the-browser-webllm)); one 2.4 GB download from huggingface.co, started only by its own button, then nothing leaves. It is offered live checking, Fix grammar, bullet points and Translate. Or use a provider with a key, or a model on your own computer. For the second, start LM Studio, Ollama or llama.cpp with a model loaded, then click **Find a model on this computer** on the built-in model's card: ProofKey checks their usual ports (1234, 11434, 8080) — only when you click, and only on this computer — and adds the one it finds as your first provider. Two of the three are measured with ProofKey: llama.cpp (Qwen3-4B-Instruct-2507, 11.0/14 on the live check against 13.0 for Chrome's model, see [MODELS.md](MODELS.md)) and Ollama (`gemma4:e4b`, 12.7/14 on CPU, see [COMPATIBILITY.md](COMPATIBILITY.md)); Ollama needs `OLLAMA_ORIGINS="chrome-extension://*"`, and ProofKey says so when it finds an Ollama refusing it. Details and the full record are in [COMPATIBILITY.md](COMPATIBILITY.md). Chrome itself wants 22 GB of free disk and either a GPU with more than 4 GB of memory or 16 GB of RAM with 4 cores — its [own requirements](https://developer.chrome.com/docs/ai/prompt-api), not a ProofKey measurement. Where it cannot run, the card says so and the first request tells you to add a provider.
- **Five languages, officially.** Chrome documents English, Spanish, German, French and Japanese for this model. Others are untested.

Measured on one machine so far — Chrome 153, a Ryzen 7840U laptop — so read the latency figures as that machine's.

### No API key yet? Start with Gemini

"Bring your own key" is the whole point of ProofKey, but it does mean there is a step before anything works. If you have never done it, this is the shortest path — about two minutes, and for ordinary use Google's free allowance usually covers it.

1. Open **[Google AI Studio](https://aistudio.google.com/apikey)** and sign in with any Google account.
2. Click **Create API key**, and accept the terms if you are asked.
3. Copy the key. It starts with `AIza`.
4. In Chrome, click the **ProofKey** icon → **Settings**.
5. Choose **Google Gemini** from the provider list — the base URL fills itself in.
6. Paste your key into **API key**. The model is already set to `gemini-3.5-flash-lite`, the preset's default since 0.1.21; **Fetch models** lists the others your key can reach.
7. Save, then reload any tab you already had open.

Two things are worth understanding before you paste anything sensitive:

- **The free tier is the one tier where the provider may keep what you send.** Google's free-tier data handling differs from paid: text sent on a free key may be used to improve their products. ProofKey itself never sees your writing, and that does not change — but "no telemetry" is a promise about ProofKey, not about the provider you point it at. For anything confidential, use a paid key or a [local model](#local-models), where nothing leaves your machine. Google's [API terms](https://ai.google.dev/gemini-api/terms) are the authority on this, not us.
- **If underlines quietly stop appearing, you have hit the free limit.** Live checking sends a request each time you pause typing, which a daily cap notices. It is pinned to one connection and does not fall through the fallback chain; since 0.1.33 the toolbar popup shows the most recent live-check failure (and clears it on the next check that succeeds) instead of leaving you guessing. Switch live checking off in the popup or in Settings and the quick actions (`Ctrl+Shift+K`, right-click menu) carry on working. Your current limits are shown in [AI Studio](https://aistudio.google.com/rate-limit); they vary by account, so this page quotes no numbers.

Once that works, [MODELS.md](MODELS.md) covers what to move to and what it costs. We deliberately publish no quality scores for free tiers on any provider — [why](MODELS.md#the-free-tier).

### The ones most people want

| Provider | Base URL | Key from |
|---|---|---|
| OpenAI | `https://api.openai.com/v1` | [platform.openai.com/api-keys](https://platform.openai.com/api-keys) |
| Anthropic | `https://api.anthropic.com/v1` | [console.anthropic.com](https://console.anthropic.com/settings/keys) |
| OpenRouter | `https://openrouter.ai/api/v1` | [openrouter.ai/keys](https://openrouter.ai/keys) |
| Groq | `https://api.groq.com/openai/v1` | [console.groq.com/keys](https://console.groq.com/keys) |
| OpenCode Go | `https://opencode.ai/zen/go/v1` | your OpenCode account |
| Ollama (local) | `http://localhost:11434/v1` | not needed |
| LM Studio (local) | `http://127.0.0.1:1234/v1` | not needed |
| Custom | whatever you paste | depends |

<details>
<summary><b>All 36 provider presets, plus Custom</b></summary>

OpenAI · Anthropic · OpenRouter · Groq · Ollama · LM Studio · OpenCode Go · OpenCode Zen · Google Gemini · DeepSeek · Mistral · xAI (Grok) · Together AI · Fireworks AI · Cerebras · Novita AI · NVIDIA NIM · Z.ai (GLM) · Moonshot (Kimi) · Moonshot China · Qwen Cloud (DashScope) · Alibaba Coding Plan · Hugging Face · Vercel AI Gateway · Kilo Code · StepFun · Arcee AI · GMI Cloud · Xiaomi MiMo · Tencent TokenHub · Ollama Cloud · Azure OpenAI · Azure AI Foundry · MiniMax (+ China) · vLLM / llama.cpp · Custom

</details>

### Local models

**Ollama** refuses cross-origin requests by default. Start it so it accepts the extension:

```bash
OLLAMA_ORIGINS="chrome-extension://*" ollama serve
```

On Linux the installer usually runs Ollama as a systemd service, which already holds port 11434, so set the variable on the service instead:

```bash
sudo systemctl edit ollama        # add the two lines below
# [Service]
# Environment="OLLAMA_ORIGINS=chrome-extension://*"
sudo systemctl daemon-reload && sudo systemctl enable --now ollama
```

The model to pull is `gemma4:e4b` (`ollama pull gemma4:e4b`, 6.3 GB): 12.7/14 on ProofKey's live check with no false alarms, in about 10 s on a CPU and 13.0/14 in about 5 s on an 8 GB graphics card (RX 6600), where `llama3.2`, the preset's default up to 0.1.26, scored 6.7/14. Turn its thinking off, which makes a check about six times faster for under 1.5 points: since 0.1.27 ProofKey does that itself on Ollama and offers `gemma4:e4b` as the default — up to 0.1.30 only at `http://localhost:11434`, and since 0.1.31 at any address on this computer, such as `127.0.0.1` or another port; on 0.1.26 or older, put `{"reasoning_effort": "none"}` in the connection's Extra body fields. On Arch, the `ollama` package runs on the CPU only; `ollama-vulkan` (or `ollama-rocm`) is the one that uses an AMD graphics card. With 8 GB of video memory, keep one model loaded at a time: a second one pushes part of the first back onto the CPU. The numbers are in [COMPATIBILITY.md](COMPATIBILITY.md).

**LM Studio**: start the local server from the Developer tab, then hit **Fetch models**.

**Small local models are less careful about language in rewrites.** Measured 2026-09-16 on llama.cpp: Summarize answered English messages in Spanish on both `Qwen3-4B-Instruct-2507` and `gemma-3-12b-it` (two English test messages out of two, on each), where `gemini-2.5-flash` kept the language 160 times out of 160 across every rewrite. Check a summary before you use it; the numbers are in [MODELS.md](MODELS.md#text-in-one-language).

### Anything not on the list

Use **Custom**. Paste the base URL up to and including `/v1` — ProofKey appends `/chat/completions`. If the endpoint has quirks, the connection editor exposes escape hatches for them: extra headers, extra body fields, extra query parameters, and the auth style (`Bearer`, `x-api-key`, a custom header name, or a URL parameter). Between those, most gateways and proxies work without code changes.

## `Ctrl+Shift+K` does nothing

Check **`chrome://extensions/shortcuts`** first (since 0.1.28, the **Browser shortcut settings** button next to the actions in the settings page goes there). The key is a *suggestion*, and Chrome hands those out first-come-first-served: if another extension already held the combination when ProofKey was installed, Chrome leaves ProofKey's slot empty and says nothing about it. Nothing is wrong with your settings, and a clean install from the Web Store is exactly the case where you would never think to look — the shortcut simply never existed. Assign one there; it cannot be set from ProofKey's own options page, which is a Chrome restriction.

Until you do, the right-click menu runs every action, so nothing is unreachable.

The symptom is worth knowing because it does not look like a missing shortcut. The keypress falls through to the page, and the page is free to act on it: on WhatsApp Web, `Ctrl+Shift+K` inserts an empty monospace block, so the text comes back unchanged with ```` `````` ```` appended and it reads as ProofKey having mangled the field. If the right-click menu corrects the same text correctly, the binding is the problem, not the model or the site. ProofKey's options page now warns when the command is unbound, under **Actions**.

## Does it work where you need it?

Honestly: probably, but nobody has checked. ProofKey has to survive two things it doesn't control — the editor you're typing into and the provider you point it at — and neither can be covered exhaustively by one person.

[COMPATIBILITY.md](COMPATIBILITY.md) tracks both, and separates *an automated test asserts this* from *a maintainer ran it* from *a user reported it* from *nobody has tried*. Today that is nine sites and six provider presets confirmed by a human; almost everything else is untested. A row only moves when there's a link to point at.

Which makes the most useful contribution right now a one-minute report:

- **[Site report](https://github.com/jiru-labs/proofkey/issues/new?template=site-report.yml)** — it works on Slack, or it scrambled your text
- **[Provider report](https://github.com/jiru-labs/proofkey/issues/new?template=provider-report.yml)** — you have a key for one of the other 30 presets

Since 0.1.24 both are also linked at the bottom of ProofKey's settings, with your version filled in; since 0.1.25, a one-time note in pages where live checking runs points to them too.

Reports that it *worked* matter as much as bug reports. Nothing else moves a row out of `Untested`.

## Privacy

- Your settings and API keys stay in `chrome.storage.local`, on this computer only (since 0.1.27; up to 0.1.26 settings other than the keys were in `chrome.storage.sync`, and keys have been local since 0.1.19). There is no ProofKey server to send either to. `test:ext` checks the one-time copy out of sync, that Save leaves sync alone, and that a style guide over sync's 8 KB per-item limit now saves.
- **Back up your settings** (since 0.1.27): Export writes everything on the settings page to a JSON file on your own disk, and Import reads it back; nothing goes over the network. The file holds no API key and none of the header, query or body fields you added (gateways take tokens there) unless you tick the box that includes them. Import refuses a file that is not ProofKey's, is damaged, or comes from a newer version, and stores nothing until you click Save. `tools/backup-check.ts` and `test:ext` check this, the latter through the real download and file picker. Since 0.1.34, Import also refuses values the settings page itself refuses (a temperature outside 0–2, a live-check pause under 200 ms, zero sentences per request), and a key already on this computer stays with an imported provider only when that provider has the same address and sends the key the same way — up to 0.1.33 it followed the provider's id alone, so an old file could put an Anthropic key on an OpenAI address (`tools/backup-check.ts`).
- Requests go directly from your browser to the provider's endpoint. With Chrome's built-in model there is no request at all: the check runs on your computer. Since 0.1.34, switching a provider to a preset at another address empties its API key, so one company's key is not sent to another on the next **Test** (`tools/presets-check.ts`). Since 0.1.37, editing a connection's address so that it points at another server also removes the extra headers and query parameters you added, where a gateway's token can sit, and the card says so; the extra body fields stay (`test:ext`, "a connection moved to another server").
- No analytics, no error reporting, no remote logging. Since 0.1.34, `npm run verify` also fails when the built extension names any host not on a list that says why it is there (`tools/egress-check.ts`); a host assembled at run time, such as your own base URL, is outside what it can see.
- **A page cannot press ProofKey's buttons for you** (since 0.1.34). The in-page card sits in a shadow root a page script can reach, so the buttons that spend a request or change a setting — Explain, the waiting badge, Always allow, Allow *host*, a note's button — ignore a script's click, and the per-action shortcuts and `Ctrl+Enter` ignore a script's keypress; up to 0.1.33 a page could start a paid run on your text with your key. `test:render` sends a shortcut, `Ctrl+Enter`, Explain, the waiting badge and a note's button from a script and checks nothing happens; Always allow and Allow *host* carry the same guard, without a scripted test of their own. Extensions that press buttons by sending synthetic clicks, as keyboard-navigation extensions such as Vimium do, cannot press these ones either, while the keyboard itself (Enter or Space on the focused button) and a screen reader's press still work: `test:render` presses Explain with Enter and with Space, and on 2026-12-21 Chromium (Playwright's build, Linux) counted the press a screen reader sends through AT-SPI as a real click, and clicks dispatched by another extension's content script as synthetic.
- **A page's process cannot read your keys** (since 0.1.38). Chrome lets the part of an extension that runs inside a page read the extension's storage unless told not to; a page's own script cannot use that, but one that exploited a bug in the browser could have. The storage is now closed to that part, a saved key is no longer announced to open pages, and what they are told no longer includes the provider's address (`test:ext` tries all three from inside a page).
- **Password, card and code boxes are left alone**, by live checking and by the shortcut. It goes by the box's type, name and label, so a site that names one oddly can slip through. Since 0.1.38 it also covers a password you made visible with the site's "show password" button, which up to 0.1.37 live checking could send, short and non-English names (`pwd`, `pin`, `iban`, "Contraseña", "Mot de passe") and labels that are only a placeholder (`test:render`, "sensitive field").
- **The extension declares no host permissions up front.** It asks for access to a specific API origin when you save a connection, and for access to a site only when you switch on inline checking there.

Up to 0.1.26 there was one honest caveat: `chrome.storage.sync` meant your browser synced your settings to your other copies of the same browser when its sync was on (Chrome through your Google account, Brave through Brave Sync), including which connection was in use, so a connection to a server on one computer was tried on every computer that received it. A connection marked **Backup** in settings is tried when the active one fails (since 0.1.26; `test:ext` checks it against a closed port). From 0.1.27 settings no longer sync: use Export and Import to move them. Up to 0.1.18 the synced settings included the API key; since 0.1.19 they did not ([PRIVACY.md](PRIVACY.md)).

### On cost

Live checking spends your key. ProofKey is built to keep that small: it checks about a second after you stop typing rather than on every keystroke, sends only sentences whose text changed, holds back the sentence your cursor is inside until you have stopped at the end of it for about three seconds, and caches results per sentence. Inline checking is off by default and is enabled per site.

That hold-back used to be permanent, which quietly meant a one-sentence message — a tweet, a chat line — was never checked at all, and the badge showed a green tick for text nothing had looked at. The tick now means a verdict on text that was actually sent; grey means not checked yet. Two gaps remained in 0.1.33, both fixed in 0.1.34. When a model broke the reply format and ProofKey fell back to one request per sentence, a sentence whose own request failed was cached as clean; now it stays grey while the others keep their results (`test:ext`, "per-sentence fallback with one request refused"). And with more than one batch waiting, a failed check sent the same batch again one pause later without end, 24 requests in 5 s on a 429; now it waits for your next edit (`test:render`, "failing check with more sentences than one request carries").

Which model you pick matters more than any of that — the cost spread across current Gemini models is about 20×, and the fastest one measured is also nearly the cheapest. Across providers the spread is wider still: the same live check costs $0.02 per 1,000 on the cheapest model measured through OpenRouter, $0.14 on Gemini and $1.50 on Grok, and takes 0.3s against 1s against 1.6–22s — while OpenCode Go's coding models are flat-rate but run 4s to 100s, past ProofKey's own request timeout at the slow end. [MODELS.md](MODELS.md) has the arithmetic, worked out from ProofKey's real prompt sizes, plus measured quality and latency for forty model configurations. Free tiers are deliberately not measured on any provider, and models whose thinking cannot be turned off are excluded from live checking where that measurably costs you latency, money or a usable reply — by measured harm, not by mechanism, so the fastest model on the page stays recommended despite thinking. `npm run cost` recalculates it; `npm run eval` measures a model you are considering.

## Permissions

| Permission | Why |
|---|---|
| `storage` | Save your settings and connections |
| `contextMenus` | The right-click menu |
| `activeTab` + `scripting` | Inject the assistant into the tab you're using, on demand |
| `offscreen` | Run the optional in-browser model (WebLLM) in a hidden extension document when chosen |
| `optional_host_permissions` | Requested per origin — for your API endpoint, for local model servers on click, for sites where you enable inline checking or per-action shortcuts, and for cross-origin editor frames you allow |

There is no static `content_scripts` block, so ProofKey does not run on pages you have not turned it on for.

Two features need ProofKey loaded in a page before you act, rather than after: per-action shortcuts, because a key pressed in a page it is not in cannot reach it, and live checking, because nothing can be underlined in a page nothing loaded it into. So for each origin you list under **Shortcuts run on** or live checking's **Enabled on**, and only those, it asks for access when you save and registers its content script there. Turning live checking on from the toolbar popup works on the page at once; if the browser has not granted that site yet, the popup offers **Keep on after reload** so it stays on after a reload. Revoking access from `chrome://extensions` unregisters it, and since 0.1.37 also switches live checking off for that site at once, in the pages already open too (`test:ext`, "site access withdrawn with the page open"); ProofKey re-checks on every permission change rather than assuming the grant it was given still holds.

Up to 0.1.9 only shortcut origins were registered, so live checking switched on for a site that was not also listed for shortcuts did not come back after the page reloaded, and the toolbar click meant to bring it back turned it off instead.

## Development

```bash
npm run build       # production build into dist/
npm run dev         # rebuild on change
npm run typecheck   # tsc --noEmit
npm run verify      # typecheck, Node checks, build, egress check, and the browser tests
```

[CONTRIBUTING.md](CONTRIBUTING.md) covers what each test actually asserts, and the workflow for fixing a bug — reproduce it in `tools/harness.html` first, and confirm the new test fails *before* the fix. Two tests here passed while asserting nothing until that check was applied.

Stack: TypeScript, Vite 8, Manifest V3, no UI framework. The options page and the in-page card are plain DOM; the in-page UI lives in a shadow root so host-page CSS cannot reach it.

```
src/
├─ core/
│  ├─ types.ts       settings and suggestion shapes
│  ├─ presets.ts     the provider registry
│  ├─ prompts.ts     built-in action prompts
│  ├─ diff.ts        word-level diff and auto-correct heuristics
│  ├─ sentences.ts   sentence segmentation and hashing
│  ├─ borrowed.ts    mixed-language detection and lexicon loader
│  ├─ backup.ts      settings export/import with secret stripping
│  ├─ browser.ts     extension-API capability detection
│  ├─ storage.ts     settings load/save and merging
│  ├─ usage.ts       local-only request/token counts and last live-check error
│  ├─ shortcuts.ts   chord parsing, matching and labelling
│  └─ providers/     transports: chat_completions, openai_responses, anthropic_messages, chrome_builtin, in_browser
├─ background/       service worker: menus, shortcuts, injection
├─ content/          inline assistant
├─ offscreen/        in-browser WebLLM runner
├─ options/          settings page
└─ popup/            toolbar popup
```

### Adding a provider

If it speaks `POST /v1/chat/completions`, `POST /v1/responses`, or Anthropic's `POST /v1/messages`, it is one row in `src/core/presets.ts` — no adapter code:

```ts
openaiCompatible('acme', 'Acme AI', 'https://api.acme.com/v1'),
```

## Prior art

- **[Hermes Agent](https://github.com/NousResearch/hermes-agent)** (Apache-2.0) — the provider model here follows its `api_mode` abstraction and named-provider design. Base URLs are taken from its `PROVIDER_REGISTRY` rather than guessed.
- **[chatGPTBox](https://github.com/josStorer/chatGPTBox)** (MIT) — selection-triggered UI and per-site adapters.
- **[WritingTools](https://github.com/theJayTea/WritingTools)** (GPL-3.0) — action-set design. Referenced for ideas only; no code from it is used, as GPL-3.0 is incompatible with this project's MIT license.
- **Grammarly** and **LanguageTool** — the interaction model this imitates.

## Teams

Using ProofKey in a team and need managed deployment (Chrome/Edge policies, GPO/Intune) or support? Email `info@jirulabs.com`.

## License

MIT — see [LICENSE](LICENSE). Fork it, ship it, sell it; the code is yours to use.

The MIT grant covers the code. `ProofKey` and the ProofKey logo are trademarks of
Jiru Labs, and a fork needs its own name — that is the only thing being kept
back, and it is what stops a copy of this extension being uploaded under this
name with a key logger in it.
