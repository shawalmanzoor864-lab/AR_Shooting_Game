import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { CEILING_Y, FLOOR_Y, GUARDIAN_BOX_HALF_SIZE } from './types';

export interface ARGunRig {
  root: THREE.Group;
  gunPivot: THREE.Group;
  /** Animated slide group (blowback is applied on its local Z, rig forward = +Z) */
  slide: THREE.Object3D;
  /** Animated magazine group (reload drop is applied on its local Y) */
  magazine: THREE.Object3D;
  slideRestZ: number;
  magazineRestY: number;
  muzzleFlash: THREE.Group;
  muzzlePoint: THREE.Object3D;
  laserBeam: THREE.Mesh;
}

// ---------------------------------------------------------------------------
// Samurai Edge pistol (GLB served from /public/assets/models)
// ---------------------------------------------------------------------------
const GUN_MODEL_FILE = 'assets/models/samurai-edge.glb';

// Samurai Edge GLB: muzzle points toward -X, grip toward +X, up = +Y, ~0.229 m long, centred.
// Game rig convention: barrel points along +Z (Object3D.lookAt aims +Z at the aim point).
const GUN_FORWARD_OFFSET_Z = 0.05; // slides the gun forward so the grip sits near the hand anchor
const GUN_BORE_Y = 0.052;
const GUN_MUZZLE_Z = 0.114 + GUN_FORWARD_OFFSET_Z + 0.01;

const normName = (n: string) => n.toLowerCase().replace(/[^a-z0-9]/g, '');

export async function loadGunModel(maxAnisotropy: number): Promise<THREE.Object3D> {
  const base = (((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL) ?? '/');
  const gltf = await new GLTFLoader().loadAsync(`${base}${GUN_MODEL_FILE}`);
  gltf.scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.frustumCulled = false;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      const std = m as THREE.MeshStandardMaterial;
      for (const tex of [std.map, std.normalMap, std.metalnessMap, std.aoMap]) {
        if (tex) tex.anisotropy = maxAnisotropy;
      }
    }
  });
  return gltf.scene;
}

export interface HangingTargetRig {
  root: THREE.Group;
  boardGroup: THREE.Group;
  hitDisc: THREE.Mesh;
  stringMesh: THREE.Mesh;
  trolleyMesh: THREE.Mesh;
  decalGroup: THREE.Group;
  faceMaterial: THREE.MeshStandardMaterial;
}

export interface GuardianBoxRig {
  root: THREE.Group;
  borderMaterial: THREE.MeshBasicMaterial;
  gridMaterial: THREE.MeshBasicMaterial;
  pillarMaterial: THREE.MeshBasicMaterial;
}

export interface AimReticleRig {
  root: THREE.Group;
  outerRing: THREE.Mesh;
  innerDot: THREE.Mesh;
  ticksGroup: THREE.Group;
  outerMaterial: THREE.MeshBasicMaterial;
  innerMaterial: THREE.MeshBasicMaterial;
}

export const TARGET_BOARD_WIDTH = 0.78;
export const TARGET_BOARD_HEIGHT = 1.18;
export const TARGET_CHEST_OFFSET_Y = -0.105; // Local Y of the X-ring center on the board

export function createTargetFaceTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const w = 512;
  const h = 768;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;

  const cx = w / 2;

  // Off-white shooting range cardstock background
  ctx.fillStyle = '#F5F3EE';
  ctx.fillRect(0, 0, w, h);

  // Subtle paper/cardboard grain
  for (let i = 0; i < 2400; i++) {
    const x = Math.random() * w;
    const y = Math.random() * h;
    ctx.fillStyle = i % 2 === 0 ? 'rgba(0,0,0,0.022)' : 'rgba(255,255,255,0.03)';
    ctx.fillRect(x, y, 2, 2);
  }

  // Thin outer range sheet border
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.16)';
  ctx.lineWidth = 4;
  ctx.strokeRect(8, 8, w - 16, h - 16);

  // Draw bold black human silhouette (head, ears/jaw, neck, shoulders, torso)
  ctx.fillStyle = '#090B0E';
  ctx.beginPath();

  // Bottom left of torso
  ctx.moveTo(cx - 148, h - 42);
  // Left waist/arm taper up to shoulder
  ctx.bezierCurveTo(cx - 156, 520, cx - 178, 410, cx - 170, 295);
  // Left shoulder curve to neck
  ctx.bezierCurveTo(cx - 166, 250, cx - 122, 236, cx - 68, 224);
  // Left neck up to jaw
  ctx.bezierCurveTo(cx - 52, 214, cx - 48, 198, cx - 50, 180);
  // Left jaw & subtle ear notch
  ctx.bezierCurveTo(cx - 58, 168, cx - 64, 152, cx - 62, 134);
  ctx.lineTo(cx - 72, 126);
  ctx.lineTo(cx - 64, 114);
  // Left skull up to crown
  ctx.bezierCurveTo(cx - 76, 62, cx - 48, 28, cx, 28);
  // Right skull down to ear
  ctx.bezierCurveTo(cx + 48, 28, cx + 76, 62, cx + 64, 114);
  ctx.lineTo(cx + 72, 126);
  ctx.lineTo(cx + 62, 134);
  // Right jaw & neck
  ctx.bezierCurveTo(cx + 64, 152, cx + 58, 168, cx + 50, 180);
  ctx.bezierCurveTo(cx + 48, 198, cx + 52, 214, cx + 68, 224);
  // Right shoulder curve
  ctx.bezierCurveTo(cx + 122, 236, cx + 166, 250, cx + 170, 295);
  // Right arm/torso down to bottom right
  ctx.bezierCurveTo(cx + 178, 410, cx + 156, 520, cx + 148, h - 42);
  ctx.closePath();
  ctx.fill();

  // Helper to draw concentric stadium/pill-shaped scoring rings inside torso
  const drawStadiumRing = (halfW: number, halfH: number, centerY: number, lineWidth: number) => {
    const r = halfW;
    const straight = Math.max(0, halfH - r);
    ctx.beginPath();
    ctx.moveTo(cx - r, centerY - straight);
    ctx.arc(cx, centerY - straight, r, Math.PI, 0, false);
    ctx.lineTo(cx + r, centerY + straight);
    ctx.arc(cx, centerY + straight, r, 0, Math.PI, false);
    ctx.closePath();
    ctx.lineWidth = lineWidth;
    ctx.strokeStyle = '#F8FAFC';
    ctx.stroke();
  };

  // Chest center corresponds to local Y = -0.105m -> canvas Y = (0.5 - (-0.105 / 1.18)) * 768 ~= 452
  const chestY = 452;

  // Rings matching B-27 reference: 7, 8, 9, inner 10-halo, and X bullseye
  const ringSpecs = [
    { halfW: 138, halfH: 214, lw: 2.8 }, // Ring 7
    { halfW: 106, halfH: 164, lw: 2.6 }, // Ring 8
    { halfW: 74, halfH: 118, lw: 2.6 },  // Ring 9
    { halfW: 44, halfH: 72, lw: 2.2 },   // Outer X halo
    { halfW: 26, halfH: 44, lw: 2.6 },   // Inner X ring
  ];

  for (const spec of ringSpecs) {
    drawStadiumRing(spec.halfW, spec.halfH, chestY, spec.lw);
  }

  // White ring numbers (7, 8, 9 on top, bottom, left, right + bold X in center)
  ctx.fillStyle = '#F8FAFC';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '700 20px "Plus Jakarta Sans", sans-serif';

  const labels: Array<{ text: string; rx: number; ry: number }> = [
    { text: '7', rx: 0, ry: -194 },
    { text: '7', rx: 0, ry: 194 },
    { text: '7', rx: -122, ry: 0 },
    { text: '7', rx: 122, ry: 0 },
    { text: '8', rx: 0, ry: -146 },
    { text: '8', rx: 0, ry: 146 },
    { text: '8', rx: -90, ry: 0 },
    { text: '8', rx: 90, ry: 0 },
    { text: '9', rx: 0, ry: -98 },
    { text: '9', rx: 0, ry: 98 },
    { text: '9', rx: -59, ry: 0 },
    { text: '9', rx: 59, ry: 0 },
  ];

  for (const lbl of labels) {
    ctx.fillText(lbl.text, cx + lbl.rx, chestY + lbl.ry);
  }

  // Bold center X
  ctx.font = '700 32px "Plus Jakarta Sans", sans-serif';
  ctx.fillText('X', cx, chestY + 1);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;
  return texture;
}

export function createGuardianFloorTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;

  ctx.clearRect(0, 0, size, size);

  // Translucent safety floor fill
  ctx.fillStyle = 'rgba(34, 211, 238, 0.08)';
  ctx.fillRect(0, 0, size, size);

  // Diagonal hazard stripes near outer edge
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
  ctx.lineWidth = 3;
  const step = 64;
  for (let i = 0; i <= size; i += step) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i, size);
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(0, i);
    ctx.lineTo(size, i);
    ctx.stroke();
  }

  // Center foot stance marker
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, 54, 0, Math.PI * 2);
  ctx.stroke();

  // Outer crisp border
  ctx.strokeStyle = '#FFFFFF';
  ctx.lineWidth = 18;
  ctx.strokeRect(9, 9, size - 18, size - 18);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = maxAnisotropy;
  return texture;
}

export function createARGunModel(gunScene: THREE.Object3D): ARGunRig {
  const root = new THREE.Group();
  const gunPivot = new THREE.Group();
  root.add(gunPivot);

  // Each animated part gets a "holder" (moved in rig space: +Z = barrel direction) and an inner
  // "orient" group that rotates the GLB's native axes (muzzle toward -X) into the rig axes.
  const makePart = () => {
    const holder = new THREE.Group();
    const orient = new THREE.Group();
    orient.rotation.y = Math.PI / 2; // native -X (muzzle) -> rig +Z
    orient.position.z = GUN_FORWARD_OFFSET_Z;
    holder.add(orient);
    gunPivot.add(holder);
    return { holder, orient };
  };
  const bodyPart = makePart();
  const slidePart = makePart();
  const magPart = makePart();

  const source = gunScene.clone(true);
  for (const child of [...source.children]) {
    const key = normName(child.name);
    const mat = child instanceof THREE.Mesh
      ? ((Array.isArray(child.material) ? child.material[0] : child.material) as THREE.Material)
      : null;
    if (key === 'cylinderhigh002' || key === 'cylinderbhigh002') {
      slidePart.orient.add(child); // slide + top sights: blowback
    } else if (key === 'maghigh003' || mat?.name === 'Mag-black') {
      magPart.orient.add(child); // magazine: reload drop
    } else {
      bodyPart.orient.add(child); // frame, barrel, grips
    }
  }

  // Thin laser guide ray starting at the muzzle (scaled along Z by the game loop)
  const laserGeo = new THREE.CylinderGeometry(0.0014, 0.0014, 1, 6);
  laserGeo.translate(0, 0.5, 0);
  laserGeo.rotateX(Math.PI / 2); // +Y -> +Z
  const laserMat = new THREE.MeshBasicMaterial({
    color: 0x22d3ee,
    transparent: true,
    opacity: 0.32,
    depthWrite: false,
  });
  const laserBeam = new THREE.Mesh(laserGeo, laserMat);
  laserBeam.position.set(0, GUN_BORE_Y, GUN_MUZZLE_Z + 0.004);
  gunPivot.add(laserBeam);

  // Muzzle point & dynamic flash
  const muzzlePoint = new THREE.Object3D();
  muzzlePoint.position.set(0, GUN_BORE_Y, GUN_MUZZLE_Z);
  gunPivot.add(muzzlePoint);

  const muzzleFlash = new THREE.Group();
  muzzleFlash.position.copy(muzzlePoint.position);
  muzzleFlash.visible = false;
  const flashMat = new THREE.MeshBasicMaterial({
    color: 0xfbbf24,
    transparent: true,
    opacity: 0.9,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  for (let i = 0; i < 3; i++) {
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(0.14, 0.06), flashMat);
    plane.rotation.z = (i * Math.PI) / 3;
    muzzleFlash.add(plane);
  }
  muzzleFlash.add(new THREE.Mesh(new THREE.SphereGeometry(0.035, 10, 10), flashMat));
  gunPivot.add(muzzleFlash);

  return {
    root,
    gunPivot,
    slide: slidePart.holder,
    magazine: magPart.holder,
    slideRestZ: 0,
    magazineRestY: 0,
    muzzleFlash,
    muzzlePoint,
    laserBeam,
  };
}

export function createHangingTargetModel(
  faceTexture: THREE.Texture,
  boardWidth = TARGET_BOARD_WIDTH,
  boardHeight = TARGET_BOARD_HEIGHT,
): HangingTargetRig {
  const root = new THREE.Group();
  const boardGroup = new THREE.Group();
  root.add(boardGroup);

  const halfH = boardHeight * 0.5;

  // 1. Overhead ceiling trolley puck
  const trolleyMat = new THREE.MeshStandardMaterial({
    color: 0x334155,
    roughness: 0.4,
    metalness: 0.75,
  });
  const trolleyMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.11, 0.08, 16), trolleyMat);
  trolleyMesh.position.set(0, CEILING_Y, 0);
  root.add(trolleyMesh);

  // 2. Taut vertical suspension string (unit height = 1, scaled dynamically)
  const stringGeo = new THREE.CylinderGeometry(0.009, 0.009, 1, 8);
  const stringMat = new THREE.MeshStandardMaterial({
    color: 0xe2e8f0,
    roughness: 0.65,
    metalness: 0.1,
  });
  const stringMesh = new THREE.Mesh(stringGeo, stringMat);
  root.add(stringMesh);

  // 3. Heavy kraft/cardboard target backing slab
  const backingMat = new THREE.MeshStandardMaterial({
    color: 0x8b7355,
    roughness: 0.88,
    metalness: 0.04,
  });
  const backingMesh = new THREE.Mesh(
    new THREE.BoxGeometry(boardWidth + 0.03, boardHeight + 0.03, 0.036),
    backingMat,
  );
  boardGroup.add(backingMesh);

  // 4. Steel top hanger clamp bar & eyelet
  const rimMat = new THREE.MeshStandardMaterial({
    color: 0x94a3b8,
    roughness: 0.32,
    metalness: 0.85,
  });
  const clampBar = new THREE.Mesh(
    new THREE.BoxGeometry(boardWidth + 0.05, 0.055, 0.054),
    rimMat,
  );
  clampBar.position.set(0, halfH + 0.025, 0);
  boardGroup.add(clampBar);

  const bracketMesh = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.06, 0.06), rimMat);
  bracketMesh.position.set(0, halfH + 0.06, 0);
  boardGroup.add(bracketMesh);

  const eyelet = new THREE.Mesh(new THREE.TorusGeometry(0.038, 0.01, 8, 16), rimMat);
  eyelet.position.set(0, halfH + 0.11, 0);
  boardGroup.add(eyelet);

  // 5. Front B-27 silhouette face
  const faceMaterial = new THREE.MeshStandardMaterial({
    map: faceTexture,
    roughness: 0.68,
    metalness: 0.03,
  });
  const hitDisc = new THREE.Mesh(new THREE.PlaneGeometry(boardWidth, boardHeight), faceMaterial);
  hitDisc.position.z = 0.02;
  boardGroup.add(hitDisc);

  // 6. Decal group for 3D bullet holes stuck onto the board
  const decalGroup = new THREE.Group();
  decalGroup.position.z = 0.024;
  boardGroup.add(decalGroup);

  return {
    root,
    boardGroup,
    hitDisc,
    stringMesh,
    trolleyMesh,
    decalGroup,
    faceMaterial,
  };
}

export function createGuardianBox(maxAnisotropy: number): GuardianBoxRig {
  const root = new THREE.Group();
  root.position.set(0, FLOOR_Y, 0);
  root.visible = false; // Strictly hidden until camera pitches down toward feet!

  const half = GUARDIAN_BOX_HALF_SIZE;
  const full = half * 2;

  const gridTex = createGuardianFloorTexture(maxAnisotropy);
  const gridMaterial = new THREE.MeshBasicMaterial({
    map: gridTex,
    color: 0x22d3ee,
    transparent: true,
    opacity: 0.85,
    side: THREE.DoubleSide,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });

  const floorPlane = new THREE.Mesh(new THREE.PlaneGeometry(full, full), gridMaterial);
  floorPlane.rotation.x = -Math.PI / 2;
  root.add(floorPlane);

  // Glowing perimeter bars
  const borderMaterial = new THREE.MeshBasicMaterial({
    color: 0x22d3ee,
    transparent: true,
    opacity: 0.95,
  });

  const barThickness = 0.035;
  const barHeight = 0.02;
  const edges: Array<[number, number, number, number]> = [
    [0, -half, full, barThickness],
    [0, half, full, barThickness],
    [-half, 0, barThickness, full],
    [half, 0, barThickness, full],
  ];
  for (const [x, z, w, d] of edges) {
    const bar = new THREE.Mesh(new THREE.BoxGeometry(w, barHeight, d), borderMaterial);
    bar.position.set(x, barHeight * 0.5 + 0.005, z);
    root.add(bar);
  }

  // Vertical corner boundary beacons so the square box reads clearly in 3D space
  const pillarMaterial = new THREE.MeshBasicMaterial({
    color: 0x22d3ee,
    transparent: true,
    opacity: 0.65,
  });
  const corners: Array<[number, number]> = [
    [-half, -half],
    [half, -half],
    [-half, half],
    [half, half],
  ];
  for (const [cx, cz] of corners) {
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.016, 0.02, 0.42, 8), pillarMaterial);
    post.position.set(cx, 0.21, cz);
    root.add(post);
  }

  return {
    root,
    borderMaterial,
    gridMaterial,
    pillarMaterial,
  };
}

export function createAimReticle(): AimReticleRig {
  const root = new THREE.Group();
  root.visible = false;

  const outerMaterial = new THREE.MeshBasicMaterial({
    color: 0x22d3ee,
    transparent: true,
    opacity: 0.92,
    side: THREE.DoubleSide,
    depthWrite: false,
    depthTest: false,
  });

  const innerMaterial = new THREE.MeshBasicMaterial({
    color: 0xf59e0b,
    transparent: true,
    opacity: 0.98,
    side: THREE.DoubleSide,
    depthWrite: false,
    depthTest: false,
  });

  const outerRing = new THREE.Mesh(new THREE.RingGeometry(0.86, 1.0, 40), outerMaterial);
  outerRing.renderOrder = 50;
  root.add(outerRing);

  const innerDot = new THREE.Mesh(new THREE.CircleGeometry(0.018, 20), innerMaterial);
  innerDot.renderOrder = 51;
  root.add(innerDot);

  const ticksGroup = new THREE.Group();
  for (let i = 0; i < 4; i++) {
    const tick = new THREE.Mesh(new THREE.PlaneGeometry(0.016, 0.07), outerMaterial);
    const angle = (i * Math.PI) / 2;
    tick.position.set(Math.cos(angle) * 0.14, Math.sin(angle) * 0.14, 0);
    tick.rotation.z = angle + Math.PI / 2;
    tick.renderOrder = 50;
    ticksGroup.add(tick);
  }
  root.add(ticksGroup);

  return {
    root,
    outerRing,
    innerDot,
    ticksGroup,
    outerMaterial,
    innerMaterial,
  };
}
