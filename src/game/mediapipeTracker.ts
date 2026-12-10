import {
  FilesetResolver,
  HandLandmarker,
  NormalizedLandmark,
  PoseLandmarker,
} from '@mediapipe/tasks-vision';
import { HandGestureState } from './types';

interface Landmark3D {
  x: number;
  y: number;
  z: number;
}

interface RecoilSample {
  t: number;
  /** pixel-space (aspect-correct) y values */
  wristY: number;
  tipY: number;
  palm: number;
  /** index pointing pitch in radians (+ = barrel pointing up), from 3D world landmarks */
  pitch: number;
}

interface AimSample {
  t: number;
  x: number;
  y: number;
}

// Put hand_landmarker.task in /public/mediapipe/ if you want fully offline / faster mobile loading.
// If the local file is missing, the Google-hosted model is used automatically.
const HAND_MODEL_URLS = [
  '/mediapipe/hand_landmarker.task',
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
];
const POSE_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

function dist3D(a: Landmark3D, b: Landmark3D): number {
  return Math.hypot(a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0));
}

function angle3D(a: Landmark3D, b: Landmark3D, c: Landmark3D): number {
  const v1x = a.x - b.x;
  const v1y = a.y - b.y;
  const v1z = (a.z ?? 0) - (b.z ?? 0);
  const v2x = c.x - b.x;
  const v2y = c.y - b.y;
  const v2z = (c.z ?? 0) - (b.z ?? 0);
  const len1 = Math.hypot(v1x, v1y, v1z) || 1e-5;
  const len2 = Math.hypot(v2x, v2y, v2z) || 1e-5;
  const dot = (v1x * v2x + v1y * v2y + v1z * v2z) / (len1 * len2);
  return Math.acos(clamp(dot, -1, 1));
}

interface FingerMetrics {
  /** distance(tip, wrist) / distance(mcp, wrist): ~1.7-2.0 straight, ~0.8-1.35 curled */
  reach: number;
  /** angle at PIP joint: ~PI straight, ~1.0-1.9 curled */
  pipAngle: number;
}

export class MediaPipeGestureTracker {
  private vision: Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>> | null = null;
  private handLandmarker: HandLandmarker | null = null;
  private poseLandmarker: PoseLandmarker | null = null;
  private handDelegate: 'GPU' | 'CPU' = 'GPU';
  private ready = false;
  private loading = false;
  private poseLoading = false;
  private switchingToCpu = false;
  private error: string | null = null;

  private lastVideoTime = -1;
  private lastHandTs = 0;
  private lastPoseTs = 0;
  private lastPoseTime = 0;
  private detectErrors = 0;

  // Hysteresis & smoothing state
  private gunPoseStreak = 0;
  private gunLostStreak = 0;
  private gunLocked = false;
  private handLostStreak = 0;

  private smoothHandX = 0.56;
  private smoothHandY = 0.68;
  private smoothAimX = 0.5;
  private smoothAimY = 0.46;
  private smoothRoll = 0;
  private smoothScale = 0.22;

  private aimHistory: Array<{ x: number; y: number }> = [];
  private aimTrail: AimSample[] = [];
  private recoilBuffer: RecoilSample[] = [];
  private lastRecoilFireMs = 0;
  private cachedFeet: Array<{ x: number; y: number }> = [];
  private lastResult: HandGestureState | null = null;
  /** Human-readable live detection values (shown by the ?debug=1 overlay) */
  public debugText = 'tracker: loading';

  public async init(): Promise<void> {
    if (this.ready || this.loading) return;
    this.loading = true;
    this.error = null;

    try {
      this.vision = await FilesetResolver.forVisionTasks('/mediapipe/wasm');

      // Try GPU first, then CPU (many phones fail on GPU delegate)
      let created = false;
      let lastErr: unknown = null;
      for (const delegate of ['GPU', 'CPU'] as const) {
        for (const url of HAND_MODEL_URLS) {
          try {
            this.handLandmarker = await this.createHandLandmarker(url, delegate);
            this.handDelegate = delegate;
            created = true;
            break;
          } catch (e) {
            lastErr = e;
          }
        }
        if (created) break;
      }
      if (!created || !this.handLandmarker) {
        throw lastErr instanceof Error
          ? lastErr
          : new Error('Unable to load hand tracking model');
      }

      this.ready = true;
    } catch (err) {
      this.error =
        err instanceof Error
          ? err.message
          : 'Unable to initialize MediaPipe hand tracking';
    } finally {
      this.loading = false;
    }
  }

  private async createHandLandmarker(
    modelUrl: string,
    delegate: 'GPU' | 'CPU',
  ): Promise<HandLandmarker> {
    return HandLandmarker.createFromOptions(this.vision!, {
      baseOptions: { modelAssetPath: modelUrl, delegate },
      runningMode: 'VIDEO',
      numHands: 1,
      // Lower thresholds = hand is picked up much more easily on phone cameras
      minHandDetectionConfidence: 0.3,
      minHandPresenceConfidence: 0.3,
      minTrackingConfidence: 0.3,
    });
  }

  /** Pose (feet) is only needed when looking down, so load it lazily to keep phones fast. */
  private ensurePose(): void {
    if (this.poseLandmarker || this.poseLoading || !this.vision) return;
    this.poseLoading = true;
    const make = (delegate: 'GPU' | 'CPU') =>
      PoseLandmarker.createFromOptions(this.vision!, {
        baseOptions: { modelAssetPath: POSE_MODEL_URL, delegate },
        runningMode: 'VIDEO',
        numPoses: 1,
        minPoseDetectionConfidence: 0.45,
        minPosePresenceConfidence: 0.45,
      });
    make('GPU')
      .catch(() => make('CPU'))
      .then((pose: PoseLandmarker) => {
        this.poseLandmarker = pose;
      })
      .catch(() => {})
      .finally(() => {
        this.poseLoading = false;
      });
  }

  private async fallbackToCpu(): Promise<void> {
    if (this.switchingToCpu || this.handDelegate === 'CPU' || !this.vision) return;
    this.switchingToCpu = true;
    try {
      const old = this.handLandmarker;
      this.handLandmarker = null;
      old?.close();
      for (const url of HAND_MODEL_URLS) {
        try {
          this.handLandmarker = await this.createHandLandmarker(url, 'CPU');
          this.handDelegate = 'CPU';
          this.detectErrors = 0;
          break;
        } catch {
          // try next url
        }
      }
    } finally {
      this.switchingToCpu = false;
    }
  }

  public isReady(): boolean {
    return this.ready;
  }

  public getError(): string | null {
    return this.error;
  }

  /**
   * Convert a normalized video landmark to normalized *screen* coordinates, taking into account
   * that the <video> is displayed with object-cover (cropped) and optionally mirrored.
   * This is the main reason the gun appeared in the wrong place on phones.
   */
  private toScreen(
    x: number,
    y: number,
    vw: number,
    vh: number,
    cw: number,
    ch: number,
    mirrored: boolean,
  ): { x: number; y: number } {
    const scale = Math.max(cw / vw, ch / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    let sx = (x * dw - (dw - cw) / 2) / cw;
    const sy = (y * dh - (dh - ch) / 2) / ch;
    if (mirrored) sx = 1 - sx;
    return { x: sx, y: sy };
  }

  private fingerMetrics(
    wrist: Landmark3D,
    mcp: Landmark3D,
    pip: Landmark3D,
    dip: Landmark3D,
    tip: Landmark3D,
  ): FingerMetrics {
    const base = Math.max(dist3D(mcp, wrist), 1e-4);
    return {
      reach: dist3D(tip, wrist) / base,
      pipAngle: Math.min(angle3D(mcp, pip, dip), angle3D(pip, dip, tip) + 0.35),
    };
  }

  public processVideoFrame(
    video: HTMLVideoElement,
    nowMs: number,
    options: { mirrored: boolean; checkFeet: boolean },
  ): HandGestureState {
    const emptyState: HandGestureState = {
      handDetected: false,
      isGunPose: false,
      confidence: 0,
      handScreenX: this.smoothHandX,
      handScreenY: this.smoothHandY,
      aimScreenX: this.smoothAimX,
      aimScreenY: this.smoothAimY,
      handRoll: this.smoothRoll,
      handScale: this.smoothScale,
      stability: 0.5,
      recoilEnergy: 0,
      recoilTriggered: false,
      feetScreenPoints: [],
    };

    if (
      !this.ready ||
      !this.handLandmarker ||
      video.readyState < 2 ||
      !video.videoWidth ||
      !video.videoHeight
    ) {
      return emptyState;
    }

    // Reuse last result if the camera hasn't produced a new frame (never double-fire recoil)
    if (video.currentTime === this.lastVideoTime && this.lastResult) {
      return {
        ...this.lastResult,
        recoilTriggered: false,
        feetScreenPoints: options.checkFeet ? this.cachedFeet : [],
      };
    }
    this.lastVideoTime = video.currentTime;

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const cw = video.clientWidth || vw;
    const ch = video.clientHeight || vh;

    // 1. Optional Pose foot detection (only when looking down, ~10Hz)
    if (options.checkFeet) {
      this.ensurePose();
      if (this.poseLandmarker && nowMs - this.lastPoseTime > 100) {
        this.lastPoseTime = nowMs;
        try {
          const ts = Math.max(nowMs, this.lastPoseTs + 1);
          this.lastPoseTs = ts;
          const poseRes = this.poseLandmarker.detectForVideo(video, ts);
          const pts: Array<{ x: number; y: number }> = [];
          if (poseRes.landmarks && poseRes.landmarks.length > 0) {
            const lm = poseRes.landmarks[0];
            for (const idx of [27, 28, 31, 32]) {
              const p = lm[idx];
              if (p && (p.visibility ?? 1) > 0.35 && p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1) {
                const s = this.toScreen(p.x, p.y, vw, vh, cw, ch, options.mirrored);
                pts.push({ x: clamp(s.x, 0, 1), y: clamp(s.y, 0, 1) });
              }
            }
          }
          this.cachedFeet = pts;
        } catch {
          // ignore transient pose errors
        }
      }
    } else {
      this.cachedFeet = [];
    }

    // 2. Hand landmark detection (timestamps must strictly increase)
    let handRes;
    try {
      const ts = Math.max(nowMs, this.lastHandTs + 1);
      this.lastHandTs = ts;
      handRes = this.handLandmarker.detectForVideo(video, ts);
      this.detectErrors = 0;
    } catch {
      this.detectErrors++;
      if (this.detectErrors >= 3) void this.fallbackToCpu();
      return this.lastResult
        ? { ...this.lastResult, recoilTriggered: false, feetScreenPoints: this.cachedFeet }
        : emptyState;
    }

    if (!handRes.landmarks || handRes.landmarks.length === 0) {
      this.gunPoseStreak = 0;
      this.handLostStreak++;
      this.debugText = `hand: NOT DETECTED  delegate:${this.handDelegate}  video:${video.videoWidth}x${video.videoHeight}`;
      // Keep the gun for a short moment if the hand flickers out (common on phones)
      if (this.handLostStreak > 10) {
        this.gunLocked = false;
        this.gunLostStreak = 0;
        this.recoilBuffer = [];
        this.aimTrail = [];
      }
      const res: HandGestureState = {
        ...emptyState,
        isGunPose: this.gunLocked,
        handDetected: false,
        feetScreenPoints: this.cachedFeet,
      };
      this.lastResult = res;
      return res;
    }
    this.handLostStreak = 0;

    const lm: NormalizedLandmark[] = handRes.landmarks[0];
    // Metric 3D world landmarks: independent of camera distance & foreshortening
    const wlm: Landmark3D[] =
      handRes.worldLandmarks && handRes.worldLandmarks.length > 0
        ? handRes.worldLandmarks[0]
        : lm;

    const wWrist = wlm[0];
    const wIdx = this.fingerMetrics(wWrist, wlm[5], wlm[6], wlm[7], wlm[8]);
    const wMid = this.fingerMetrics(wWrist, wlm[9], wlm[10], wlm[11], wlm[12]);
    const wRing = this.fingerMetrics(wWrist, wlm[13], wlm[14], wlm[15], wlm[16]);
    const wPinky = this.fingerMetrics(wWrist, wlm[17], wlm[18], wlm[19], wlm[20]);

    // Index finger straight / pointing forward
    const indexExtended = wIdx.reach > 1.4 && wIdx.pipAngle > 2.2;

    // Other fingers curled into the palm
    const isCurled = (m: FingerMetrics) => m.reach < 1.55 || m.pipAngle < 2.2;
    const curledCount =
      (isCurled(wMid) ? 1 : 0) + (isCurled(wRing) ? 1 : 0) + (isCurled(wPinky) ? 1 : 0);

    // Index must clearly lead the middle finger (also protects against open palm / fist)
    const indexLeadsMiddle = wIdx.reach > wMid.reach * 1.06;

    const rawGunDetected = indexExtended && curledCount >= 2 && indexLeadsMiddle;

    if (rawGunDetected) {
      this.gunPoseStreak++;
      this.gunLostStreak = 0;
      if (this.gunPoseStreak >= 2) this.gunLocked = true;
    } else {
      this.gunPoseStreak = 0;
      this.gunLostStreak++;
      // Longer release delay so the gun does not vanish while firing (recoil shakes the hand)
      if (this.gunLostStreak > 9) this.gunLocked = false;
    }

    this.debugText =
      `hand: YES  delegate:${this.handDelegate}\n` +
      `index reach:${wIdx.reach.toFixed(2)} ang:${wIdx.pipAngle.toFixed(2)} ext:${indexExtended ? 'Y' : 'N'}\n` +
      `mid:${wMid.reach.toFixed(2)}/${wMid.pipAngle.toFixed(2)} ring:${wRing.reach.toFixed(2)}/${wRing.pipAngle.toFixed(2)} pinky:${wPinky.reach.toFixed(2)}/${wPinky.pipAngle.toFixed(2)}\n` +
      `curled:${curledCount}/3 lead:${indexLeadsMiddle ? 'Y' : 'N'}  RAW:${rawGunDetected ? 'GUN' : 'no'}  LOCK:${this.gunLocked ? 'ON' : 'off'}`;

    // ---- Screen-space geometry (aspect-correct + cover-crop-correct) ----
    const wrist = lm[0];
    const indexMcp = lm[5];
    const indexTip = lm[8];
    const pinkyMcp = lm[17];
    const middleMcp = lm[9];

    const S = (p: NormalizedLandmark) => this.toScreen(p.x, p.y, vw, vh, cw, ch, options.mirrored);
    const sWrist = S(wrist);
    const sIdxMcp = S(indexMcp);
    const sTip = S(indexTip);

    // Pixel-space helper (no screen cropping) for rotation / scale / motion
    const px = (p: NormalizedLandmark) => ({ x: p.x * vw, y: p.y * vh });
    const pWrist = px(wrist);
    const pIdxMcp = px(indexMcp);
    const pTip = px(indexTip);
    const pPinkyMcp = px(pinkyMcp);
    const pMidMcp = px(middleMcp);

    // Stable palm size: wrist->middle knuckle OR knuckle width, whichever is larger (handles pointing at camera)
    const palmPx = Math.max(
      Math.hypot(pWrist.x - pMidMcp.x, pWrist.y - pMidMcp.y),
      Math.hypot(pIdxMcp.x - pPinkyMcp.x, pIdxMcp.y - pPinkyMcp.y),
      12,
    );
    const palmSizeScreen = palmPx / Math.max(vw, vh);

    // Grip: between wrist and index knuckle
    const gripX = sWrist.x * 0.42 + sIdxMcp.x * 0.58;
    const gripY = sWrist.y * 0.42 + sIdxMcp.y * 0.58;

    // Aim: from the fingertip, extended slightly along the finger direction
    const rawAimX = clamp(sTip.x + (sTip.x - sIdxMcp.x) * 0.35, 0.04, 0.96);
    const rawAimY = clamp(sTip.y + (sTip.y - sIdxMcp.y) * 0.35 - 0.03, 0.04, 0.96);

    const roll = Math.atan2(
      pIdxMcp.y - pPinkyMcp.y,
      (options.mirrored ? -1 : 1) * (pIdxMcp.x - pPinkyMcp.x),
    );

    // Smoothing (a little snappier than before so it feels responsive on phones)
    this.smoothHandX += (clamp(gripX, 0, 1) - this.smoothHandX) * 0.45;
    this.smoothHandY += (clamp(gripY, 0, 1) - this.smoothHandY) * 0.45;
    this.smoothAimX += (rawAimX - this.smoothAimX) * 0.4;
    this.smoothAimY += (rawAimY - this.smoothAimY) * 0.4;
    this.smoothRoll += (roll - this.smoothRoll) * 0.25;
    this.smoothScale += (palmSizeScreen - this.smoothScale) * 0.25;

    // Aim steadiness
    this.aimHistory.push({ x: rawAimX, y: rawAimY });
    if (this.aimHistory.length > 8) this.aimHistory.shift();
    let jitterSum = 0;
    for (let i = 1; i < this.aimHistory.length; i++) {
      jitterSum += Math.hypot(
        this.aimHistory[i].x - this.aimHistory[i - 1].x,
        this.aimHistory[i].y - this.aimHistory[i - 1].y,
      );
    }
    const avgJitter =
      this.aimHistory.length > 1 ? jitterSum / (this.aimHistory.length - 1) : 0;
    const stability = clamp(1 - avgJitter * 18, 0.25, 1);

    // Keep a short aim trail so a shot lands where you aimed BEFORE the recoil kick
    this.aimTrail.push({ t: nowMs, x: this.smoothAimX, y: this.smoothAimY });
    while (this.aimTrail.length > 0 && nowMs - this.aimTrail[0].t > 400) {
      this.aimTrail.shift();
    }

    // ---- Recoil detection ----
    // Pitch of the index finger from 3D world landmarks (+ = barrel pointing up)
    const ix = wlm[8].x - wlm[5].x;
    const iy = wlm[8].y - wlm[5].y;
    const iz = (wlm[8].z ?? 0) - (wlm[5].z ?? 0);
    const ilen = Math.hypot(ix, iy, iz) || 1e-4;
    const pitch = Math.asin(clamp(-iy / ilen, -1, 1));

    this.recoilBuffer.push({
      t: nowMs,
      wristY: pWrist.y,
      tipY: pTip.y,
      palm: palmPx,
      pitch,
    });
    while (this.recoilBuffer.length > 12) this.recoilBuffer.shift();

    let recoilEnergy = 0;
    let recoilTriggered = false;
    let firedAim: { x: number; y: number } | null = null;

    if (this.gunLocked && this.recoilBuffer.length >= 3) {
      const latest = this.recoilBuffer[this.recoilBuffer.length - 1];
      let bestKick = 0;

      for (let i = this.recoilBuffer.length - 2; i >= 0; i--) {
        const prev = this.recoilBuffer[i];
        const dt = (latest.t - prev.t) / 1000;
        if (dt < 0.04 || dt > 0.3) continue;

        // 1. Whole hand / fingertip kicks upward (screen y decreases)
        const tipLift = (prev.tipY - latest.tipY) / latest.palm;
        const wristLift = (prev.wristY - latest.wristY) / latest.palm;
        const lift = tipLift * 0.6 + wristLift * 0.4;
        const liftVel = lift / dt;

        // 2. Muzzle flip: barrel pitches upward (works even if the hand barely moves)
        const flip = latest.pitch - prev.pitch;
        const flipVel = flip / dt;

        let score = 0;
        if (lift > 0.22) score = Math.max(score, liftVel / 1.7);
        if (flip > 0.2) score = Math.max(score, flipVel / 3.2);
        bestKick = Math.max(bestKick, score);
      }

      recoilEnergy = Math.min(1, bestKick);

      if (bestKick >= 1.0 && nowMs - this.lastRecoilFireMs > 280) {
        recoilTriggered = true;
        this.lastRecoilFireMs = nowMs;
        this.recoilBuffer = [latest]; // avoid double fire while the hand comes back down

        // Use the aim from ~150ms ago (before the kick moved the fingertip upward)
        const target = nowMs - 150;
        let pick = this.aimTrail[0];
        for (const s of this.aimTrail) {
          if (s.t <= target) pick = s;
          else break;
        }
        if (pick) firedAim = { x: pick.x, y: pick.y };
      }
    }

    const result: HandGestureState = {
      handDetected: true,
      isGunPose: this.gunLocked,
      confidence: rawGunDetected ? 0.95 : 0.45,
      handScreenX: this.smoothHandX,
      handScreenY: this.smoothHandY,
      aimScreenX: firedAim ? firedAim.x : this.smoothAimX,
      aimScreenY: firedAim ? firedAim.y : this.smoothAimY,
      handRoll: this.smoothRoll,
      handScale: this.smoothScale,
      stability,
      recoilEnergy,
      recoilTriggered,
      feetScreenPoints: this.cachedFeet,
    };
    this.lastResult = result;
    return result;
  }

  public dispose() {
    this.handLandmarker?.close();
    this.poseLandmarker?.close();
    this.handLandmarker = null;
    this.poseLandmarker = null;
    this.ready = false;
  }
}
