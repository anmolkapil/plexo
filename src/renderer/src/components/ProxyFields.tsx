import type { ProxyConfig } from '@shared/types'
import { cn } from 'cn'
import { useAppStore } from '../store/useAppStore'
import { formKeepsPassword, PROXY_TYPES, type ProxyDraft } from '../utils/proxyForm'

const fieldLabelClass =
  'font-mono text-[9px] leading-none font-medium tracking-[0.12em] text-muted-foreground uppercase'

/** The typed fields of a proxy form: protocol, host, port and account, with the notes a saved
 * password calls for. The caller owns the draft (see utils/proxyForm); `saved` — the store's
 * copy, which has whether there's a password but not the password — drives those notes. */
export function ProxyFields({
  id,
  draft,
  set,
  saved,
  onEnter
}: {
  id: string
  draft: ProxyDraft
  set: (patch: Partial<ProxyDraft>) => void
  saved: ProxyConfig | undefined
  onEnter?: () => void
}): React.JSX.Element {
  const noKeychain = useAppStore((store) => store.noKeychain)
  const enter = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter' && onEnter) {
      event.preventDefault()
      onEnter()
    }
  }
  const savedPassword = saved?.hasPassword === true && !draft.clearPassword
  const keptPassword = savedPassword && saved !== undefined && formKeepsPassword(saved, draft)

  return (
    <div className="flex flex-col gap-2.5 pt-0.5">
      {/* Proxy Type Segmented Control */}
      <div className="flex flex-col gap-1">
        <span className={fieldLabelClass}>Protocol</span>
        <div className="grid grid-cols-4 gap-1 rounded-md bg-muted/50 p-0.5">
          {PROXY_TYPES.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => set({ type: t.id })}
              className={cn(
                'rounded-[4px] py-1 text-center font-mono text-[10px] font-semibold transition-all',
                draft.type === t.id
                  ? 'bg-background text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              )}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* Host and Port */}
      <div className="grid grid-cols-[1fr_80px] gap-2">
        <div className="flex flex-col gap-1">
          <label htmlFor={`proxy-host-${id}`} className={fieldLabelClass}>
            Host / IP
          </label>
          <input
            id={`proxy-host-${id}`}
            type="text"
            value={draft.host}
            onChange={(event) => set({ host: event.target.value })}
            onKeyDown={enter}
            placeholder="127.0.0.1"
            className="rounded-[6px] border border-input bg-background px-[9px] py-1.5 font-mono text-[11px] leading-[1.3] text-foreground outline-none focus-visible:border-ring placeholder:text-muted-foreground/50"
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={`proxy-port-${id}`} className={fieldLabelClass}>
            Port
          </label>
          <input
            id={`proxy-port-${id}`}
            type="text"
            inputMode="numeric"
            value={draft.port}
            onChange={(event) => set({ port: event.target.value })}
            onKeyDown={enter}
            placeholder={draft.type.startsWith('socks') ? '1080' : '8080'}
            className="rounded-[6px] border border-input bg-background px-[9px] py-1.5 font-mono text-[11px] leading-[1.3] text-foreground outline-none focus-visible:border-ring placeholder:text-muted-foreground/50"
          />
        </div>
      </div>

      {/* Authentication */}
      <div className="grid grid-cols-2 gap-2">
        <div className="flex flex-col gap-1">
          <label htmlFor={`proxy-user-${id}`} className={fieldLabelClass}>
            User <span className="text-[8px] font-normal lowercase opacity-70">(opt)</span>
          </label>
          <input
            id={`proxy-user-${id}`}
            type="text"
            value={draft.username}
            onChange={(event) => set({ username: event.target.value })}
            onKeyDown={enter}
            placeholder="username"
            autoComplete="off"
            className="rounded-[6px] border border-input bg-background px-[9px] py-1.5 font-sans text-[11px] leading-[1.3] text-foreground outline-none focus-visible:border-ring placeholder:text-muted-foreground/50"
          />
        </div>
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between">
            <label htmlFor={`proxy-pass-${id}`} className={fieldLabelClass}>
              Password <span className="text-[8px] font-normal lowercase opacity-70">(opt)</span>
            </label>
            {keptPassword && draft.type !== 'socks4' && (
              <button
                type="button"
                onClick={() => set({ clearPassword: true, password: '' })}
                aria-label="Clear saved password"
                className="rounded-[3px] font-sans text-[10px] leading-none text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground focus-visible:underline"
              >
                Clear
              </button>
            )}
          </div>
          <input
            id={`proxy-pass-${id}`}
            type="password"
            value={draft.password}
            onChange={(event) => set({ password: event.target.value })}
            onKeyDown={enter}
            placeholder={draft.type === 'socks4' ? 'N/A' : keptPassword ? 'Saved' : '••••••••'}
            autoComplete="off"
            disabled={draft.type === 'socks4'}
            className={cn(
              'rounded-[6px] border border-input bg-background px-[9px] py-1.5 font-sans text-[11px] leading-[1.3] text-foreground outline-none focus-visible:border-ring placeholder:text-muted-foreground/50',
              draft.type === 'socks4' && 'cursor-not-allowed bg-muted/40 opacity-50'
            )}
          />
        </div>
      </div>
      {savedPassword && !keptPassword && draft.type !== 'socks4' && draft.password === '' && (
        <p className="font-sans text-[10.5px] leading-snug text-muted-foreground">
          Enter the password again: the saved one only goes to the proxy and username it was saved
          for.
        </p>
      )}
      {noKeychain && draft.type !== 'socks4' && (draft.password !== '' || keptPassword) && (
        <p className="font-sans text-[10.5px] leading-snug text-muted-foreground">
          This computer has no keychain Plexo can use, so the password is kept only until Plexo
          quits.
        </p>
      )}
    </div>
  )
}
