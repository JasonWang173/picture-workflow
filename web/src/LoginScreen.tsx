import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowRight, Check, CheckCircle2, Eye, EyeOff, LockKeyhole, ShieldCheck, Smartphone, SunMedium, UserRound, UsersRound, X } from 'lucide-react'
import { accountRequest, calendarDay, ExpiredShortcut, phoneError, phonePattern, type RememberedAccount, type Session } from './authEvents'

function Brand() {
  return <div className="morning-brand"><b aria-hidden="true">FF</b><strong>FRAME<span>/</span>FOOD</strong><span>· 海报合成与模板工坊</span></div>
}

export function SessionLoading() {
  return <main className="morning morning-loading" role="status">
    <Brand /><span className="morning-spinner" aria-hidden="true" />正在确认登录状态…
  </main>
}

// Inline artwork keeps the signed-out screen independent of the asset library.
function Burger() {
  const seeds = [[51,48],[68,36],[89,30],[110,24],[112,42],[127,33],[144,20],[154,39],[168,29],[185,46],[200,37],[223,48],[233,56],[77,52],[39,63],[130,56],[192,59],[165,52],[94,46],[208,49]]
  return <svg className="morning-burger" viewBox="0 0 280 230" aria-hidden="true">
    <defs>
      <radialGradient id="bun" cx=".42" cy=".26" r=".75">
        <stop stopColor="#ffe595"/><stop offset=".38" stopColor="#ffae44"/><stop offset=".68" stopColor="#d75a13"/><stop offset=".87" stopColor="#f49123"/><stop offset="1" stopColor="#ffce6a"/>
      </radialGradient>
      <linearGradient id="beef" x2="0" y2="1"><stop stopColor="#2f1306"/><stop offset=".36" stopColor="#803212"/><stop offset=".76" stopColor="#48200e"/><stop offset="1" stopColor="#1e0c06"/></linearGradient>
      <linearGradient id="cheese" x2="0" y2="1"><stop stopColor="#fff378"/><stop offset="1" stopColor="#ff8e00"/></linearGradient>
      <linearGradient id="leaf"><stop stopColor="#638214"/><stop offset=".34" stopColor="#bfdb33"/><stop offset=".68" stopColor="#619c12"/><stop offset="1" stopColor="#b4d533"/></linearGradient>
      <path id="lettuce" d="M28 94Q0 80 35 76T77 72L236 76Q276 77 247 90Q277 98 249 102T215 97Q182 90 186 103T149 99Q130 112 107 97T77 102Q52 118 48 104T28 94" fill="url(#leaf)" stroke="#74900f" strokeWidth="2"/>
    </defs>
    <ellipse cx="141" cy="208" rx="113" ry="10" fill="#9f3009" opacity=".32"/>
    <path fill="url(#bun)" d="M31 166Q140 149 250 166L244 191Q240 211 139 211T36 191Z"/>
    <path fill="#fff0ae" d="M29 168Q42 184 74 180L93 190Q102 194 109 181L245 178L249 164L33 154Z"/>
    <use href="#lettuce" transform="translate(0 76)"/>
    <path fill="url(#beef)" d="M27 131Q13 152 33 159L62 162L72 158L83 165L122 164L131 169L168 166L203 168L213 162Q266 166 250 133L222 120L57 117Z"/>
    <path d="M36 145L60 151L78 147L93 154L112 149M159 152L174 156L193 151L200 155L239 148" fill="none" stroke="#a3471a" strokeWidth="5" strokeDasharray="7 5"/>
    <path fill="url(#cheese)" d="M14 123L119 114L254 123L202 139L162 139L105 160L64 138Z"/>
    <path d="M29 111Q35 135 119 130Q250 141 248 114L240 99L33 96Z" fill="#bc240a"/>
    <path d="M36 112Q143 130 242 111" fill="none" stroke="#fa4111" strokeWidth="12" strokeLinecap="round"/>
    <path d="M39 105Q74 111 95 107T164 107T235 103" fill="none" stroke="#ffdfcb" strokeWidth="9"/>
    <use href="#lettuce"/>
    <path d="M26 74C31 31 71 9 136 9S244 31 252 73Q260 94 142 93T26 74" fill="url(#bun)"/>
    <path d="M42 52Q76 17 139 18" fill="none" stroke="#ffd893" strokeWidth="5" opacity=".55" strokeLinecap="round"/>
    {seeds.map(([x,y], i) => <ellipse key={i} cx={x} cy={y} rx="4.8" ry="2.1" transform={`rotate(${i * 37 % 120 - 60} ${x} ${y})`} fill="#fff3c1" />)}
  </svg>
}

function Gallery({ username, remember, day }: { username: string; remember: boolean; day: string }) {
  return <section className="morning-gallery" aria-label="海报合成预览">
    <span className="morning-tag"><i />STUDIO WORKBENCH · 一键成片</span>
    <h1>让每一张美食实拍，<br/>瞬间成为<em>高转化海报</em>。</h1>
    <p>从实拍图到品牌海报，批量合成、自动命名，团队素材随时取用。</p>
    <div className="morning-deck">
      <div className="morning-print morning-template">
        <div className="morning-file">透明模板层 <b>PNG</b></div>
        <div><strong>FF / FOOD</strong><b>限时特惠</b><small>活动详情以门店公示为准</small></div>
      </div>
      <div className="morning-print morning-product">
        <div className="morning-file"><span>{day}-{username}（1）</span><b>JPG &lt;300KB</b></div>
        <div className="morning-art" aria-label="实拍合成成品">
          <img className="morning-photo" src="/login-hero-burger.jpg" alt="" aria-hidden="true" decoding="async"
            onError={event => { event.currentTarget.style.display = 'none' }} />
          <div className="morning-art-scrim" aria-hidden="true" />
          <small>FRAME / FOOD　✦　今日招牌</small>
          <strong>经典牛肉堡</strong>
          <Burger />
          <span>尝鲜价<b>¥19.9</b></span>
        </div>
      </div>
      <div className="morning-id">
        <b>{username.slice(0, 2).toUpperCase()}</b>
        <div><strong>账号 · {username}</strong><span>{remember ? '30 天免登 ✓' : '单次有效'}</span></div>
      </div>
    </div>
  </section>
}

type Mode = 'choose' | 'login' | 'register' | 'reset'
type Field = 'username' | 'phone' | 'password' | 'confirm'
type Failure = { message: string; field?: Field }
const resetNotice = '密码已重置，请使用新密码登录'
const modeCopy = {
  login: {
    title: '欢迎回来', description: '登录你的账号，继续今天的创作。', footer: '在公用电脑上使用时，请关闭免登录',
    action: '登录工作台', pending: '正在验证身份…',
  },
  register: {
    title: '创建团队账号', description: '使用英文缩写注册，作品将自动署上你的账号。', footer: '注册成功后将自动进入工作台',
    action: '注册并登录', pending: '正在创建账号…',
  },
  reset: {
    title: '重置登录密码', description: '验证你的账号缩写与绑定手机号，即可设置新密码。', footer: '未绑定手机号？请联系管理员找回密码',
    action: '确认重置密码', pending: '正在重置密码…',
  },
}

function FormSection({ show, children }: { show: boolean; children: ReactNode }) {
  return <div className="morning-section" aria-hidden={!show} inert={!show}><div>{children}</div></div>
}

export function LoginScreen({ onSuccess, notice, rememberedAccounts, onUpdateRemembered }: {
  onSuccess: (session: Session, message?: string) => void
  notice: string
  rememberedAccounts: RememberedAccount[]
  onUpdateRemembered: (accounts: RememberedAccount[], message?: string) => void
}) {
  const [selectedMode, setMode] = useState<Mode>()
  const [previewUser, setPreviewUser] = useState('')
  const [resuming, setResuming] = useState('')
  const canChoose = rememberedAccounts.length > 0
  const preferred = selectedMode ?? (notice === resetNotice ? 'login' : 'choose')
  const mode = preferred === 'choose' && !canChoose ? 'login' : preferred
  const choosing = mode === 'choose'
  const preview = rememberedAccounts.find(item => item.username === previewUser) ?? rememberedAccounts[0]
  const copy = modeCopy[choosing ? 'login' : mode]
  const register = mode === 'register'
  const resetting = mode === 'reset'
  const login = mode === 'login'
  const [username, setUsername] = useState('')
  const [phone, setPhone] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [visible, setVisible] = useState<Field | null>(null)
  const [caps, setCaps] = useState<Field | null>(null)
  const [remember, setRemember] = useState(true)
  const [failure, setFailure] = useState<Failure>()
  const [busy, setBusy] = useState(false)
  const [welcome, setWelcome] = useState('')
  const [now, setNow] = useState(Date.now)
  const stage = useRef<HTMLElement>(null)
  const card = useRef<HTMLFormElement>(null)
  const trimmed = username.trim()
  const initials = /^[a-zA-Z]{1,32}$/.test(trimmed)
  const valid = initials || (!register && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(trimmed))
  const name = valid ? trimmed.toLowerCase() : ''
  const validPhone = phonePattern.test(phone)
  const deadline = calendarDay(now + 30 * 86400_000).slice(5)

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    const media = matchMedia('(pointer: fine) and (min-width: 961px) and (prefers-reduced-motion: no-preference)')
    const move = (e: PointerEvent) => {
      if (!media.matches) return
      stage.current?.style.setProperty('--mx', (e.clientX / innerWidth - .5) * 52 + 'px')
      stage.current?.style.setProperty('--my', (e.clientY / innerHeight - .5) * 44 + 'px')
    }
    window.addEventListener('pointermove', move)
    return () => { clearInterval(timer); window.removeEventListener('pointermove', move) }
  }, [])

  function focusField(field: Field) {
    requestAnimationFrame(() => card.current?.querySelector<HTMLInputElement>(`[name="${field}"]`)?.focus())
  }

  function switchMode(next: Mode) {
    if (next === mode) return
    setMode(next)
    setPreviewUser('')
    setPhone('')
    setPassword('')
    setConfirm('')
    setFailure(undefined)
    setVisible(null)
    setCaps(null)
    if (next === 'reset') focusField(valid ? 'phone' : 'username')
    if (resetting) focusField(valid ? 'password' : 'username')
  }

  async function shortcut(user: string, remove = false) {
    if (busy) return
    setFailure(undefined)
    setBusy(true)
    setResuming(remove ? '' : user)
    try {
      if (remove) {
        const result = await accountRequest('forget-device', { username: user })
        if (!card.current) return
        setPreviewUser('')
        // A different tab may own the active cookie. Removing a shortcut never selects that account here.
        onUpdateRemembered(result.remembered_accounts ?? [], '已移除账号 ' + user + ' 的本机记忆')
      } else {
        const result = await accountRequest('resume/' + encodeURIComponent(user), {})
        if (result.account?.username !== user) throw new Error('账号状态已变化，请重新选择')
        if (card.current) onSuccess(result)
      }
    } catch (cause) {
      if (!card.current) return
      if (cause instanceof ExpiredShortcut) {
        onUpdateRemembered(cause.accounts ?? rememberedAccounts.filter(a => a.username !== user))
        switchMode('login')
        setUsername(user)
        focusField('password')
      }
      setFailure({ message: cause instanceof Error && !(cause instanceof TypeError)
        ? cause.message : '无法连接账号服务，请稍后重试' })
    } finally {
      setBusy(false)
      setResuming('')
    }
  }

  function fail(field: Field, message: string) {
    setFailure({ field, message })
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      card.current?.animate([0, -6, 5, -3, 2, 0].map(x => ({ transform: `translateX(${x}px)` })), { duration: 320 })
    }
    focusField(field)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || choosing) return
    if (!valid) return fail('username', register ? '请输入 1–32 个英文字母作为账号缩写' : '请输入有效的账号')
    if (!login && !validPhone) return fail('phone', phoneError)
    if (!password) return fail('password', resetting ? '请输入新密码' : '请输入密码')
    if (!login && confirm !== password) return fail('confirm', '两次输入的密码不一致')
    setFailure(undefined)
    setBusy(true)
    try {
      if (resetting) {
        const result = await accountRequest('reset-password', { username: name, phone, new_password: password })
        if (!card.current) return
        setBusy(false)
        switchMode('login')
        onSuccess(result, resetNotice)
        return
      }
      const result = await accountRequest(mode, { username: name, password, remember_device: remember, ...(register && { phone }) })
      if (!result.account) throw new Error('登录未完成，请重试')
      setWelcome(result.account.display_name || name)
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) await new Promise(resolve => setTimeout(resolve, 420))
      if (card.current) onSuccess(result)
    } catch (cause) {
      setBusy(false)
      fail(resetting ? 'phone' : register ? 'username' : 'password', cause instanceof TypeError || !(cause instanceof Error)
        ? '无法连接账号服务，请稍后重试' : cause.message)
    }
  }

  function passwordField(field: 'password' | 'confirm') {
    const isConfirm = field === 'confirm'
    const label = (isConfirm ? '确认' : '') + (resetting ? '新密码' : '密码')
    const shown = visible === field
    const checkCaps = (e: KeyboardEvent<HTMLInputElement>) => setCaps(e.getModifierState('CapsLock') ? field : null)
    const invalid = failure?.field === field || (isConfirm && !!confirm && confirm !== password)
    return <div className="morning-field">
      <div><label htmlFor={'login-' + field}>{label}</label>
        {login && !isConfirm && caps !== field
          ? <button type="button" className="morning-forgot" onClick={() => switchMode('reset')}>忘记密码？</button>
          : <small role="status" id={field + '-hint'}>
              {caps === field ? <span className="morning-caps">大写锁定已开启</span> : isConfirm && confirm &&
                <span className={invalid ? 'bad' : 'good'}>{invalid ? '两次输入不一致' : '密码一致 ✓'}</span>}
            </small>}
      </div>
      <div className="morning-input">
        <LockKeyhole size={18} aria-hidden="true" />
        <input name={field} id={'login-' + field} required disabled={isConfirm && login}
          type={shown ? 'text' : 'password'} autoComplete={login ? 'current-password' : 'new-password'}
          placeholder={isConfirm ? '再次输入密码' : register ? '设置登录密码' : '请输入' + label}
          aria-invalid={invalid} aria-describedby={caps === field || isConfirm ? field + '-hint' : undefined} spellCheck={false} autoCapitalize="none"
          value={isConfirm ? confirm : password} onKeyDown={checkCaps} onKeyUp={checkCaps} onBlur={() => setCaps(null)}
          onChange={e => { (isConfirm ? setConfirm : setPassword)(e.target.value); setFailure(undefined) }} />
        <button type="button" aria-pressed={shown} aria-controls={'login-' + field}
          aria-label={(shown ? '隐藏' : '显示') + label} onClick={() => setVisible(shown ? null : field)}>
          {shown ? <EyeOff size={19} /> : <Eye size={19} />}
        </button>
      </div>
    </div>
  }

  const status = failure ? <p className="morning-error" role="alert">{failure.message}</p> :
    (login || choosing) && notice && <p className="morning-notice" data-success={notice === resetNotice} role="status">{notice}</p>

  return <main className="morning" ref={stage}>
    <header className="morning-top"><Brand /><span><UsersRound size={15} aria-hidden="true" />团队专属工作台</span></header>
    <div className="morning-main">
      <Gallery username={choosing ? preview.username : name || 'ff'} remember={choosing || remember} day={calendarDay(now)} />
      <form className="morning-card" data-mode={mode} ref={card} aria-labelledby="login-heading" aria-busy={busy} onSubmit={submit} noValidate>
        <div className="morning-title" key={mode}><h2 id="login-heading">{choosing ? '选择登录账号' : copy.title}</h2><SunMedium size={30} aria-hidden="true" /></div>
        <p>{choosing ? '这台电脑记住了以下账号，点击即可直接进入工作台。' : copy.description}</p>
        {choosing ? <fieldset disabled={busy}>
          {status}
          <div className="morning-accounts" role="group" aria-label="选择本机账号">
            {rememberedAccounts.map(({ username: user, expires_at }) =>
              <div className="morning-account-row" key={user} onMouseEnter={() => setPreviewUser(user)}
                onFocus={() => setPreviewUser(user)}>
                <button className="morning-account-btn" type="button" onClick={() => void shortcut(user)}>
                  <b aria-hidden="true">{user.slice(0, 2).toUpperCase()}</b>
                  <span><strong>{user}</strong><small>30 天快捷登录 · 至 {calendarDay(expires_at * 1000).slice(5)}</small></span>
                  {resuming === user ? <span className="morning-spinner" /> : <ArrowRight size={18} aria-hidden="true" />}
                </button>
                <button className="morning-account-forget" type="button" aria-label={'移除账号 ' + user + ' 的本机记忆'}
                  title="移除本机记忆" onClick={() => void shortcut(user, true)}><X size={16} aria-hidden="true" /></button>
              </div>)}
          </div>
          <div className="morning-choose-actions">
            <button type="button" onClick={() => switchMode('login')}>使用其他账号登录</button>
            <button type="button" onClick={() => switchMode('register')}>新成员注册</button>
          </div>
        </fieldset> : <fieldset disabled={busy}>
          <FormSection show={!resetting}>
            <div className="morning-tabs" role="group" aria-label="登录或注册" data-register={register}>
              {['账号登录', '新成员注册'].map((label, i) => <button key={label} type="button" aria-pressed={register === !!i}
                onClick={() => switchMode(i ? 'register' : 'login')}>{label}</button>)}
            </div>
          </FormSection>
          {status}
          <div className="morning-field">
            <div><label htmlFor="login-username">账号</label><small className="morning-suffix">命名后缀 · -{name || 'ff'}</small></div>
            <div className="morning-input">
              <UserRound size={18} aria-hidden="true" />
              <input id="login-username" name="username" autoComplete="username" required spellCheck={false} autoCapitalize="none"
                value={username} placeholder={register ? '1–32 个英文字母' : '请输入账号英文缩写'} aria-invalid={failure?.field === 'username'}
                onChange={e => { setUsername(e.target.value); setFailure(undefined) }} />
              <CheckCircle2 className="morning-valid" size={18} data-valid={initials} aria-hidden="true" />
            </div>
          </div>
          <FormSection show={!login}>
            <div className="morning-field">
              <div><label htmlFor="login-phone">绑定手机号</label>
                <small id="phone-hint">{resetting ? '输入完整的 11 位号码' : '用于忘记密码时找回'}</small>
              </div>
              <div className="morning-input">
                <Smartphone size={18} aria-hidden="true" />
                <input id="login-phone" name="phone" type="tel" inputMode="numeric" autoComplete="tel-national" maxLength={11}
                  placeholder="请输入 11 位中国大陆手机号" required disabled={login} value={phone}
                  aria-invalid={failure?.field === 'phone'} aria-describedby="phone-hint"
                  onChange={e => { setPhone(e.target.value); setFailure(undefined) }} />
                <CheckCircle2 className="morning-valid" size={18} data-valid={validPhone} aria-hidden="true" />
              </div>
            </div>
          </FormSection>
          {passwordField('password')}
          <FormSection show={!login}>{passwordField('confirm')}</FormSection>
          <FormSection show={!resetting}>
            <label className="morning-remember">
              <input type="checkbox" name="remember_device" role="switch" disabled={resetting} checked={remember} onChange={e => setRemember(e.target.checked)} />
              <span>30 天内免登录 <b>{remember ? '至 ' + deadline : '单次有效'}</b>
                <small>{remember ? '记住这台电脑，到期后重新登录' : '适合公用电脑，关闭浏览器后需重新登录'}</small>
              </span><i aria-hidden="true" />
            </label>
          </FormSection>
          <button className={welcome ? 'morning-submit is-welcome' : 'morning-submit'} type="submit" aria-live="polite">
            {welcome ? <><Check size={20} />欢迎，{welcome}</> : busy
              ? <><span className="morning-spinner" />{copy.pending}</>
              : <>{copy.action}<ArrowRight size={19} /></>}
          </button>
          <FormSection show={resetting}>
            <button type="button" className="morning-back" onClick={() => switchMode('login')}>← 返回账号登录</button>
          </FormSection>
          {canChoose && !resetting && <button type="button" className="morning-back" onClick={() => switchMode('choose')}>
            ← 返回选择本机账号（{rememberedAccounts.length}）
          </button>}
        </fieldset>}
        {(choosing || resetting || !canChoose) && <footer>
          <ShieldCheck size={15} aria-hidden="true" />{choosing ? '仅在信任的电脑上保留快捷登录' : copy.footer}
        </footer>}
      </form>
    </div>
  </main>
}
