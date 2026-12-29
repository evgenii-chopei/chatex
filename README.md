# Chatex

Your Telegram chats, with auto-replies and a door for Claude. Chatex is a desktop app for macOS, Windows and Linux. WhatsApp is planned next.

- **Auto-replies** for everyone or for certain people, by keyword and time of day. A rule sends a fixed text, or hands the message to Claude.
- **Claude** can read and search chats, send messages, answer what is waiting, improve the rules and send you updates.
- **Background answers.** Chatex can run Claude Code by itself for messages a rule hands to Claude, with no Claude chat open.
- **Everything stays local.** There is no Chatex server. What Claude reads goes to Claude, and nowhere else.

## Start

You need Node.js 22 or newer.

```sh
npm ci
npm start        # the real app
npm run demo     # invented chats, no Telegram account needed
```

1. **App keys, once.** Telegram requires every app to have its own keys. Create them at [my.telegram.org/apps](https://my.telegram.org/apps) and paste them into Chatex.
2. **Sign in.** On your phone, open Telegram, Settings, Devices, Link Desktop Device, and scan the code.
3. **Connect Claude.** In the Claude tab, press Connect to Claude and then Install. For Claude Code, press Copy command and paste it in a terminal.

### Talking with an assistant

In the Assistant tab you give Claude a name, a character and the chats where you want to talk with it. Then write in Telegram from your own account, and it writes back in the same chat. Saved Messages works for a private talk.

- It reads every new message in those chats and works out from the conversation when someone is asking or calling it. Otherwise it stays silent.
- Both of you write from one account, so its messages start with its name. Chatex remembers what it sent and never answers that. A message that starts with the name and a colon also counts as the assistant's.
- With "Can use the web" on, which is the default, it can search for current facts and open web pages when you ask. For weather, Chatex gets the forecast from [Open-Meteo](https://open-meteo.com) and sends it only the name of the place. Others in the chat can make it search, but not open links. It never gets Telegram tools, MCP servers or your files: Chatex gives it messages of that chat as text and sends its answer. Search terms go to the web, so it is told to keep private details out of them.
- It behaves as your alter ego: it picks up your manner from the chat, and everyone in the chosen chats can talk with it. It does not speak for you about plans or promises, and says it is an AI when someone sincerely asks.
- It answers messages that expect an answer. Now and then one gets just an emoji. The reaction comes from your account. It never replaces your own, and there are none while answers need your approval.
- Under "Write to someone" you pick a person and a topic. It writes first and goes on talking with them until you press "Stop talking here". In a private chat with someone it leaves alone what you write yourself, unless you call it by name or reply to it.
- For each chat you can turn off the name in front of its messages. They then look like your own, but it still says that it is an AI when someone sincerely asks.
- It has moods, which last a few hours and change with what people say. They decide how talkative it is and how often it reacts. On what others write there are at least three minutes between two reactions.
- It gets the last 100 messages of the chat each time. For anything older it can ask Chatex to search that chat by words or by day, back to the first message.
- With "Remembers the chats" on, which is the default, it keeps notes about each chat: people, how it gets on with them, plans and running jokes. The first reading covers up to 3000 past messages, later ones happen after about 40 new messages or when someone asks it to remember or forget something. This uses your Claude plan, at most 20 runs an hour. The notes are stored with the app's other data on your computer and are used only in the chat they are about. You can read, change and delete them in the Assistant tab.
- It knows who wrote what when several people write at once, and answers the right message.
- It sees the last four pictures in the chat: photos, stickers, and one frame of a video or GIF. It can't watch a whole video. Disappearing photos and videos are never loaded.
- It reads Telegram's own preview of a link, with the title, text and picture. That covers most Instagram posts, TikToks and YouTube videos.
- It reads PDF, Word, Excel, PowerPoint and text files up to 8 MB, and sees which message someone answers.
- It can send GIFs, pictures from the web, stickers, polls and text files that it writes. GIFs and pictures come from Telegram's own @gif and @pic, which get the search words.
- When you ask, and only you, it can edit and delete messages sent from your account, pin, vote, and forward messages to the chosen chats or Saved Messages. None of this works while answers need your approval.
- You can have it do something later, once or every day, weekday, week or month. The plans are listed in the Assistant tab. Chatex must be running at that time.
- With "Can start a conversation" on, it may write first, at most once a day in a chat. This is off by default.
- With "Voice messages" on, it listens to voice messages, videos and recordings up to 15 minutes, and can answer by voice. This runs on your computer with [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx), NVIDIA Parakeet v3 and Supertonic 3. The models are one download of about 620 MB. Claude gets only the words.
- It uses Claude Sonnet when someone talks to it and while it takes part in a conversation, so it notices hints and nicknames. When it has not written for 30 messages, Haiku reads along first and calls Sonnet when something could be about it. Rules use Haiku.
- It runs through background answers and does not depend on the auto-replies switch.

### Background answers

Off by default. You need [Claude Code](https://code.claude.com/docs) on the same computer, signed in with `claude auth login`. Then turn on "Answer in the background" in the Claude tab.

For each message in the queue, Chatex runs `claude -p` with the last 20 messages of that chat and the rule's instructions. Claude returns a reply or skips. Chatex sends the reply, or shows it as a draft if approval is on.

- The run has no tools (except the web for the assistant), no MCP servers and none of your Claude Code settings, so a message can't make it read or write other chats.
- One run at a time, 60 seconds each (120 with the web), at most 30 answers and 120 runs an hour. Each run counts toward your Claude plan, also when Claude decides to stay silent.
- If you answer first, nothing is sent. If a new message arrives meanwhile, Claude starts over with it.
- A failed message stays in the queue with a "Let Claude try again" button. Messages older than 5 minutes when Chatex starts are left for you.

To ship an app that opens straight on the QR code, build it with your keys. They can be read out of the built app, so never commit them, and use keys made for this app only.

```sh
CHATEX_API_ID=... CHATEX_API_HASH=... npm run dist
```

`npm run dist` builds an installer for the system it runs on, in `release/`. It is not notarized, so other Macs will warn about it.

## How it fits together

```
Telegram  <-->  Chatex app  <-- local socket -->  Chatex.mcpb  <-->  Claude
                login, rules,                     a thin bridge,
                queue, history                    holds no login
```

| Part | Where |
| --- | --- |
| Rules, queue, history | `src/core/service.ts` |
| Background answers | `src/core/auto-claude.ts`, `src/core/claude-cli.ts` |
| Telegram | `src/core/telegram.ts` |
| What Claude may call | `src/core/claude-api.ts`, `src/mcp/index.ts` |
| Window | `src/renderer/` |

A new messenger implements `Messenger` in `src/core/types.ts`.

## Safety

- The login is encrypted with the system keychain. On Linux without a keyring it is a private file, and the app says so.
- The local socket is open only to your user and needs a token. Nothing listens on the network.
- You choose which chats Claude can use: all, only some, or all except some. The app enforces it, not Claude. Hidden chats stay out of its lists, searches, queue and history.
- Telegram's service chat, where login codes arrive, is off limits to rules and to Claude.
- Rules skip bots and channels, answer groups only when someone else mentions you, wait before replying, and stop at 30 replies an hour.
- Messages can contain text meant to trick Claude. Turn on "Ask me before Claude sends anything" if Claude runs unattended.
- Automating a personal account carries some risk of limits from Telegram. Keep replies few and personal. Its [API terms](https://core.telegram.org/api/terms) also forbid using Telegram data to train AI models, so check the model training setting in your Claude account.

## Develop

```sh
npm run check    # types, tests, build
```
