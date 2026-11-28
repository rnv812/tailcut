import { triage, type TriageVerdict, type VideoSignals } from '../core/triage'
import { liveSettings } from '../shared/settings-store'
import type { PlainSource, SoundSource } from '../shared/protocol'
import { mediaTitleOf } from './media-title'

/** How often each <video>'s signals are reevaluated. */
const POLL_INTERVAL_MS = 500
/** A named or initially unnamed active source is checked again every five seconds. */
const MEDIA_TITLE_RETRY_POLLS = 10

interface Watched {
  element: HTMLMediaElement
  playedSeconds: number
  lastTick: number
  lastSourceId?: string
  lastHref?: string
}

const watched = new Map<HTMLMediaElement, Watched>()
/** createObjectURL address → stream identifier */
const sourcesByUrl = new Map<string, string>()
/**
 * Every stream the hook has named, addressed or not.
 *
 * A stream nobody is playing is refused (see startWatching), and to be refused it first has to be
 * known. An address is not what makes it known: a MediaSource built inside a worker has none at
 * all, and the only thing that ties it to the page is the handle its element was given.
 */
const announced = new Set<string>()
/** element → the stream out of a worker it was named as playing */
const boundSources = new WeakMap<object, string>()
/**
 * Elements playing a stream out of a worker that nothing could name, and how many polls each has
 * been in that state. See bindSource: this is the page tailcut has to refuse out loud.
 */
const unnamed = new Map<object, number>()

/**
 * How long an element is given to have its stream named before the page is called unrecordable.
 *
 * The naming crosses from the main world in the same task the handle is assigned in, or a
 * millisecond later if the worker's own message is still on its way; a second is far more than
 * either needs, and the cost of being hasty is telling the user a page cannot be recorded while
 * it is being recorded.
 */
const UNNAMED_POLLS = 2
/**
 * What the bridge has already been told about each stream.
 *
 * By stream and not by element: one element plays several streams in turn — a switch of quality
 * hands it a new MediaSource — and a stream may end up with no element to speak for it at all,
 * which is a verdict of its own (see startWatching).
 */
const told = new Map<string, TriageVerdict>()
/** The largest player each stream has already been reported in; see Measured. */
const toldWidth = new Map<string, number>()
/**
 * What has already been said about each ordinary file: see plainSourceOf.
 *
 * A plain source is re-read on every poll, twice a second for as long as the page is open, and
 * almost every reading is the same reading. What is kept here is the last one that went out, so
 * that only a change travels — the metadata arriving and turning a length of NaN into a number,
 * the download making headway and widening what the element holds.
 */
const plainTold = new Map<string, string>()

/** How a file is identified: its address, marked off from the identifiers the hook hands out. */
const PLAIN_PREFIX = 'plain:'

/**
 * The same for a soundtrack, and a prefix of its own so that the two can never be confused.
 *
 * A page may hang one address on a `<video>` and on an `<audio>` both — nothing forbids it — and
 * the two are different offers: one is a recording, the other is sound for a recording beside it.
 */
const SOUND_PREFIX = 'sound:'

/**
 * What has already been said about each soundtrack; the counterpart of plainTold.
 *
 * A soundtrack is re-read on every poll like a file, and almost every reading is the same
 * reading. Only a change travels.
 */
const soundTold = new Map<string, string>()

/**
 * The ordinary file this element is playing, or null when it is playing something else.
 *
 * "Something else" is a MediaSource, whose material is captured as it is appended and must never
 * be fetched a second time over the network; the address of one is a blob address and is refused
 * here on that ground alone. So are the addresses no ranged fetch can be made against: a data
 * url carries the material inline, a file url belongs to the disk of the person browsing, and an
 * empty one is an element the browser has not resolved an address for yet.
 *
 * Everything else — an http or https address in `currentSrc` — is a file, which is how eighteen
 * of the twenty-one live pages that delivered any video at all delivered it.
 */
function plainSourceOf(element: HTMLMediaElement): PlainSource | null {
  const url = element.currentSrc
  if (!url) return null

  try {
    const scheme = new URL(url).protocol
    if (scheme !== 'http:' && scheme !== 'https:') return null
  } catch {
    // Not an address at all: `currentSrc` is resolved by the browser and should never be
    // relative, but it is read off a page and is not ours to trust.
    return null
  }

  const buffered: Array<[number, number]> = []
  const ranges = element.buffered
  for (let i = 0; i < ranges.length; i++) buffered.push([ranges.start(i), ranges.end(i)])

  const seconds = element.duration
  return {
    sourceId: `${PLAIN_PREFIX}${url}`,
    url,
    // NaN before the metadata has arrived, Infinity on a stream with no stated end: neither is a
    // length, and both mean the same as saying nothing.
    durationSeconds: Number.isFinite(seconds) && seconds > 0 ? seconds : 0,
    buffered,
  }
}

/** Everything about a plain source that a report would carry, as one string to compare. */
function plainSignature(source: PlainSource): string {
  return `${source.durationSeconds}|${source.buffered.map((pair) => pair.join('-')).join(',')}`
}

/**
 * The soundtrack an `<audio>` is playing, or null when it is playing something a fetch cannot
 * reach — the same rules a picture is read by, and read by the very same function.
 *
 * What is added is `playing`, and it is the whole of what makes a soundtrack one: a page holds
 * `<audio>` elements that never play, and a notification chime says nothing about the picture
 * beside it.
 */
function soundSourceOf(element: HTMLMediaElement): SoundSource | null {
  const plain = plainSourceOf(element)
  if (!plain) return null

  return {
    ...plain,
    sourceId: `${SOUND_PREFIX}${plain.url}`,
    playing: !element.paused && !element.ended && element.readyState >= 2,
  }
}

/** Everything about a soundtrack that a report would carry, as one string to compare. */
function soundSignature(source: SoundSource): string {
  return `${source.playing ? 1 : 0}|${source.pictureSourceId ?? ''}|${plainSignature(source)}`
}

/** What the isolated world says to the bridge about one stream: whether to keep it. */
export type Tell = (sourceId: string, verdict: TriageVerdict) => void

/**
 * A player of this stream has been measured, and it is the largest one seen so far.
 *
 * A road of its own, and it was first written as a third argument of the verdict. That does not
 * work, and the stand says why: a verdict is only spoken when it changes, the first thing said
 * about an ordinary player is its promotion six seconds in, and a page that hands over everything
 * it has in the first second has by then written its whole session to disk under a width of
 * nothing. Measured — the row of tests/e2e/history.spec.ts came out at 0.
 *
 * Not a message per poll either, which is what riding the verdict was avoiding: only a width
 * larger than the one already reported is news, and a player has one largest size. A video opened
 * full screen and put back into the corner says it twice, and that is the whole of it.
 */
export type Measured = (sourceId: string, widthPx: number) => void

/** A title that belongs to one media source rather than to the page around it. */
export type MediaTold = (description: { sourceId: string; title: string }) => void

/** What one element has to say about the file it is playing. */
interface Speaker {
  source: PlainSource
  verdict: TriageVerdict
  playedSeconds: number
  /** Width of this element on the screen, CSS pixels: see Measured. */
  widthPx: number
}

/** How much a verdict is worth when two elements playing one file disagree. */
const STANDING: Record<TriageVerdict, number> = { reject: 0, hold: 1, promote: 2 }

/**
 * What decides which element speaks for a file. The width is deliberately not part of it: a
 * thumbnail nobody started must not take the floor from the player being watched for being wide.
 */
type Standing = Pick<Speaker, 'verdict' | 'playedSeconds'>

/**
 * Whether this element should speak for the file instead of the one that holds the floor.
 *
 * A page shows the same file in more than one place as a matter of course — an example above the
 * one being read, a carousel slide scrolled away, a thumbnail beside the player — and the account
 * of the file used to be taken from whichever the walk of the page reached first. Measured on
 * https://www.w3schools.com/html/html5_video.asp, which shows mov_bbb.mp4 twice: start the lower
 * of the two and the idle one above it answers for the file, so nothing is ever promoted; put the
 * idle copy off the screen and the file is refused outright while it is being watched.
 *
 * So the strongest verdict wins, and the longest watched of equals. The file is one piece of
 * material and either something on the page earned it or nothing did — an element that cannot be
 * measured says nothing about one that can.
 */
function outranks(challenger: Standing, holder: Standing): boolean {
  const gap = STANDING[challenger.verdict] - STANDING[holder.verdict]
  return gap !== 0 ? gap > 0 : challenger.playedSeconds > holder.playedSeconds
}

/**
 * The hook has opened a MediaSource and named the address it handed the page for it.
 *
 * A stream with no address is not remembered: it is tied to nothing, and nothing here can find
 * the element playing it. It is not refused either, for the same reason — the watcher never hears
 * of it (see the unclaimed streams in startWatching). The hook only reports one for a MediaSource
 * of a realm it did not wrap; a MediaSource inside a worker has no address of its own and comes
 * in through registerWorkerSource instead, where it is remembered and can therefore be refused.
 */
export function registerSource(sourceId: string, objectUrl: string): void {
  if (!objectUrl) return
  sourcesByUrl.set(objectUrl, sourceId)
  announced.add(sourceId)
}

/**
 * The hook has opened a MediaSource inside a worker — twitch, live and VOD.
 *
 * There is no address to remember: what the page is given is a MediaSourceHandle, and on the
 * element `currentSrc` stays empty. The stream is remembered all the same, because a stream that
 * is known can be refused, and one that is not would be recorded with no verdict ever spoken
 * about it. The element playing it, if there is one, arrives separately through bindSource.
 */
export function registerWorkerSource(sourceId: string): void {
  announced.add(sourceId)
}

/**
 * The main world says which stream an element is playing.
 *
 * Only for streams out of a worker: the two worlds share the DOM and nothing else, so the hook
 * cannot hand this side a stream identifier by any other route than an event on the element
 * itself (SOURCE_EVENT in the protocol).
 *
 * An empty identifier is the other half of the message: the element is playing a handle and the
 * hook cannot say whose — its worker was never wrapped. Nothing of that stream will ever be
 * recorded, and after UNNAMED_POLLS the page is declared unrecordable rather than left looking
 * empty.
 */
export function bindSource(element: object, sourceId: string): void {
  if (!sourceId) {
    if (!boundSources.has(element)) unnamed.set(element, 0)
    return
  }

  boundSources.set(element, sourceId)
  announced.add(sourceId)
  unnamed.delete(element)
}

/**
 * The stream whose address is assigned to the element. The relationship is one-way: the MAIN
 * world hook knows only the createObjectURL address, while only this context can see which
 * <video> received it.
 */
function sourceIdOf(element: HTMLMediaElement): string | null {
  return (
    boundSources.get(element) ??
    sourcesByUrl.get(element.currentSrc) ??
    sourcesByUrl.get(element.src) ??
    null
  )
}

const MEDIA_CONTROL_WORDS =
  /mute|unmute|sound|volume|audio|play|pause|fullscreen|pip|seek|scrub|звук|громк|плеер|воспроизв|пауз|экран/i

const PAGE_LANDMARKS = new Set(['body', 'html', 'main', 'header', 'footer', 'nav'])

/**
 * Whether a `<video>` without native `controls` sits inside a custom player overlay rather than a
 * silent decorative banner. Checks only bounded ancestors whose layout box wraps the player, and
 * requires media-specific controls (sliders/scrubbers, toggle buttons, or media-labelled buttons)
 * so marketing hero sections with CTA buttons stay rejected.
 */
function hasCustomControls(
  element: HTMLMediaElement,
  rect: { width: number; height: number },
): boolean {
  const ownLabel = (element.getAttribute?.('aria-label') ?? element.ariaLabel ?? '').trim()
  if (ownLabel) return true
  if (!(rect.width > 0 && rect.height > 0)) return false

  let current = element.parentElement as Element | null
  for (let depth = 0; current && depth < 4; depth++, current = current.parentElement) {
    const tag = current.localName ?? ''
    if (PAGE_LANDMARKS.has(tag)) break

    const box = current.getBoundingClientRect?.()
    if (box && (box.width > rect.width * 1.6 || box.height > rect.height * 1.6)) continue
    if (typeof current.querySelectorAll !== 'function') continue

    const candidates = current.querySelectorAll(
      '[role="slider"],input[type="range"],[role="progressbar"],button,[role="button"]',
    )
    let checked = 0
    for (const control of candidates) {
      if (++checked > 24) break
      const controlTag = control.localName ?? ''
      const role = control.getAttribute?.('role') ?? ''
      if (role === 'slider' || role === 'progressbar' || controlTag === 'input') return true
      if (control.getAttribute?.('aria-pressed') !== null && control.getAttribute?.('aria-pressed') !== undefined) {
        return true
      }
      const label = `${control.getAttribute?.('aria-label') ?? ''} ${control.getAttribute?.('title') ?? ''}`
      if (MEDIA_CONTROL_WORDS.test(label)) return true
    }
  }
  return false
}

function signalsOf(state: Watched, soundApart: boolean): VideoSignals {
  const element = state.element
  const rect = element.getBoundingClientRect()
  const onScreen =
    rect.width > 0 &&
    rect.height > 0 &&
    rect.bottom > 0 &&
    rect.right > 0 &&
    rect.top < innerHeight &&
    rect.left < innerWidth
  const muted = element.muted || element.volume === 0

  return {
    widthPx: Math.round(rect.width),
    muted,
    loop: element.loop,
    controls: element.controls,
    ...(muted && element.loop && !element.controls && hasCustomControls(element, rect)
      ? { customControls: true }
      : {}),
    visible: onScreen && document.visibilityState === 'visible',
    playing: !element.paused && !element.ended && element.readyState >= 2,
    playedSeconds: state.playedSeconds,
    // This page's sound is playing in another element, so this element is not truly silent; the
    // page split picture and sound across two elements. This is the only signal not about the
    // element itself; VideoSignals.soundApart explains why it is needed.
    soundApart,
    // The page attached a CDM to this element, so whatever it plays next should not be recorded.
    // This rejection applies to the element, not the page. Page-wide refusal comes from encryption
    // found in the material itself; see onEncrypted below and src/core/container.ts.
    hasDrm: element.mediaKeys != null,
  }
}

/**
 * Every open shadow root reachable from this one, the roots nested inside them included.
 *
 * A query stops at the boundary of a shadow tree, and players do live behind one: tv.apple.com
 * plays a 1265x712 element inside an open shadow root, and `document.querySelectorAll('video')`
 * finds nothing at all on that page. So the trees are gathered first and each is asked in turn.
 *
 * Every element has to be looked at, because no selector matches "a host of a shadow tree", and
 * this is also the only way to notice one: attachShadow changes nothing in the document and fires
 * no mutation, so a tree hung on an element that was there all along shows up on a poll and
 * nowhere else. That is what keeps this out of the mutation path — a walk of the whole page twice
 * a second costs a fraction of a millisecond, the same walk on every mutation of a busy page
 * would not.
 *
 * A closed shadow root cannot be entered: `element.shadowRoot` is null on its host and the browser
 * offers nothing else to ask. Whatever plays inside is never measured — and a stream nobody can
 * measure is refused rather than quietly recorded, which is settled in startWatching.
 */
function reachRoots(root: ParentNode, found: ShadowRoot[]): void {
  for (const element of root.querySelectorAll('*')) {
    const shadow = element.shadowRoot
    if (!shadow) continue
    found.push(shadow)
    reachRoots(shadow, found)
  }
}

export function startWatching(
  onVerdict: Tell,
  /** Said once, when this page holds a stream no verdict can ever be spoken about. */
  onUnreachable: () => void = () => {},
  /**
   * Said once, when a media element of this page reports that what it is being fed is encrypted.
   *
   * The `encrypted` event is the stream speaking for itself: the browser fires it on finding
   * protection headers in the material, and no probing of key systems, refused or granted, can
   * bring it about. That is the whole difference from what this used to watch for — a page was
   * measured asking about sixteen key systems over a video that was in the clear, and lost its
   * entire recording for asking.
   *
   * It is a second line and not the first: the registry reads the same protection out of the
   * boxes it parses anyway (src/core/container.ts). This catches what never reaches the parser —
   * a stream in a container it does not read, or one whose bytes travel a road of their own.
   */
  onEncrypted: () => void = () => {},
  /**
   * A media element of this page is playing an ordinary file, and here is everything the page
   * knows about it: where it is, how long it is, and how much of it the browser holds.
   *
   * Said whenever any of the three changes and silent while none does. Nothing of the material
   * travels with it — there is none to travel: the browser fetched the file itself and the
   * extension never saw a byte. What is done with the address afterwards is the registry's
   * business (src/bridge/session-store.ts), and it does nothing at all until triage has promoted
   * the source: ten of the eighteen measured pages that deliver a plain file hold nothing but
   * muted looping previews, and a fetch for each of those would be the whole cost of recording
   * paid for material nobody would ever save.
   */
  onPlain: (source: PlainSource) => void = () => {},
  /**
   * An `<audio>` of this page is playing a soundtrack of its own.
   *
   * Said on the same terms as onPlain — when what the element knows changes, never while it does
   * not — and it is never a recording. Triage is not asked about it and cannot be: an `<audio>`
   * has no width on the screen, which is the first thing the filter weighs. What a soundtrack can
   * be is the sound of a picture on the same page that has none of its own, and that pairing is
   * the registry's business.
   */
  onSound: (source: SoundSource) => void = () => {},
  /**
   * A player of one of the streams has been measured, and it is the largest one so far.
   *
   * A large player is a signal that a recording is worth keeping, and triage is the only
   * thing on the page that measures one — it weighs the width and throws the number away. This
   * carries it out. Last of the callbacks and defaulted, so that a caller with no use for the
   * signal goes on looking exactly as it did.
   */
  onPlayer: Measured = () => {},
  /** Source-scoped presentation, sent once when a visible playing video can be named safely. */
  onMedia: MediaTold = () => {},
): void {
  /**
   * The live detection settings.
   *
   * The watcher runs in the isolated world, which has chrome.storage of its own, so it holds its
   * copy directly instead of hearing it from the bridge: one less message, and one less thing to
   * get wrong about who is allowed to say it.
   *
   * Built here rather than beside the module's other constants: a copy made while the module is
   * loading is made in every context that imports it, and one of them is a test in happy-dom with
   * no extension around it. `watchSettings` answers a missing `chrome` with the defaults, so this
   * is belt and braces — but the belt costs one line and the failure it prevents is a whole file
   * that cannot be imported.
   *
   * A preset changed while a video is playing applies to the next poll, and that is deliberate:
   * the user who tightens the filter over a page full of banners expects those banners to stop
   * being recorded now, and the one who loosens it expects the player they are watching to be
   * picked up without a reload. Material already promoted is not demoted by a later setting.
   */
  const detection = liveSettings()

  /** Whether the page has already been declared unrecordable. */
  let saidUnreachable = false
  /** Address at which this frame was last declared protected; resets if an SPA navigates on. */
  let encryptedAtHref: string | null = null
  const currentHref = (): string =>
    typeof location === 'object' && location !== null ? String(location.href ?? '') : ''
  /** Soundtrack source → the one ordinary picture it was heard beside. Kept across a pause. */
  const soundPictures = new Map<string, string>()
  /** Pictures known to have played with a separate soundtrack; the source-scoped triage signal. */
  const picturesWithSound = new Set<string>()
  /** Sources already named, and bounded retries for a caption that is still being rendered. */
  const mediaTold = new Map<string, string>()
  const mediaAttempts = new Map<string, number>()
  let mediaPoll = 0

  /** Shadow roots already under observation: a weak set, so a detached tree can still be freed. */
  const observed = new WeakSet<ShadowRoot>()

  /** Puts one element under watch; one already watched keeps the time it has played. */
  const take = (video: HTMLMediaElement) => {
    if (watched.has(video)) return
    watched.set(video, { element: video, playedSeconds: 0, lastTick: performance.now() })

    // Hung on the element rather than on the document, because the event does not cross the wall
    // of a shadow tree: it is not composed, and a listener at the document would never hear the
    // player of tv.apple.com. Every element this watcher can reach is reached here, and one it
    // cannot reach is one whose stream is refused anyway (see the unclaimed streams below).
    video.addEventListener('encrypted', () => {
      const href = currentHref()
      if (encryptedAtHref === href) return
      encryptedAtHref = href
      onEncrypted()
    })
  }

  // `<audio>` as well as `<video>`, and the two are not treated alike past this point: an audio
  // element is never judged, never a session and never a saved file of its own. It is watched
  // because a page that plays its sound apart from its picture cannot be understood from
  // the picture alone — the element beside it is the evidence that the silence is not silence.
  const takeTree = (root: ParentNode) => {
    for (const element of root.querySelectorAll('video,audio')) take(element as HTMLMediaElement)
  }

  /** The whole page: the document and every open shadow tree in it, however deep. */
  const discover = () => {
    const roots: ShadowRoot[] = []
    reachRoots(document, roots)

    for (const root of roots) {
      if (!observed.has(root)) {
        observed.add(root)
        // A mutation inside a shadow tree does not reach an observer of the document: the tree is
        // a root of its own and has to be watched as one. One observer serves all of them.
        observer.observe(root, { childList: true, subtree: true })
      }
      takeTree(root)
    }

    takeTree(document)
  }

  // Players insert <video> at any time: after a preview click, when advancing, or when changing
  // layout. Polling would find it half a cycle later. Inspect only added nodes instead of scanning
  // the whole page for every mutation; busy pages mutate in batches dozens of times per second,
  // and recording must not impose a full scan for each batch.
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue
        if (node.localName === 'video' || node.localName === 'audio') {
          take(node as HTMLMediaElement)
        }
        takeTree(node)
      }
    }
  })

  /** Says a verdict to the bridge unless the bridge has heard that one already. */
  const tell = (sourceId: string, verdict: TriageVerdict) => {
    // The bridge assumes a stream is held until told otherwise, so the first `hold` is not news.
    if ((told.get(sourceId) ?? 'hold') === verdict) return
    told.set(sourceId, verdict)
    onVerdict(sourceId, verdict)
  }

  /** The element playing this stream, as it was measured this poll. See Measured. */
  const measure = (sourceId: string, widthPx: number) => {
    if (!(widthPx > (toldWidth.get(sourceId) ?? 0))) return
    toldWidth.set(sourceId, widthPx)
    onPlayer(sourceId, widthPx)
  }

  const tick = () => {
    mediaPoll++
    discover()
    const now = performance.now()
    /** Streams an element of the page is playing right now: everything else is out of reach. */
    const claimed = new Set<string>()
    /** For each ordinary file, the element that speaks for it this poll; see outranks. */
    const speaking = new Map<string, Speaker>()

    // The soundtracks first, because the pictures are read differently in their presence: an
    // `<audio>` playing beside a silent looping `<video>` is what tells the filter that the
    // silence is not silence but a page keeping its sound in another element.
    //
    // An `<audio>` is never judged and never claims a stream. One playing a MediaSource is left
    // exactly where it was before this loop existed — unclaimed, and refused for it below —
    // because triage weighs an element by its width on the screen and this kind has none.
    const sounds = new Map<string, SoundSource>()

    for (const [element] of watched) {
      if (element.localName !== 'audio') continue
      if (!element.isConnected) {
        watched.delete(element)
        continue
      }

      const sound = soundSourceOf(element)
      if (!sound) continue

      // One track on two elements is one track, and the one that is playing speaks for it.
      const standing = sounds.get(sound.sourceId)
      if (!standing || (sound.playing && !standing.playing)) sounds.set(sound.sourceId, sound)
    }

    const playingSounds = [...sounds.values()].filter((sound) => sound.playing)
    const playingPictures = new Set<string>()
    const measurements = new Map<
      HTMLMediaElement,
      { plain: PlainSource | null; signals: VideoSignals }
    >()
    for (const [element, state] of watched) {
      if (element.localName === 'audio' || !element.isConnected) continue
      const picture = plainSourceOf(element)
      const signals = signalsOf(state, false)
      measurements.set(element, { plain: picture, signals })
      if (picture && signals.playing && signals.visible) playingPictures.add(picture.sourceId)
    }

    // The DOM supplies no explicit relationship between separate <video> and <audio> elements.
    // Bind only when the page leaves exactly one possible pair. A feed with a previous item still
    // attached must never lend the new item's sound to it.
    if (playingSounds.length === 1 && playingPictures.size === 1) {
      const pictureSourceId = [...playingPictures][0]!
      soundPictures.set(playingSounds[0]!.sourceId, pictureSourceId)
      picturesWithSound.add(pictureSourceId)
    }

    const activeMedia = new Map<
      string,
      { element: HTMLMediaElement; playedSeconds: number }
    >()
    for (const [element, measured] of measurements) {
      if (!measured.signals.playing || !measured.signals.visible) continue
      const sourceId = sourceIdOf(element) ?? measured.plain?.sourceId
      if (!sourceId) continue
      const standing = activeMedia.get(sourceId)
      if (!standing || measured.signals.playedSeconds > standing.playedSeconds) {
        activeMedia.set(sourceId, { element, playedSeconds: measured.signals.playedSeconds })
      }
    }
    const mediaSessionTitle =
      activeMedia.size === 1 && typeof navigator === 'object' && navigator !== null
        ? ((navigator as { mediaSession?: { metadata?: { title?: string } | null } }).mediaSession
            ?.metadata?.title ?? '')
        : ''
    for (const [sourceId, media] of activeMedia) {
      const attempts = mediaAttempts.get(sourceId) ?? 0
      if (attempts >= 6 && mediaPoll % MEDIA_TITLE_RETRY_POLLS !== 0) continue

      const title = mediaTitleOf(media.element, mediaSessionTitle)
      mediaAttempts.set(sourceId, title ? 6 : Math.min(6, attempts + 1))
      if (!title || mediaTold.get(sourceId) === title) continue
      mediaTold.set(sourceId, title)
      onMedia({ sourceId, title })
    }

    for (const [sourceId, sound] of sounds) {
      const report: SoundSource = {
        ...sound,
        pictureSourceId: soundPictures.get(sourceId),
      }
      const signature = soundSignature(report)
      if (soundTold.get(sourceId) === signature) continue
      soundTold.set(sourceId, signature)
      onSound(report)
    }

    for (const [element, state] of watched) {
      if (element.localName === 'audio') continue
      // A removed element would otherwise remain live because this map retains it and the watcher
      // has no other cleanup path.
      if (!element.isConnected) {
        watched.delete(element)
        continue
      }

      const elapsed = (now - state.lastTick) / 1000
      state.lastTick = now

      const measured = measurements.get(element)!
      const plain = measured.plain
      const sourceId = sourceIdOf(element)
      const currentId = sourceId ?? plain?.sourceId
      const href = currentHref()
      if (
        currentId &&
        state.lastSourceId &&
        currentId !== state.lastSourceId &&
        state.lastHref !== undefined &&
        href !== state.lastHref
      ) {
        state.playedSeconds = 0
      }
      if (currentId) {
        state.lastSourceId = currentId
        state.lastHref = href
      }

      const signals = {
        ...measured.signals,
        playedSeconds: state.playedSeconds,
        soundApart: plain ? picturesWithSound.has(plain.sourceId) : false,
      }
      // Time since the previous poll has already played, so include it in this verdict. Adding it
      // afterward would cross the threshold one poll late. A pause, hidden tab, or off-screen
      // element stops the counter without resetting accumulated time.
      if (signals.playing && signals.visible) {
        state.playedSeconds += elapsed
        signals.playedSeconds = state.playedSeconds
      }

      if (sourceId) {
        claimed.add(sourceId)
        measure(sourceId, signals.widthPx)
        tell(sourceId, triage(signals, detection.get().detection))
        continue
      }

      // No stream of a MediaSource behind this element. Either it is playing an ordinary file —
      // the common case off the video platforms — or the address from createObjectURL has not
      // reached this world yet, in which case there is nobody to say a verdict to and it will be
      // said as soon as there is.
      if (!plain) continue

      // One file is one piece of material however many elements the page hangs it on, and the
      // fetch that reads it must not be made twice — so the elements playing it are gathered and
      // answered for once, below, by the best account any of them can give. Claimed here, or the
      // loop after this one would refuse a file that is playing.
      claimed.add(plain.sourceId)
      announced.add(plain.sourceId)

      const verdict = triage(signals, detection.get().detection)
      const standing = speaking.get(plain.sourceId)
      if (!standing || outranks({ verdict, playedSeconds: state.playedSeconds }, standing)) {
        speaking.set(plain.sourceId, {
          source: plain,
          verdict,
          playedSeconds: state.playedSeconds,
          // The width of the element that speaks for the file, and not of the widest copy of it
          // on the page: the two are one account of one file, and half an account of each would
          // describe an element nobody watched.
          widthPx: signals.widthPx,
        })
      }
    }

    for (const [sourceId, best] of speaking) {
      // The source before the verdict about it, always: the two are one thing said in two
      // messages, and a rejection that arrives first is a rejection of something the other side
      // has never heard of.
      const signature = plainSignature(best.source)
      if (plainTold.get(sourceId) !== signature) {
        plainTold.set(sourceId, signature)
        onPlain(best.source)
      }

      measure(sourceId, best.widthPx)
      tell(sourceId, best.verdict)
    }

    // A stream no element of the page is playing. The address from createObjectURL was announced,
    // so an element carrying it exists somewhere — behind a closed shadow root, on an <audio>, in
    // a document this watcher is not in, or simply not attached yet. None of them can be
    // measured, and the bridge keeps whatever it is not told to drop: silence here would mean
    // recording a stream that triage never judged. That is exactly how 149.6 MB of a page that
    // had reported DRM four times came to be offered for saving.
    //
    // A refusal costs nothing when the element does turn up. What was collected under an
    // unconfirmed rejection waits out of sight and comes back whole the moment the verdict turns
    // — see Probation in the session store.
    for (const sourceId of announced) {
      // Nothing was measured and nothing is claimed, so nothing is said about the size of a
      // player: a width invented here would be a signal of value read off an element the watcher
      // cannot even see.
      if (!claimed.has(sourceId)) tell(sourceId, 'reject')
    }

    // An element playing a stream out of a worker that nothing could name. There is no stream
    // identifier to refuse and nothing to record: the worker was never wrapped, so not one byte
    // of it was ever copied. What is left is to say so — an honest refusal beats a popup that
    // shows nothing and looks broken.
    for (const [element, polls] of unnamed) {
      if (!(element as { isConnected?: boolean }).isConnected) {
        unnamed.delete(element)
        continue
      }
      if (polls + 1 < UNNAMED_POLLS) {
        unnamed.set(element, polls + 1)
        continue
      }

      unnamed.delete(element)
      if (saidUnreachable) continue
      saidUnreachable = true
      onUnreachable()
    }
  }

  tick()
  setInterval(tick, POLL_INTERVAL_MS)
  observer.observe(document.documentElement, { childList: true, subtree: true })
}
