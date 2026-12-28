export interface DeviceChoice {
  /** '' means the browser default, 'none' means off. */
  camera: string;
  mic: string;
}

const id = (v: string) => (v ? { deviceId: { exact: v } } : {});

export const cameraConstraints = (v: string): MediaTrackConstraints => ({
  ...id(v),
  width: { ideal: 1280 },
  height: { ideal: 720 },
  frameRate: { ideal: 30 },
});

export const micConstraints = (v: string): MediaTrackConstraints => ({
  ...id(v),
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
});

export async function openTrack(kind: 'camera' | 'mic', value: string): Promise<MediaStreamTrack> {
  const get = (v: string) =>
    navigator.mediaDevices.getUserMedia(
      kind === 'camera' ? { video: cameraConstraints(v) } : { audio: micConstraints(v) },
    );
  let stream: MediaStream;
  try {
    stream = await get(value);
  } catch (err) {
    // A remembered device may be unplugged: fall back to the default one.
    if (value && err instanceof DOMException && ['OverconstrainedError', 'NotFoundError'].includes(err.name))
      stream = await get('');
    else throw err;
  }
  return stream.getTracks()[0];
}

export function explainError(kind: 'camera' | 'mic', err: unknown): string {
  const label = kind === 'camera' ? 'camera' : 'microphone';
  const name = err instanceof DOMException ? err.name : '';
  if (name === 'NotAllowedError')
    return `Access to your ${label} is blocked. Allow it from the icon beside the address bar. On a Mac, also check System Settings → Privacy & Security.`;
  if (name === 'NotFoundError') return `No ${label} was found.`;
  if (name === 'NotReadableError') return `Your ${label} is in use by another app. Close that app and try again.`;
  return `Your ${label} could not be started.`;
}

/** Calls back with a 0..1 level until stopped. */
export function meterMic(track: MediaStreamTrack, onLevel: (level: number) => void): () => void {
  const ctx = new AudioContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  ctx.createMediaStreamSource(new MediaStream([track])).connect(analyser);
  const data = new Float32Array(analyser.fftSize);
  const timer = setInterval(() => {
    analyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (const v of data) sum += v * v;
    const db = 20 * Math.log10(Math.sqrt(sum / data.length) || 1e-6);
    onLevel(Math.min(1, Math.max(0, (db + 60) / 55)));
  }, 60);
  return () => {
    clearInterval(timer);
    void ctx.close();
  };
}
