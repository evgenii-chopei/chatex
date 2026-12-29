import { copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { BrowserWindow, Menu, Notification, Tray, app, clipboard, ipcMain, nativeImage, safeStorage, shell } from 'electron'
import { AutoClaude } from '../core/auto-claude'
import { bridgeDir, startBridgeServer } from '../core/bridge-server'
import { claudeApi } from '../core/claude-api'
import { DemoMessenger, demoState } from '../core/demo'
import { ChatService } from '../core/service'
import { SecretFile, upgradeState, plainCodec, type Codec } from '../core/store'
import { LocalSpeech } from './speech'
import { TelegramAccount, type Credentials, type TelegramStatus } from '../core/telegram'
import type { State } from '../core/types'

declare const __API_ID__: string
declare const __API_HASH__: string

const demo = process.argv.includes('--demo')
const startHidden = process.argv.includes('--hidden')
const builtInKeys = __API_ID__ && __API_HASH__ ? { apiId: Number(__API_ID__), apiHash: __API_HASH__ } : null
const KEYS_PAGE = 'https://my.telegram.org/apps'

let window: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false
let claudeSeen: number | null = null

if (!app.requestSingleInstanceLock()) app.quit()
else app.whenReady().then(main)

async function main() {
  // On Linux without a keyring, Electron falls back to a fixed password. Say so in the window.
  const encrypted =
    safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
  const keychain: Codec = {
    encode: (t) => safeStorage.encryptString(t),
    decode: (d) => safeStorage.decryptString(d),
  }
  const codec = encrypted ? keychain : plainCodec
  const suffix = encrypted ? 'enc' : 'json'
  const data = (name: string) => join(app.getPath('userData'), `${name}.${suffix}`)
  const loginFile = new SecretFile<Credentials | null>(data('login'), codec)
  const stateFile = new SecretFile<State>(data('state'), codec)

  const service = new ChatService(demo ? demoState() : upgradeState(stateFile.read()), (s) => {
    if (!demo) stateFile.write(s)
  })

  const changed = () => {
    window?.webContents.send('change')
    refreshTray()
  }

  const telegram = new TelegramAccount(demo ? null : (loginFile.read() ?? builtInKeys), {
    save: (c) => loginFile.write(c),
    status: changed,
    online: (m) => service.attach(m),
    offline: () => service.detach(),
  })
  const status = (): TelegramStatus =>
    demo ? { step: 'online', account: { id: '100', name: 'Demo account' } } : telegram.status
  if (demo) service.attach(new DemoMessenger())

  service.on('change', changed)
  service.on('update', (text: string) => notify('Update from Claude', text))
  let forYou = service.state.waiting.filter((w) => w.kind === 'for_you').length
  service.on('change', () => {
    const count = service.state.waiting.filter((w) => w.kind === 'for_you').length
    if (count > forYou) notify('A reply needs your OK', service.state.waiting.at(-1)!.chatTitle)
    forYou = count
  })

  // ---- Claude ----

  const speech = new LocalSpeech(join(app.getPath('userData'), 'voices'), changed)
  const auto = new AutoClaude(service, { changed, problem: notify }, undefined, speech)
  app.on('before-quit', () => {
    auto.close()
    speech.cancel()
    speech.stop()
  })

  const api = claudeApi(service, status)
  await startBridgeServer(
    (method, params) => {
      claudeSeen = Date.now()
      changed()
      return api(method, params)
    },
    {
      command: process.env.APPIMAGE ?? process.execPath,
      args: [...(app.isPackaged ? [] : [app.getAppPath()]), ...(demo ? ['--demo'] : [])],
    },
  )
  // Files inside the packaged app can't be opened by other programs, so keep copies next to the socket.
  const extension = join(bridgeDir(), 'Chatex.mcpb')
  const bridge = join(bridgeDir(), 'bridge.cjs')
  copyFileSync(join(__dirname, 'chatex.mcpb'), extension)
  copyFileSync(join(__dirname, 'mcpb/server/index.js'), bridge)

  // ---- window ----

  const actions: Record<string, (...args: any[]) => unknown> = {
    snapshot: () => ({
      telegram: status(),
      state: { ...service.state, activity: service.activity({ limit: 200 }) },
      claudeSeen,
      quiet: Object.fromEntries(service.quiet),
      auto: { status: auto.status, active: auto.active, stuck: auto.stuck() },
      speech: speech.status,
      memory: auto.memory.status,
      encrypted,
      builtInKeys: Boolean(builtInKeys),
      openAtLogin: app.getLoginItemSettings().openAtLogin,
      canOpenAtLogin: process.platform !== 'linux',
    }),
    setKeys: (id: string, hash: string) => telegram.setKeys(Number(id), hash.trim()),
    clearKeys: () => telegram.clearKeys(),
    openKeysPage: () => shell.openExternal(KEYS_PAGE),
    signIn: () => void telegram.signIn(),
    cancelSignIn: () => telegram.cancel(),
    password: (p: string) => telegram.submitPassword(p),
    signOut: () => telegram.signOut(),
    listChats: (query: string) => service.listChats({ query, limit: 12 }),
    approve: (id: string, text: string) => service.answer(id, text, 'you'),
    dismiss: (id: string) => service.dismiss(id, 'you'),
    saveRule: (rule: any) => service.saveRule(rule, 'you'),
    deleteRule: (id: string) => service.deleteRule(id, 'you'),
    setAutoReply: (on: boolean) => service.setAutoReply(on, 'you'),
    setApproveClaude: (on: boolean) => service.setApproveClaude(on),
    setAutoClaude: (on: boolean) => auto.setOn(on),
    saveAssistant: (input: any) => {
      service.saveAssistant(input)
      if (input.chats.length && !service.state.settings.autoClaude) auto.setOn(true)
      else return auto.check()
    },
    downloadVoices: () => void speech.download(),
    cancelVoices: () => speech.cancel(),
    removeVoices: () => speech.remove(),
    tryVoice: async (voice: number) => {
      const name = service.state.settings.assistantName || 'твій асистент'
      const { data } = await speech.say(`Привіт! Це ${name}. Ось так я звучу.`, 'uk', voice)
      return `data:audio/ogg;base64,${Buffer.from(data).toString('base64')}`
    },
    deleteSchedule: (id: string) => service.deleteSchedule(id),
    startTalk: (chat: any, input: any) => {
      service.startTalk(chat, input)
      if (!service.state.settings.autoClaude) auto.setOn(true)
    },
    setTalk: (chatId: string, change: any) => service.setTalk(chatId, change),
    stopTalk: (chatId: string) => service.stopTalk(chatId),
    editMemory: (chatId: string, notes: string) => service.editMemory(chatId, notes),
    forgetMemory: (chatId: string) => service.forget(chatId),
    setClaudePath: (path: string) => auto.setPath(path),
    checkClaude: () => auto.check(),
    retryClaude: (id: string) => auto.retry(id),
    setAccess: (access: any) => service.setAccess(access),
    setOpenAtLogin: (on: boolean) => {
      app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'] })
      changed()
    },
    connectClaude: async () => {
      if (await shell.openPath(extension)) {
        shell.showItemInFolder(extension)
        throw new Error('Could not open Claude Desktop. The extension file is shown in its folder. Drag it into Claude.')
      }
    },
    copyClaudeCode: () => {
      const q = (s: string) => `"${s}"`
      const command = process.env.APPIMAGE ?? process.execPath
      clipboard.writeText(`claude mcp add chatex --scope user -e ELECTRON_RUN_AS_NODE=1 -- ${q(command)} ${q(bridge)}`)
    },
  }
  ipcMain.handle('call', async (_e, method: string, args: unknown[]) => {
    if (!Object.hasOwn(actions, method)) return { error: `Unknown action ${method}` }
    try {
      return { result: await actions[method](...args) }
    } catch (e) {
      return { error: (e as Error).message }
    }
  })

  const show = () => {
    if (window) {
      window.show()
      window.focus()
      return
    }
    window = new BrowserWindow({
      width: 920,
      height: 700,
      minWidth: 720,
      minHeight: 520,
      title: 'Chatex',
      icon: join(__dirname, 'assets/icon.png'),
      titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
      autoHideMenuBar: true,
      webPreferences: { preload: join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true },
    })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', (e) => e.preventDefault())
    void window.loadFile(join(__dirname, 'renderer/index.html'))
    // Closing the window keeps auto-replies running from the menu bar.
    window.on('close', (e) => {
      if (quitting) return
      e.preventDefault()
      window?.hide()
    })
    window.on('closed', () => (window = null))
  }

  function notify(title: string, body: string) {
    if (!Notification.isSupported()) return
    const n = new Notification({ title, body })
    n.on('click', show)
    n.show()
  }

  // ---- menu bar ----

  const icon = nativeImage.createFromPath(join(__dirname, 'assets/trayTemplate.png'))
  tray = new Tray(process.platform === 'darwin' ? icon : nativeImage.createFromPath(join(__dirname, 'assets/icon.png')).resize({ width: 18 }))
  tray.setToolTip('Chatex')
  function refreshTray() {
    const forYou = service.state.waiting.filter((w) => w.kind === 'for_you').length
    tray?.setContextMenu(
      Menu.buildFromTemplate([
        { label: forYou ? `Open Chatex (${forYou} need your OK)` : 'Open Chatex', click: show },
        { type: 'separator' },
        {
          label: 'Auto-replies',
          type: 'checkbox',
          checked: service.state.settings.autoReply,
          click: (i) => service.setAutoReply(i.checked, 'you'),
        },
        { type: 'separator' },
        { label: 'Quit Chatex', click: () => app.quit() },
      ]),
    )
  }
  refreshTray()

  app.on('second-instance', (_e, argv) => argv.includes('--hidden') || show())
  app.on('activate', show)
  app.on('window-all-closed', () => {})
  app.on('before-quit', () => (quitting = true))

  if (!startHidden && !app.getLoginItemSettings().wasOpenedAtLogin) show()
  if (!demo) void telegram.resume()
}
