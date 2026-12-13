// How many streams each network runs. After Gopeed/aria2 for the refusal and disk rules, and
// after Personal Bond's LaneControl when a network reports its useful speed: growth past the warm
// count is kept only if it actually raises throughput.
//
// - A network starts with START_STREAMS_PER_NETWORK (see reconcile in downloadManager.ts), or
//   with the count the user picked, which it then keeps rather than grows.
// - Once every one of its streams has received data, it grows. Below WARM_STREAMS_PER_NETWORK it
//   still doubles (cheap fill while the link is empty). Past that, when bytesPerSec is present, it
//   adds one trial stream and keeps the increase only if speed rose by at least TRIAL_GAIN;
//   otherwise it retires the trial and cools down. Without a speed reading it doubles as before.
// - A server that refuses some of a network's streams (503, 429, 403, or leaves them unanswered
//   for SILENT_AFTER_MS, see downloadManager.ts) while it is sending data down others is saying
//   it wants fewer connections from this address: the refused streams close, and the network
//   stays at the ones left. After RECOVER_MS without another refusal it may have one more, and
//   so on back up to the limit, as in Surge: a server that was only briefly unwell doesn't cap
//   the rest of a long download, and one that meant it costs one refused request a minute. Only
//   the streams refused count against it: one that failed some other way, or hasn't been
//   answered yet, isn't a refusal. As in Gopeed, where a refused connection stops and the others
//   carry on.
// - A server that refuses while sending nothing isn't limiting connections: it is busy, or the
//   link has expired or been denied. That is waited out or reported elsewhere (see finishFailed
//   in downloadManager.ts), and the count stays. The network doesn't grow meanwhile.
// - A disk that can't keep up holds each stream's reading until its writes catch up. Streams
//   writing to scattered places are what slow a hard drive down, so while the disk has been behind
//   for DISK_PATIENCE_MS (see DiskWatch) no network grows, and every network is cut to half the
//   most any runs; each DISK_RECOVER_MS it keeps up at the cap, the cap doubles. A hard drive
//   behind at every count is down to the one stream it writes fastest with in seconds, and a disk
//   that was only busy for a moment soon has its streams back. The disk is decided for the whole
//   download, not per network: a stream only fills its writer when it receives fast, so a fast
//   network would read as held and a slow one wouldn't, and the fast one alone would be cut while
//   the slow one's streams kept writing all over the disk. The cap is the disk's own: a server's
//   refusals keep their ceiling and pace beside it, and each network runs the lower of the two. A
//   download the disk keeps up with is never behind, so this costs nothing anywhere else. The
//   user's own pick is kept, as it is for everything but refusals.
// - Downloads running at once share a network's limit: each may run its even share of it (see
//   TransferHost.downloadsOn), so four downloads on one network run 32 streams between them, not
//   128. A download that starts lowers the others' share, and their extra streams retire; one that
//   ends raises it, and they grow back. That share is the process-wide per-NIC budget (same role
//   as Personal Bond's LinkShare), applied as a ceiling rather than a separate semaphore.
// - A network that has gone quiet while work remains (stalled) may hold one spare stream above
//   its usual ceiling — Standby-style — so a stuck TCP session does not strand the queue. The
//   spare is temporary and only while the network reports stalled.
// - Otherwise each network is decided on its own, so one that drops out or comes back never
//   disturbs the others.
//
// No I/O and no clock of its own: it reads a snapshot, time included, and says what to do, so
// every rule can be checked against exact situations.

/** How long a lowered limit holds before it may rise by one. */
export const RECOVER_MS = 60_000
/** How long the disk must stay behind before streams are cut. */
export const DISK_PATIENCE_MS = 500
/** How long the disk must keep up before the cap it set rises: long against DISK_PATIENCE_MS, so a
 * count the disk fell behind at isn't tried again until it has shown it keeps up, and short enough
 * that a disk busy for a moment has its streams back within seconds. */
export const DISK_RECOVER_MS = 10_000
/** No write landed for this long: the disk has stopped rather than slowed down. A working hard drive
 * lands a writer's worth (512 KiB) in tens of ms. */
export const DISK_STALLED_MS = 500
/** Below this, growth still doubles once every stream is answering (warm fill). Past it, a
 * bytesPerSec reading turns growth into trial-and-keep. Matches START_STREAMS_PER_NETWORK. */
export const WARM_STREAMS_PER_NETWORK = 8
/** Keep a trial stream only if useful speed rose by at least this fraction (LaneControl). */
export const TRIAL_GAIN = 0.05
/** Ticks to wait after a reverted trial before probing again. */
export const TRIAL_COOLDOWN_TICKS = 4
/** One temporary stream above the ceiling while the network reports stalled. */
export const STANDBY_EXTRA = 1

export interface NetworkSnapshot {
  id: string
  /** Its streams, not counting any retiring. */
  streams: number
  /** Its streams that have received data. */
  answered: number
  /** Its streams the server refused a request from since the last snapshot. */
  refused: number
  /** Its streams that received data since the last snapshot. */
  served: number
  /** Useful bytes/sec for this network as of now. Absent: growth doubles (legacy / tests). */
  bytesPerSec?: number
  /** No useful progress while work remains: may hold one standby stream above the ceiling. */
  stalled?: boolean
}

/** What DiskWatch reads, and since when without a break. */
export interface DiskSnapshot {
  reading: DiskReading
  since: number
}

export interface Snapshot {
  now: number
  /** The networks in use: the ones it may grow. */
  networks: readonly NetworkSnapshot[]
  /** How many more streams the waiting blocks could keep busy. */
  spareWork: number
  /** Absent, the disk isn't judged. */
  disk?: DiskSnapshot
}

export type Action = { kind: 'add' | 'retire'; networkId: string; count: number }

/** - behind: most of the download's writing streams hold bytes the disk hasn't taken, while writes
 *   land.
 * - keeping-up: most don't.
 * - unknown: no stream writing, or held while nothing lands: a disk that has stopped altogether
 *   (another program, a drive waking up) is waited out, as fewer streams wouldn't help it. */
export type DiskReading = 'behind' | 'keeping-up' | 'unknown'

/** Whether the disk is what holds a download back, judged by the clock rather than by how often
 * it is looked at: a look between two others only extends a reading or breaks it. */
export class DiskWatch {
  reading: DiskReading = 'unknown'
  since = 0
  private landedAt = 0

  /** A write reached the disk. */
  landed(now: number): void {
    this.landedAt = now
  }

  /** One look at the download: its streams that are fetching a block, and how many of those hold
   * bytes the disk hasn't taken. One between blocks, or waiting to retry, says nothing either way. */
  sample(now: number, writing: number, held: number): void {
    const reading: DiskReading =
      writing === 0
        ? 'unknown'
        : held * 2 <= writing
          ? 'keeping-up'
          : now - this.landedAt < DISK_STALLED_MS
            ? 'behind'
            : 'unknown'
    if (reading === this.reading) return
    this.reading = reading
    this.since = now
  }

  /** How long it has read `reading` without a break; 0 if it doesn't now. */
  lasted(reading: DiskReading, now: number): number {
    return this.reading === reading ? now - this.since : 0
  }

  reset(): void {
    this.reading = 'unknown'
    this.since = 0
  }
}

interface LaneState {
  /** Stream count when the open trial began; null when none. */
  trialFrom: number | null
  /** Speed at the moment the trial began. */
  reference: number
  /** Remaining ticks before another trial may start. */
  cooldown: number
  /** Best sustained useful speed seen at bestLimit. */
  sustained: number
  bestLimit: number
}

export class ConcurrencyController {
  /** Networks a server has refused on: the most streams each may run for now, and when that was
   * last changed. */
  private readonly ceilings = new Map<string, { limit: number; since: number }>()
  /** The most streams any network may run while the disk can't keep up (null: no cap), and from
   * when what the disk does counts toward moving it: when it last moved, or last ran below it. */
  private disk = { cap: null as number | null, from: 0 }
  private readonly lanes = new Map<string, LaneState>()

  constructor(
    /** The most streams a network may run. */
    private readonly maxPerNetwork: number,
    /** false: keep each network at maxPerNetwork (the user's pick) rather than doubling to it. */
    private readonly grows = true,
    /** The most a network may run for this download's share of it now (see the rules above). */
    private readonly share: (networkId: string) => number = () => Infinity
  ) {}

  tick(snapshot: Snapshot): Action[] {
    const actions: Action[] = []
    const { now } = snapshot
    let spare = snapshot.spareWork
    if (this.grows) this.judgeDisk(snapshot)
    const diskHolds = this.grows && !!snapshot.disk && snapshot.disk.reading !== 'keeping-up'
    for (const network of snapshot.networks) {
      const { id, streams } = network
      const refusedNow = network.refused > 0 && network.served > 0
      const entry = this.ceilings.get(id)
      if (refusedNow) {
        const limit = Math.max(1, Math.min(streams - network.refused, entry?.limit ?? Infinity))
        this.ceilings.set(id, { limit, since: now })
        this.clearTrial(id)
      } else if (entry && network.refused === 0 && now - entry.since >= RECOVER_MS) {
        entry.limit++
        entry.since = now
        if (entry.limit >= this.maxPerNetwork) this.ceilings.delete(id)
      }
      const ceiling = this.limit(id)
      const standby = network.stalled && !diskHolds ? STANDBY_EXTRA : 0
      const allowed = ceiling + standby
      if (streams > allowed) {
        actions.push({ kind: 'retire', networkId: id, count: streams - allowed })
        this.clearTrial(id)
        continue
      }
      // Not while the server is turning requests away, or the disk isn't keeping up.
      if (network.refused > 0 || diskHolds || streams === 0 || network.answered < streams) {
        continue
      }

      const lane = this.lane(id)
      if (lane.cooldown > 0) lane.cooldown--

      // Finish an open trial before any further growth.
      if (lane.trialFrom !== null) {
        const keep =
          network.bytesPerSec !== undefined &&
          network.bytesPerSec >= lane.reference * (1 + TRIAL_GAIN)
        if (!keep && streams > lane.trialFrom) {
          actions.push({ kind: 'retire', networkId: id, count: streams - lane.trialFrom })
          lane.cooldown = TRIAL_COOLDOWN_TICKS
        } else if (keep && network.bytesPerSec !== undefined) {
          if (network.bytesPerSec > lane.sustained) {
            lane.sustained = network.bytesPerSec
            lane.bestLimit = streams
          }
          lane.cooldown = 1
        }
        lane.trialFrom = null
        continue
      }

      if (streams >= allowed || spare < 1) continue

      const adaptive = this.grows && network.bytesPerSec !== undefined
      const count = adaptive
        ? this.adaptiveAdd(lane, network, allowed, spare)
        : Math.min(this.grows ? streams : Infinity, allowed - streams, spare)
      if (count < 1) continue
      spare -= count
      actions.push({ kind: 'add', networkId: id, count })
    }
    return actions
  }

  /** The most streams a network may run now: the lowest of a server's ceiling, the disk's cap and
   * this download's share, and never more than the limit. Also what a network joining the download
   * starts with at most. */
  limit(networkId: string): number {
    return Math.min(
      this.maxPerNetwork,
      this.share(networkId),
      this.ceilings.get(networkId)?.limit ?? Infinity,
      this.disk.cap ?? Infinity
    )
  }

  /** Seed a network's starting preference from PathMemory (or a prior run). */
  prefer(networkId: string, streams: number, sustained = 0): void {
    const lane = this.lane(networkId)
    lane.bestLimit = Math.max(1, Math.min(this.maxPerNetwork, Math.floor(streams)))
    lane.sustained = Math.max(0, sustained)
  }

  /** Moves the disk's cap (see the rules above). */
  private judgeDisk({ now, disk, networks }: Snapshot): void {
    if (!disk) return
    const streams = Math.max(0, ...networks.map((network) => network.streams))
    const { cap, from } = this.disk
    // Only what was seen since the cap last moved says anything about the count it allows.
    const lasted = now - Math.max(disk.since, from)
    if (disk.reading === 'behind' && lasted >= DISK_PATIENCE_MS && streams > 1) {
      this.disk.cap = Math.ceil(streams / 2)
    } else if (disk.reading === 'keeping-up' && cap !== null && streams < cap) {
      // Keeping up below the cap (a server's ceiling, or too few blocks left) says nothing about
      // it: the wait starts once the streams are back at it.
    } else if (disk.reading === 'keeping-up' && cap !== null && lasted >= DISK_RECOVER_MS) {
      this.disk.cap = cap * 2 >= this.maxPerNetwork ? null : cap * 2
    } else return
    this.disk.from = now
  }

  private lane(id: string): LaneState {
    let lane = this.lanes.get(id)
    if (!lane) {
      this.lanes.set(
        id,
        (lane = {
          trialFrom: null,
          reference: 0,
          cooldown: 0,
          sustained: 0,
          bestLimit: WARM_STREAMS_PER_NETWORK
        })
      )
    }
    return lane
  }

  private clearTrial(id: string): void {
    const lane = this.lanes.get(id)
    if (lane) lane.trialFrom = null
  }

  /** Warm fill doubles; past warm, one trial stream that must pay for itself. */
  private adaptiveAdd(
    lane: LaneState,
    network: NetworkSnapshot,
    allowed: number,
    spare: number
  ): number {
    const { streams, bytesPerSec = 0 } = network
    const room = Math.min(allowed - streams, spare)
    if (room < 1) return 0

    // Warm fill (and PathMemory's preferred floor) still doubles; past that, trials.
    const warmTarget = Math.max(WARM_STREAMS_PER_NETWORK, lane.bestLimit)
    if (streams < warmTarget) {
      if (bytesPerSec > lane.sustained) {
        lane.sustained = bytesPerSec
        lane.bestLimit = Math.max(lane.bestLimit, streams)
      }
      return Math.min(streams, room, warmTarget - streams)
    }

    // Underperforming vs a known better limit: allow a fresh trial after cooldown.
    const under =
      lane.sustained > 0 && bytesPerSec > 0 && bytesPerSec < 0.7 * lane.sustained && streams > 1
    if (lane.cooldown > 0 && !under) return 0
    if (streams >= allowed) return 0

    lane.trialFrom = streams
    lane.reference = bytesPerSec
    return 1
  }
}
