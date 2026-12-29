# Chatex

Your Telegram chats, with auto-replies and a door for Claude. Chatex is a desktop app for macOS, Windows and Linux. WhatsApp is planned next.

- **Auto-replies** for everyone or for certain people, by keyword and time of day. A rule sends a fixed text, or hands the message to Claude.
- **Claude** can read and search chats, send messages, answer what is waiting, improve the rules and send you updates.
- **Everything stays local.** There is no Chatex server. What Claude reads goes to Claude, and nowhere else.

## Start

You need Node.js 22 or newer.

```sh
npm install
npm start        # the real app
npm run demo     # invented chats, no Telegram account needed
```

1. **App keys, once.** Telegram requires every app to have its own keys. Create them at [my.telegram.org/apps](https://my.telegram.org/apps) and paste them into Chatex.
2. **Sign in.** On your phone, open Telegram, Settings, Devices, Link Desktop Device, and scan the code.
3. **Connect Claude.** In the Claude tab, press Connect to Claude and then Install. For Claude Code, press Copy command and paste it in a terminal.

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
| Telegram | `src/core/telegram.ts` |
| What Claude may call | `src/core/claude-api.ts`, `src/mcp/index.ts` |
| Window | `src/renderer/` |

A new messenger implements `Messenger` in `src/core/types.ts`.

## Safety

- The login is encrypted with the system keychain. On Linux without a keyring it is a private file, and the app says so.
- The local socket is open only to your user and needs a token. Nothing listens on the network.
- You choose which chats Claude can use: all, only some, or all except some. The app enforces it, not Claude. Hidden chats stay out of its lists, searches, queue and history.
- Telegram's service chat, where login codes arrive, is off limits to rules and to Claude.
- Rules skip bots and channels, answer groups only on a mention, wait before replying, and stop at 30 replies an hour.
- Messages can contain text meant to trick Claude. Turn on "Ask me before Claude sends anything" if Claude runs unattended.
- Automating a personal account carries some risk of limits from Telegram. Keep replies few and personal. Its [API terms](https://core.telegram.org/api/terms) also forbid using Telegram data to train AI models, so check the model training setting in your Claude account.

## Develop

```sh
npm run check    # types, tests, build
```
