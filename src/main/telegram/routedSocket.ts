import { connect, type Socket } from 'node:net'
import type { NetworkMonitor } from '../network/interfaces'
import { connectThrough } from '../network/routes'
import type { NetworkInterfaceInfo, ProxyConfig } from '../../shared/types'

/** The one place a Telegram connection may open a socket. `networkId` picks the network it
 * leaves through — and that network's proxy, when it has one. Unset: the Telegram proxy, or the
 * OS route. */
export interface TelegramRouter {
  networks?: NetworkMonitor
  /** The network this connection belongs to, when it is a download reader's. */
  networkId?: string
  /** The global proxy (see TelegramService.setProxy), for connections with no network. */
  proxy(): ProxyConfig | undefined
  /** A network's saved proxy, if it has one switched on. */
  proxyFor(networkId: string): ProxyConfig | undefined
}

const CONNECT_TIMEOUT_MS = 15_000

/** A socket factory GramJS' connection classes accept in place of PromisedNetSockets. */
export function makeRoutedSocketFactory(router: TelegramRouter): typeof RoutedNetSockets {
  return class extends RoutedNetSockets {
    constructor() {
      super(router)
    }
  }
}

/** Subclasses the client's own connection class so its socket factory routes through
 * `router`, leaving everything else (codec, obfuscation, connect loop) as it was. */
export function makeRoutedConnectionClass<
  Options extends { socket: unknown },
  Instance extends object
>(
  Base: new (options: Options) => Instance,
  router: TelegramRouter
): new (options: Options) => Instance {
  const RoutedConnection = class extends (Base as new (options: Options) => object) {
    constructor(options: Options) {
      super({ ...options, socket: makeRoutedSocketFactory(router) })
    }
  }
  return RoutedConnection as unknown as new (options: Options) => Instance
}

/**
 * GramJS' `PromisedNetSockets`, but the socket under it is opened by `connect()` below, so a
 * reader's connection can bind to a network or go through its proxy. Everything else — the
 * buffering, the read/readExactly contract, close — is the upstream class verbatim, because
 * its `connect` is the only part that has to change.
 */
export class RoutedNetSockets {
  private client?: Socket
  private closed = true
  private stream = Buffer.alloc(0)
  private canRead: Promise<boolean> | undefined
  private resolveRead: ((value: boolean) => void) | undefined

  constructor(private readonly router: TelegramRouter) {}

  async readExactly(number: number): Promise<Buffer> {
    let readData = Buffer.alloc(0)
    while (true) {
      const thisTime = await this.read(number)
      readData = Buffer.concat([readData, thisTime])
      number = number - thisTime.length
      if (!number || number === -437) return readData
    }
  }

  async read(number: number): Promise<Buffer> {
    if (this.closed) throw new Error('NetSocket was closed')
    await this.canRead
    if (this.closed) throw new Error('NetSocket was closed')
    const toReturn = this.stream.subarray(0, number)
    this.stream = this.stream.subarray(number)
    if (this.stream.length === 0) {
      this.canRead = new Promise((resolve) => {
        this.resolveRead = resolve
      })
    }
    return toReturn
  }

  async readAll(): Promise<Buffer> {
    if (this.closed || !(await this.canRead)) throw new Error('NetSocket was closed')
    const toReturn = this.stream
    this.stream = Buffer.alloc(0)
    this.canRead = new Promise((resolve) => {
      this.resolveRead = resolve
    })
    return toReturn
  }

  async connect(port: number, ip: string): Promise<unknown> {
    this.stream = Buffer.alloc(0)
    const socket = await this.open(port, ip)
    this.client = socket
    this.closed = false
    this.canRead = new Promise((resolve) => {
      this.resolveRead = resolve
    })
    return new Promise((resolve, reject) => {
      socket.on('data', (message: Buffer) => {
        this.stream = Buffer.concat([this.stream, message])
        this.resolveRead?.(true)
      })
      // Rejecting after connect() has settled would do nothing but crash as unhandled; the
      // reader it already handed back sees the close instead.
      socket.on('error', (error) => {
        if (this.closed) return
        reject(error)
      })
      socket.on('close', () => {
        if (this.client?.destroyed) {
          this.resolveRead?.(false)
          this.closed = true
        }
      })
      resolve(this)
    })
  }

  private open(port: number, host: string): Promise<Socket> {
    const networkId = this.router.networkId
    const iface = networkId ? this.router.networks?.find(networkId) : undefined
    const proxy = networkId ? this.router.proxyFor(networkId) : this.router.proxy()
    if (!proxy?.enabled && !iface) {
      // No network and no proxy: the OS route, as GramJS opens it.
      return new Promise<Socket>((resolve, reject) => {
        const socket = connect(port, host)
        socket.once('connect', () => resolve(socket))
        socket.once('error', reject)
        socket.setTimeout(CONNECT_TIMEOUT_MS, () =>
          socket.destroy(new Error(`Connecting to ${host}:${port} timed out`))
        )
      })
    }
    // A proxy (the network's, or the global one with no network) is a SOCKS/HTTP tunnel bound
    // to the interface when there is one; without an interface it binds to nothing in
    // particular — connectThrough's empty address list leaves the route to the OS.
    const bound = iface ?? anyInterface()
    return connectThrough(
      bound,
      host,
      port,
      false,
      CONNECT_TIMEOUT_MS,
      neverAborted(),
      proxy?.enabled ? proxy : undefined
    )
  }

  write(data: Buffer): void {
    if (this.closed) throw new Error('NetSocket was closed')
    this.client?.write(data)
  }

  async close(): Promise<void> {
    if (this.client) {
      this.client.destroy()
    }
    this.closed = true
  }
}

function neverAborted(): AbortSignal {
  return new AbortController().signal
}

/** An interface with no address of its own: through a proxy that binds to nothing, which is
 * how a proxied connection with no network picked leaves the OS route to itself. */
function anyInterface(): NetworkInterfaceInfo {
  return { id: '', device: '', displayName: '', addresses: [], kind: 'other' }
}
