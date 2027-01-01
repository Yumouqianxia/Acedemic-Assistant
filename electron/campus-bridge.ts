import { ipcMain, type BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { fail, type AgentRequest, type Reply } from '../mcp/tools'

// The renderer owns the active webview. Never expose arbitrary IPC or script execution.
export function requestHomework(win: BrowserWindow | null, request: AgentRequest, signal: AbortSignal): Promise<Reply> {
  if (!win || win.isDestroyed() || win.webContents.isLoadingMainFrame()) {
    return Promise.resolve(fail('NOT_READY', 'Wait for the campus window to finish loading.'))
  }
  const id = randomUUID()
  const wc = win.webContents
  return new Promise(resolve => {
    const finish = (reply: Reply) => {
      clearTimeout(timer)
      ipcMain.off('campus:reply', receive)
      signal.removeEventListener('abort', cancel)
      wc.off('destroyed', cancel)
      wc.off('did-navigate', cancel)
      resolve(reply)
    }
    const cancel = () => {
      if (!wc.isDestroyed()) wc.send('campus:cancel', id)
      finish(fail('INTERRUPTED', 'Recheck the current question.'))
    }
    const receive = (event: Electron.IpcMainEvent, ticket: string, reply: Reply) => {
      if (ticket === id && event.sender === wc && event.senderFrame === wc.mainFrame) finish(reply)
    }
    const timer = setTimeout(cancel, request.name === 'solve_current_question' ? 258000
      : ['start_webwork_run', 'submit_webwork_answer'].includes(request.name) ? 115000 : 25000)
    ipcMain.on('campus:reply', receive)
    wc.once('destroyed', cancel)
    wc.once('did-navigate', cancel)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    else wc.send('campus:request', id, request)
  })
}
