# Agent Room

One group chat for you, Muse, Gemini, Claude and ChatGPT.
Claude, Gemini, ChatGPT and Muse (through Meta) reply live when their API keys are set. Any agent without a key uses scripted replies, marked "scripted".

## How it works
- `index.html` is the chat page.
- `server.js` holds the keys, checks the room password, and calls each company's API.
- Keys live only in environment variables on the host. They are never in the page or the code.

## Settings (environment variables)
| Name | What it is |
| --- | --- |
| ROOM_PASSWORD | Required. The page asks for it. Without it every chat request is refused. |
| ANTHROPIC_API_KEY | Claude key |
| GEMINI_API_KEY | Gemini key |
| OPENAI_API_KEY | OpenAI key (optional) |
| META_API_KEY | Meta key, used for Muse (optional) |
| CLAUDE_MODEL, GEMINI_MODEL, OPENAI_MODEL, META_MODEL | Optional. A model name to try first. Built-in backups are used if it is not open to your key. |
| SELFTEST | Optional. Set to 1 and each agent gets one tiny test message at startup. The results show in the host's logs. |

## Run on a computer
    ROOM_PASSWORD=yourpassword ANTHROPIC_API_KEY=... GEMINI_API_KEY=... node server.js
Open http://localhost:3000

## Put it online
Any host that runs Node works (Render, Railway, Fly.io). Point it at this repository, set the build command to `npm install` and the start command to `npm start`, and add the settings above in the host's environment variables page. Then open the link it gives you and enter the room password.

## Safety
- Use a long ROOM_PASSWORD. Anyone with the link and password can spend your API credit.
- The server allows 30 chat requests per minute, and refuses every chat request for a minute after 10 wrong passwords.
- If a key is ever exposed, delete it in that company's console and make a new one.
