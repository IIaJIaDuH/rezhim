/** Видеоняня: сигналинг через сервер семьи и WebRTC между телефонами.
 *
 *  Камера держит по одному RTCPeerConnection на каждого смотрящего родителя;
 *  родитель здоровается («hello»), камера присылает offer, родитель — answer,
 *  ICE-кандидаты летят в обе стороны. Видео и звук идут напрямую (P2P),
 *  через сервер — только эти короткие сообщения. */

export type NannyRole = 'camera' | 'parent'

export type NannyApi = {
  request<T>(path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', body?: unknown): Promise<T>
}

export type NannyPeer = { deviceId: string; role: NannyRole; label: string; owner: string }
export type NannyMessage = { seq: number; from: string; fromRole: NannyRole; type: string; data: unknown }
type PollResult = { seq: number; messages: NannyMessage[]; peers: NannyPeer[] }
export type NannyConfig = { iceServers: RTCIceServer[]; pollHoldMs: number; deviceId: string; pushConfigured: boolean }

export type AlertData = { kind: 'cry' | 'noise' | 'test'; level: number | null; label: string }

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })

/** Канал сигналинга: long-poll цикл + отправка сообщений. */
export class NannyChannel {
  private readonly controller = new AbortController()
  private seq = -1
  peers: NannyPeer[] = []

  constructor(
    private readonly api: NannyApi,
    readonly role: NannyRole,
    private readonly handlers: {
      onMessage: (m: NannyMessage) => void
      onPeers: (peers: NannyPeer[]) => void
      onError: (error: unknown) => void
    },
  ) {}

  get stopped(): boolean {
    return this.controller.signal.aborted
  }

  async start(): Promise<void> {
    const signal = this.controller.signal
    let failures = 0
    while (!signal.aborted) {
      try {
        const res = await this.api.request<PollResult>('/v1/nanny/poll', 'POST', { role: this.role, after: this.seq })
        if (signal.aborted) break
        failures = 0
        this.seq = res.seq
        this.peers = res.peers
        this.handlers.onPeers(res.peers)
        for (const m of res.messages) this.handlers.onMessage(m)
      } catch (error) {
        if (signal.aborted) break
        failures++
        this.handlers.onError(error)
        // Сеть мигнула — пробуем снова, с нарастающей паузой до 10 с.
        await sleep(Math.min(10_000, 500 * 2 ** Math.min(failures, 5)), signal)
      }
    }
  }

  send(type: 'hello' | 'offer' | 'answer' | 'ice' | 'bye' | 'state', data: unknown = null, to: string | null = null): Promise<unknown> {
    return this.api.request('/v1/nanny/signal', 'POST', { role: this.role, to, type, data })
  }

  stop(): void {
    if (this.stopped) return
    this.controller.abort()
    void this.send('bye').catch(() => undefined)
  }
}

/** Ограничение битрейта видео: ночная камера не должна съедать мобильный трафик. */
async function capBitrate(pc: RTCPeerConnection, maxBitrate: number): Promise<void> {
  for (const sender of pc.getSenders()) {
    if (sender.track?.kind !== 'video') continue
    const params = sender.getParameters()
    params.encodings = params.encodings?.length ? params.encodings : [{}]
    params.encodings[0]!.maxBitrate = maxBitrate
    await sender.setParameters(params).catch(() => undefined)
  }
}

/** Сторона камеры: раздаёт свой поток каждому смотрящему родителю. */
export class CameraHost {
  private readonly links = new Map<string, RTCPeerConnection>()
  onViewers: (count: number) => void = () => undefined

  constructor(
    private readonly channel: NannyChannel,
    private readonly iceServers: RTCIceServer[],
    private stream: MediaStream,
  ) {}

  get viewers(): number {
    return [...this.links.values()].filter((pc) => pc.connectionState === 'connected').length
  }

  replaceStream(stream: MediaStream): void {
    this.stream = stream
    for (const pc of this.links.values()) {
      for (const sender of pc.getSenders()) {
        const track = stream.getTracks().find((t) => t.kind === sender.track?.kind)
        if (track) void sender.replaceTrack(track)
      }
    }
  }

  async handle(m: NannyMessage): Promise<void> {
    if (m.fromRole !== 'parent') return
    if (m.type === 'hello') return this.offerTo(m.from)
    const pc = this.links.get(m.from)
    if (m.type === 'bye') return this.drop(m.from)
    if (!pc) return
    if (m.type === 'answer') await pc.setRemoteDescription(m.data as RTCSessionDescriptionInit)
    if (m.type === 'ice' && m.data) await pc.addIceCandidate(m.data as RTCIceCandidateInit).catch(() => undefined)
  }

  private async offerTo(parentId: string): Promise<void> {
    this.drop(parentId)
    const pc = new RTCPeerConnection({ iceServers: this.iceServers })
    this.links.set(parentId, pc)
    for (const track of this.stream.getTracks()) pc.addTrack(track, this.stream)
    pc.onicecandidate = (e) => {
      if (e.candidate) void this.channel.send('ice', e.candidate.toJSON(), parentId).catch(() => undefined)
    }
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.drop(parentId)
      this.onViewers(this.viewers)
    }
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    await capBitrate(pc, 600_000)
    await this.channel.send('offer', { type: offer.type, sdp: offer.sdp }, parentId)
  }

  private drop(parentId: string): void {
    const pc = this.links.get(parentId)
    if (!pc) return
    this.links.delete(parentId)
    pc.onconnectionstatechange = null
    pc.close()
    this.onViewers(this.viewers)
  }

  close(): void {
    for (const id of [...this.links.keys()]) this.drop(id)
  }
}

export type ViewerState = 'searching' | 'connecting' | 'connected' | 'lost'

/** Сторона родителя: находит камеру семьи и принимает её поток. */
export class Viewer {
  private pc: RTCPeerConnection | null = null
  private cameraId: string | null = null
  private lastHello = 0
  state: ViewerState = 'searching'
  onState: (s: ViewerState) => void = () => undefined
  onStream: (stream: MediaStream | null) => void = () => undefined
  onAlert: (alert: AlertData) => void = () => undefined

  constructor(
    private readonly channel: NannyChannel,
    private readonly iceServers: RTCIceServer[],
    private readonly now: () => number = Date.now,
  ) {}

  private set(state: ViewerState) {
    if (this.state === state) return
    this.state = state
    this.onState(state)
  }

  /** На каждый ответ poll: появилась камера, а связи нет — поздороваться (не чаще раза в 5 с). */
  peers(peers: NannyPeer[]): void {
    const camera = peers.find((p) => p.role === 'camera')
    if (!camera) {
      if (this.cameraId) this.reset()
      this.set('searching')
      return
    }
    const healthy = this.pc && this.cameraId === camera.deviceId && ['new', 'connecting', 'connected'].includes(this.pc.connectionState)
    if (!healthy && this.now() - this.lastHello > 5_000) {
      this.lastHello = this.now()
      if (this.state !== 'connected') this.set('connecting')
      void this.channel.send('hello', null, camera.deviceId).catch(() => undefined)
    }
  }

  async handle(m: NannyMessage): Promise<void> {
    if (m.type === 'alert') return this.onAlert(m.data as AlertData)
    if (m.fromRole !== 'camera') return
    if (m.type === 'bye') {
      if (m.from === this.cameraId) this.reset()
      this.set('searching')
      return
    }
    if (m.type === 'offer') return this.accept(m.from, m.data as RTCSessionDescriptionInit)
    if (m.type === 'ice' && this.pc && m.from === this.cameraId && m.data) {
      await this.pc.addIceCandidate(m.data as RTCIceCandidateInit).catch(() => undefined)
    }
  }

  private async accept(cameraId: string, offer: RTCSessionDescriptionInit): Promise<void> {
    this.reset()
    this.cameraId = cameraId
    const pc = new RTCPeerConnection({ iceServers: this.iceServers })
    this.pc = pc
    this.set('connecting')
    pc.ontrack = (e) => this.onStream(e.streams[0] ?? new MediaStream([e.track]))
    pc.onicecandidate = (e) => {
      if (e.candidate) void this.channel.send('ice', e.candidate.toJSON(), cameraId).catch(() => undefined)
    }
    pc.onconnectionstatechange = () => {
      if (pc !== this.pc) return
      if (pc.connectionState === 'connected') this.set('connected')
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        this.set('lost')
        this.lastHello = 0
      }
    }
    await pc.setRemoteDescription(offer)
    const answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    await this.channel.send('answer', { type: answer.type, sdp: answer.sdp }, cameraId)
  }

  private reset(): void {
    if (this.pc) {
      this.pc.onconnectionstatechange = null
      this.pc.close()
    }
    this.pc = null
    this.cameraId = null
    this.onStream(null)
  }

  close(): void {
    this.reset()
  }
}
