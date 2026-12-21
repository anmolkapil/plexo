import type { NetworkInterfaceKind } from '@shared/types'
import { cn } from 'cn'
import { Pencil } from 'lucide-react'
import { useState } from 'react'
import { useNetworkVisuals } from '../hooks/useNetworkVisuals'
import { useAppStore } from '../store/useAppStore'
import { NETWORK_COLOR_SWATCHES, type NetworkColorId } from '../theme'
import { Button } from './ui/button'
import { Checkbox } from './ui/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'
import { draftFromProxy, proxyFromDraft, type ProxyDraft } from '../utils/proxyForm'
import { ProxyFields } from './ProxyFields'

interface NetworkEditPopoverProps {
  interfaceId: string
  interfaceKind: NetworkInterfaceKind
  osName: string
  trigger?: React.ReactElement
  tooltip?: string
  defaultFocusProxy?: boolean
  className?: string
}

const fieldLabelClass =
  'font-mono text-[9px] leading-none font-medium tracking-[0.12em] text-muted-foreground uppercase'

const MAX_NETWORK_NAME_LENGTH = 40

/** Rename/recolor one network and configure per-interface proxy settings. Edits are a draft
 * that's saved when the popover closes — Done, Enter or clicking away — and thrown away on
 * Escape. While the download proxy (Settings → Proxy) is on it stands in for this one, so a
 * note says so rather than let the fields pretend to decide. */
export function NetworkEditPopover({
  interfaceId,
  interfaceKind,
  osName,
  trigger,
  tooltip,
  defaultFocusProxy,
  className
}: NetworkEditPopoverProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const preference = useAppStore((store) => store.networkPreferences[interfaceId])
  const setNetworkPreference = useAppStore((store) => store.setNetworkPreference)
  const downloadProxy = useAppStore((store) => store.downloadProxy)
  const visual = useNetworkVisuals()(interfaceId, interfaceKind, osName)

  const [draftName, setDraftName] = useState('')
  const [draftColorId, setDraftColorId] = useState<NetworkColorId>(visual.colorId)
  const [proxy, setProxy] = useState<ProxyDraft>(() => draftFromProxy(preference?.proxy))

  function save(): void {
    const trimmed = draftName.trim().slice(0, MAX_NETWORK_NAME_LENGTH)
    const customName = trimmed && trimmed !== osName ? trimmed : undefined
    // Re-picking the color it already had keeps it automatic instead of pinning it.
    const colorId = draftColorId === visual.colorId ? preference?.colorId : draftColorId

    const next = proxyFromDraft(proxy)
    // As the draft has it: whether there's a saved password isn't a field of it.
    const saved = preference?.proxy ? { ...preference.proxy, hasPassword: undefined } : null
    const proxyChanged = JSON.stringify(saved) !== JSON.stringify(next ?? null)
    if (customName !== preference?.customName || colorId !== preference?.colorId || proxyChanged) {
      setNetworkPreference(interfaceId, { customName, colorId, proxy: next })
    }
  }

  function close(): void {
    save()
    setOpen(false)
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        if (next) {
          setDraftName(visual.name)
          setDraftColorId(visual.colorId)
          setProxy(draftFromProxy(preference?.proxy))
        } else if (details.reason !== 'escape-key') {
          save()
        }
        setOpen(next)
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                trigger ?? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Edit ${visual.name}`}
                    className={cn('shrink-0 text-muted-foreground', className)}
                  >
                    <Pencil className="size-3" />
                  </Button>
                )
              }
            />
          }
        />
        <TooltipContent>
          {tooltip ??
            (preference?.proxy?.enabled && preference?.proxy?.host
              ? `Proxy active (${preference!.proxy!.type.toUpperCase()}) — click to configure`
              : `Configure proxy or edit ${visual.name}`)}
        </TooltipContent>
      </Tooltip>
      <PopoverContent aria-label={`Edit ${visual.name}`} className="w-[320px] gap-3 p-3">
        <div className="flex flex-col gap-[6px]">
          <label htmlFor={`network-name-${interfaceId}`} className={fieldLabelClass}>
            Name
          </label>
          <input
            id={`network-name-${interfaceId}`}
            type="text"
            value={draftName}
            onChange={(event) => setDraftName(event.target.value)}
            onFocus={(event) => event.target.select()}
            onKeyDown={(event) => {
              if (event.key === 'Enter') close()
            }}
            placeholder={osName}
            maxLength={MAX_NETWORK_NAME_LENGTH}
            autoFocus={!defaultFocusProxy}
            className="rounded-[6px] border border-input bg-background px-[9px] py-1.5 font-sans text-[12px] leading-[1.3] font-medium text-foreground outline-none focus-visible:border-ring"
          />
        </div>

        <div className="flex flex-col gap-[6px]">
          <span className={fieldLabelClass}>Color</span>
          <div className="flex items-center justify-between px-1 py-1">
            {NETWORK_COLOR_SWATCHES.map((swatch) => {
              const isSelected = draftColorId === swatch.id
              return (
                <Tooltip key={swatch.id}>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        onClick={() => setDraftColorId(swatch.id)}
                        aria-label={swatch.label}
                        aria-pressed={isSelected}
                        className="size-6 shrink-0 rounded-full border-none p-[2px]"
                      >
                        <span
                          className="block size-full rounded-full"
                          style={{
                            background: swatch.solid,
                            boxShadow: isSelected
                              ? `0 0 0 2px var(--color-popover), 0 0 0 4px ${swatch.solid}`
                              : undefined
                          }}
                        />
                      </button>
                    }
                  />
                  <TooltipContent>{swatch.label}</TooltipContent>
                </Tooltip>
              )
            })}
          </div>
        </div>

        <div className="h-px bg-border/60" />

        {/* Proxy configuration section */}
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <span className={fieldLabelClass}>Proxy</span>
            <label className="group flex cursor-pointer items-center gap-1.5 select-none">
              <Checkbox
                checked={proxy.enabled}
                onCheckedChange={(checked) => setProxy({ ...proxy, enabled: Boolean(checked) })}
              />
              <span className="font-sans text-[11px] font-medium text-muted-foreground group-hover:text-foreground">
                Enable proxy
              </span>
            </label>
          </div>

          {downloadProxy?.enabled && (
            <p className="font-sans text-[10.5px] leading-snug text-muted-foreground">
              HTTP and Usenet transfers use the download proxy (Settings → Proxy) unless a
              per-download proxy is set.
            </p>
          )}

          {proxy.enabled && (
            <ProxyFields
              id={interfaceId}
              draft={proxy}
              set={(patch) => setProxy({ ...proxy, ...patch })}
              saved={preference?.proxy}
              onEnter={() => close()}
            />
          )}
        </div>

        <div className="flex justify-end pt-1">
          <Button type="button" size="xs" onClick={close}>
            Done
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
