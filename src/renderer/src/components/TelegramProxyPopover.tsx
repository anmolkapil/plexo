import type { TelegramProxyConfig, TelegramProxyType } from '@shared/types'
import { cn } from 'cn'
import { useState } from 'react'
import { Button } from './ui/button'
import { Checkbox } from './ui/checkbox'
import { Input } from './ui/input'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'
import { useAppStore } from '../store/useAppStore'

const TYPES: { id: TelegramProxyType; label: string }[] = [
  { id: 'mtproto', label: 'MTProto' },
  { id: 'socks5', label: 'SOCKS5' },
  { id: 'socks4', label: 'SOCKS4' }
]

const errorClass = 'text-[11.5px] text-[var(--color-danger)]'

function defaultPort(type: TelegramProxyType): number {
  return type === 'mtproto' ? 443 : 1080
}

/** Telegram's own connection proxy — sign-in, the Saved Messages listing and every download go
 * through it. Kept apart from a network's proxy: a session is one account on one connection. */
export function TelegramProxyPopover({
  proxy,
  trigger,
  onSaved
}: {
  proxy: TelegramProxyConfig | undefined
  trigger: React.ReactElement
  onSaved: () => void
}): React.JSX.Element {
  const noKeychain = useAppStore((store) => store.noKeychain)
  const [open, setOpen] = useState(false)
  const [enabled, setEnabled] = useState(false)
  const [type, setType] = useState<TelegramProxyType>('mtproto')
  const [host, setHost] = useState('')
  const [port, setPort] = useState('')
  const [secret, setSecret] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [clearPassword, setClearPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const hostTrimmed = host.trim()
  const parsedPort = parseInt(port.trim(), 10)
  const effectivePort =
    !isNaN(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : defaultPort(type)
  const savedPassword = proxy?.hasPassword === true && !clearPassword
  const socks = type !== 'mtproto'

  const reset = (): void => {
    setEnabled(Boolean(proxy?.enabled))
    setType(proxy?.type ?? 'mtproto')
    setHost(proxy?.host ?? '')
    setPort(proxy?.port ? String(proxy.port) : '')
    setSecret(proxy?.secret ?? '')
    setUsername(proxy?.username ?? '')
    setPassword('')
    setClearPassword(false)
    setError(null)
  }

  const save = async (): Promise<void> => {
    if (enabled && !hostTrimmed) {
      setError('Enter the proxy host.')
      return
    }
    if (enabled && type === 'mtproto' && !secret.trim()) {
      setError('An MTProto proxy needs its secret.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const next: TelegramProxyConfig = {
        enabled,
        type,
        host: hostTrimmed,
        port: effectivePort,
        ...(type === 'mtproto' && secret.trim() ? { secret: secret.trim() } : {}),
        ...(socks && username.trim() ? { username: username.trim() } : {}),
        password: password !== '' ? password : clearPassword ? '' : undefined
      }
      await window.plexo.updateSettings({ telegramProxy: next })
      onSaved()
      setOpen(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) reset()
        setOpen(next)
      }}
    >
      <PopoverTrigger render={trigger} />
      <PopoverContent align="end" className="w-[320px] p-3.5">
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-medium">Telegram proxy</span>
            <label className="flex cursor-pointer items-center gap-1.5 select-none">
              <Checkbox checked={enabled} onCheckedChange={(v) => setEnabled(Boolean(v))} />
              <span className="text-[11px] text-muted-foreground">Use a proxy</span>
            </label>
          </div>

          {enabled && (
            <div className="flex flex-col gap-2.5">
              <div className="grid grid-cols-3 gap-1 rounded-md bg-muted/50 p-0.5">
                {TYPES.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    onClick={() => setType(entry.id)}
                    className={cn(
                      'rounded-[4px] py-1 text-center font-mono text-[10px] font-semibold transition-all',
                      type === entry.id
                        ? 'bg-background text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground'
                    )}
                  >
                    {entry.label}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-[1fr_74px] gap-2">
                <Input
                  value={host}
                  onChange={(event) => setHost(event.target.value)}
                  placeholder="proxy host or IP"
                  aria-label="Proxy host"
                />
                <Input
                  value={port}
                  onChange={(event) => setPort(event.target.value.replace(/[^0-9]/g, ''))}
                  placeholder={String(defaultPort(type))}
                  inputMode="numeric"
                  aria-label="Proxy port"
                />
              </div>

              {type === 'mtproto' ? (
                <Input
                  value={secret}
                  onChange={(event) => setSecret(event.target.value)}
                  placeholder="secret (hex or base64)"
                  aria-label="MTProto secret"
                />
              ) : (
                <>
                  <Input
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    placeholder="username (optional)"
                    aria-label="Proxy username"
                  />
                  <div className="flex items-center gap-2">
                    <Input
                      type="password"
                      value={password}
                      onChange={(event) => {
                        setPassword(event.target.value)
                        setClearPassword(false)
                      }}
                      placeholder={savedPassword ? 'Saved' : 'password (optional)'}
                      aria-label="Proxy password"
                    />
                    {proxy?.hasPassword && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => {
                          setPassword('')
                          setClearPassword(true)
                        }}
                      >
                        Clear
                      </Button>
                    )}
                  </div>
                </>
              )}

              <p className="text-[11px] leading-[1.5] text-muted-foreground">
                Telegram connections use it for sign-in, the file list and downloads. Downloads
                still show under the network you pick, but they go through this proxy.
              </p>
              {noKeychain && socks && (password !== '' || savedPassword) && (
                <p className="text-[11px] leading-[1.5] text-muted-foreground">
                  This computer has no keychain Plexo can use, so the password is kept only until
                  Plexo quits.
                </p>
              )}
            </div>
          )}

          {error && (
            <p role="alert" className={errorClass}>
              {error}
            </p>
          )}

          <div className="flex justify-end gap-1.5">
            <Button type="button" variant="ghost" size="xs" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="button" size="xs" disabled={busy} onClick={() => void save()}>
              {busy ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}
