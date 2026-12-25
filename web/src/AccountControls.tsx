import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { accountRequest, calendarDay, type Account, type Session } from './authEvents'

function PasswordField({ name, label, autoComplete = 'new-password', autoFocus = false }: {
  name: 'password' | 'confirm' | 'current_password'; label: string
  autoComplete?: 'current-password' | 'new-password'; autoFocus?: boolean
}) {
  const id = useId()
  const [visible, setVisible] = useState(false)
  const [capsLock, setCapsLock] = useState(false)
  const action = visible ? '隐藏' : '显示'
  return <div className="registration-password">
    <label htmlFor={id}>{label}</label>
    <div className="registration-password-row">
      <input id={id} name={name} type={visible ? 'text' : 'password'} autoComplete={autoComplete}
        placeholder={name === 'confirm' ? '再次输入密码' : '输入' + label} autoFocus={autoFocus}
        aria-describedby={capsLock ? id + '-caps' : undefined}
        onKeyDown={event => setCapsLock(event.getModifierState('CapsLock'))}
        onKeyUp={event => setCapsLock(event.getModifierState('CapsLock'))} onBlur={() => setCapsLock(false)}
        spellCheck={false} autoCapitalize="none" required />
      <button type="button" className="account-password-toggle" aria-label={action + label} aria-controls={id} aria-pressed={visible}
        onClick={() => setVisible(value => !value)}>{action}</button>
    </div>
    {capsLock && <small id={id + '-caps'} className="account-field-hint" role="status">大写锁定已开启</small>}
  </div>
}

export function AccountControls({ account, session, onChange, open, setOpen }: {
  account: Account; session: Session; onChange: (data: Session, notice?: string) => void
  open: boolean; setOpen: (value: boolean) => void
}) {
  const [changingPassword, setChangingPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const initials = account.username.slice(0, 2).toUpperCase()
  const remembered = session.remembered?.username === account.username

  useEffect(() => {
    if (!open) return
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    if (!panel.current?.contains(document.activeElement)) panel.current?.focus()
    return () => {
      document.body.style.overflow = overflow
      if (previousFocus?.isConnected) previousFocus.focus()
      else trigger.current?.focus()
    }
  }, [open])

  function close() {
    setOpen(false)
    setChangingPassword(false)
    setError('')
    trigger.current?.focus()
  }

  async function endSession(fields?: FormData) {
    if (busy) return
    setError('')
    if (fields && fields.get('confirm') !== fields.get('password')) {
      setError('两次输入的密码不一致')
      panel.current?.querySelector<HTMLInputElement>('[name="confirm"]')?.focus()
      return
    }
    setBusy(true)
    try {
      const data = fields ? await accountRequest('change-password', {
        username: account.username, current_password: fields.get('current_password'), new_password: fields.get('password'),
      }) : await accountRequest('logout', {})
      onChange(data, fields ? '密码已修改，所有设备已退出。请使用新密码重新登录。' : '已退出登录，本机免登录已清除')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败，请重试')
    } finally { setBusy(false) }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void endSession(new FormData(event.currentTarget))
  }

  return <>
    <button ref={trigger} className="toolbar-button account-entry" type="button" aria-haspopup="dialog" aria-expanded={open}
      onClick={() => setOpen(true)} aria-label={`账号 ${account.username}`} title={account.username}>
      <span aria-hidden="true">{initials}</span><strong>{account.username}</strong>
    </button>
    {open && createPortal(<div className="lightbox account-overlay" onMouseDown={(event) => { if (!busy && event.target === event.currentTarget) close() }}>
      <section ref={panel} tabIndex={-1} className="lightbox-panel account-panel" role="dialog" aria-modal="true"
        aria-labelledby="account-title" aria-describedby="account-description"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !busy) { event.stopPropagation(); close() }
          if (event.key !== 'Tab') return
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex="0"]'))
            .filter(element => element.getClientRects().length > 0)
          const first = controls[0], last = controls[controls.length - 1]
          if (!first) { event.preventDefault(); return }
          if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) {
            event.preventDefault(); last.focus()
          } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === panel.current)) {
            event.preventDefault(); first.focus()
          }
        }}>
        <header className="account-header">
          <span className="account-brand">FRAME<span>/</span>FOOD</span>
          <button className="lightbox-close" type="button" disabled={busy} autoFocus onClick={close} aria-label="关闭账号窗口">×</button>
        </header>
        <div className="account-body">
          <div className="account-intro">
            <h2 id="account-title">{changingPassword ? '修改密码' : '我的账号'}</h2>
            <p id="account-description">{changingPassword ? '使用原密码验证后，设置新的登录密码。' : '退出登录会清除这台电脑上的免登录凭证。'}</p>
          </div>
          {error && <p className="account-error" role="alert">{error}</p>}
          {changingPassword ? <form onSubmit={submit} aria-busy={busy}>
            <fieldset className="account-form" disabled={busy}>
              <label>账号<input name="username" autoComplete="username" value={account.username} readOnly /></label>
              <PasswordField name="current_password" label="原密码" autoComplete="current-password" autoFocus />
              <PasswordField name="password" label="新密码" />
              <PasswordField name="confirm" label="确认新密码" />
              <p className="account-notice">修改后，所有设备都需使用新密码重新登录。</p>
              <button className="account-primary" type="submit">{busy ? '正在修改…' : '确认修改密码'}</button>
            </fieldset>
            <button className="account-back" type="button" disabled={busy} onClick={() => { setChangingPassword(false); setError('') }}>← 返回我的账号</button>
          </form> : <div className="account-profile" aria-busy={busy}>
            <div className="account-identity">
              <span className="account-avatar" aria-hidden="true">{initials}</span>
              <div><strong>{account.username}</strong><span>显示名 · {account.display_name}</span></div>
            </div>
            <dl className="account-details">
              <div><dt>本机 30 天免登录</dt><dd>{remembered && session.session_expires_at
                ? '已开启 · 有效至 ' + calendarDay(session.session_expires_at * 1000) : '本次会话有效'}</dd></div>
            </dl>
            <button className="account-secondary" type="button" disabled={busy}
              onClick={() => { setChangingPassword(true); setError('') }}>修改密码<span aria-hidden="true">→</span></button>
            <div className="account-signout">
              <button className="account-text-button account-danger" type="button" disabled={busy}
                onClick={() => void endSession()}>{busy ? '正在退出…' : '退出登录'}</button>
            </div>
          </div>}
        </div>
      </section>
    </div>, document.body)}
  </>
}
