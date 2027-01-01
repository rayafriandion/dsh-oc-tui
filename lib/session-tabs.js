import { t } from './i18n.js'
import { sameDirectory } from './std/archive.js'

// A tab owns its agent until close, even when another tab owns the terminal.
// A welcome page has no agent and can be filled by a create or a resume.
export class SessionTabs {
  constructor(createTab, paint) {
    this.createTab = createTab
    this.paint = paint
    this.items = []
    this.active = null
    this.closing = new Map()
  }

  byAgent(agent) {
    return agent && this.items.find(tab => tab.agent && tab.agent.id === agent.id)
  }

  bySession(id) {
    return id && this.items.find(tab => tab.sessionId === String(id))
  }

  workspaceBusy(source) {
    return this.items.some(tab => tab !== source && (tab.running || tab.waiting) &&
      (!tab.app.workingDirectory || sameDirectory(tab.app.workingDirectory, source.app.workingDirectory)))
  }

  describe() {
    return this.items.map(tab => ({
      active: tab === this.active,
      title: tab.app.tabTitle(this.items.length > 1),
      running: tab.running,
      waiting: tab.waiting,
    }))
  }

  append(source = this.active) {
    const tab = this.createTab(source)
    this.items.push(tab)
    if (source === this.active) {
      source?.blur()
      this.active = tab
    }
    return tab
  }

  focus(tab) {
    if (!tab || tab === this.active) return
    this.active.blur()
    this.active = tab
    this.paint()
  }

  move(delta) {
    const count = this.items.length
    this.focus(this.items[(this.items.indexOf(this.active) + delta + count) % count])
  }

  async open(resume) {
    const source = this.active
    source?.dismissMenu()
    const existing = this.bySession(resume)
    if (existing) {
      this.focus(existing)
      if (source === existing) this.paint()
      else if (source.blank && !source.app.inputText && !source.app.inputImages.length) await this.close(source)
      return
    }
    const tab = source?.blank ? source : this.append()
    if (resume) {
      await tab.openSession(resume)
    } else if (tab !== source) {
      tab.welcome()
    } else {
      this.paint()
    }
  }

  async close(tab = this.active) {
    const index = this.items.indexOf(tab)
    if (index < 0) return false
    if (tab.running || tab.waiting) {
      this.active.app.showToast(t('tabs.busy'), 'warn')
      this.paint()
      return false
    }
    const id = tab.sessionId
    this.active.app.clearHover()
    this.items.splice(index, 1)
    const closing = tab.dispose()
    if (id) this.closing.set(id, closing)
    if (this.active === tab) this.active = this.items[Math.min(index, this.items.length - 1)]
    if (!this.active) this.append().welcome()
    else this.paint()
    try {
      await closing
      return true
    } catch (error) {
      this.active?.app.showToast(t('session.error', { error: String(error) }), 'error')
      this.paint()
      return false
    } finally {
      if (id) this.closing.delete(id)
    }
  }

  handleKey(key) {
    if (!this.active) return
    const { app } = this.active
    if (!app.overlay && !app.pendingSecret) {
      if (key.ctrl) {
        if (key.name === 'left') return this.move(-1)
        if (key.name === 'right') return this.move(1)
        if (key.name === 'w') return void this.close()
        if (key.name === 'n') return void this.open()
      }
      const mouse = key.mouse
      if (mouse?.y === 0) {
        if (mouse.action === 'wheel-up') return this.move(-1)
        if (mouse.action === 'wheel-down') return this.move(1)
        if (mouse.action === 'down' && mouse.button === 'left') {
          const hit = app.hitTest(mouse.x, mouse.y)
          if (hit?.kind === 'tab-new') return void this.open()
          if (hit?.kind === 'tab-close') return void this.close(this.items[hit.index])
          if (hit?.kind === 'session-tab') return this.focus(this.items[hit.index])
        }
      }
    }
    this.active.handleKey(key)
  }

  dispose() {
    this.active = null
    return Promise.allSettled([...this.closing.values(), ...this.items.splice(0).map(tab => tab.dispose())])
  }
}
