import type { Handler } from './bridge-server'
import type { ChatService } from './service'
import type { TelegramStatus } from './telegram'

/** Everything Claude may do. Anything not listed here is only available in the window. */
export function claudeApi(service: ChatService, telegram: () => TelegramStatus): Handler {
  return async (method, p) => {
    switch (method) {
      case 'status': {
        const t = telegram()
        return {
          telegram: t.step === 'online' ? { connected: true, account: t.account } : { connected: false, step: t.step },
          autoReply: service.state.settings.autoReply,
          claudeNeedsApproval: service.state.settings.approveClaude,
          assistantName: service.state.settings.assistantName || null,
          answersInBackground: service.state.settings.autoClaude,
          chatAccess: service.state.settings.access.mode === 'all' ? 'all chats' : 'limited by the user',
          rules: service.claudeRules().length,
          waitingForClaude: service.waitingForClaude().length,
          waitingForUser: service.state.waiting.filter((w) => w.kind === 'for_you' && service.claudeMay(w.chatId)).length,
        }
      }
      case 'list_chats':
        return service.claudeListChats(p)
      case 'read_chat':
        return service.claudeReadChat(p.chatId, p)
      case 'search_messages':
        return service.claudeSearch(p.query, p)
      case 'send_message':
        return service.claudeSend(p)
      case 'get_waiting':
        return service.waitForClaude(Math.min(Number(p.waitSeconds) || 0, 50) * 1000)
      case 'answer_waiting':
        return service.answer(p.id, p.text, 'claude')
      case 'skip_waiting':
        return service.dismiss(p.id, 'claude', p.reason)
      case 'list_rules':
        return service.claudeRules()
      case 'save_rule':
        return service.saveRule(p, 'claude')
      case 'delete_rule':
        return service.deleteRule(p.id, 'claude')
      case 'set_auto_reply':
        return service.setAutoReply(Boolean(p.on), 'claude')
      case 'get_activity':
        return service.claudeActivity({ since: p.since ? Date.parse(p.since) : undefined, limit: p.limit })
      case 'send_update':
        return service.sendUpdate(p.text, Boolean(p.alsoTelegram))
      default:
        throw new Error(`Unknown method ${method}`)
    }
  }
}
