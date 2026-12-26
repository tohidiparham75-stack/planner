import * as THREE from 'three';
import { JELLY_PALETTE, normalizeColorId, normalizeMaterialId } from '../palette';
import { sound } from '../sound';
import { JellyColorId, JellyMaterialId, LaunchableJelly, ScoreEvent, ShapeKind, ThemeMode } from '../types';
import { createAeroEnvTexture } from './aeroEnv';
import { createJellyObject, JELLY_RADIUS, JellyVisual } from './jellyGeometry';
import {
  BACKBOARD_CENTER_Y,
  BACKBOARD_HEIGHT,
  BACKBOARD_WIDTH,
  BACKBOARD_Z,
  HOOP_POS,
  RIM_RADIUS,
  RIM_TUBE,
  Y2KBasketballHoop,
} from './hoop';

const GRAVITY = -18.5;
const MAX_VISIBLE_DOCK = 8;

interface ActiveJelly {
  id: string;
  shape: ShapeKind;
  color: JellyColorId;
  material?: JellyMaterialId;
  isReward?: boolean;
  taskId?: string;
  visual: JellyVisual;
  state: 'dock' | 'dragging' | 'flying' | 'settling' | 'wind';
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  angVel: THREE.Vector3;
  dockPos: THREE.Vector3;
  bobSeed: number;
  squash: number;
  squashVel: number;
  wobbleBoost: number;
  rimHit: boolean;
  backboardHit: boolean;
  poleHitCooldown: number;
  scored: boolean;
  groundBounced: boolean;
  groundTime: number;
  windTime: number;
  windSpeed: number;
  windDir: THREE.Vector3;
  windSeed: number;
  prevY: number;
  lifeAfterSettle: number;
  hoverScale: number;
}

interface WindWisp {
  mesh: THREE.Mesh;
  vel: THREE.Vector3;
  life: number;
  maxLife: number;
  baseScaleX: number;
}

interface BurstParticle {
  mesh: THREE.Mesh;
  vel: THREE.Vector3;
  angVel: THREE.Vector3;
  life: number;
  maxLife: number;
}

export interface HoopSceneCallbacks {
  onScore: (event: ScoreEvent) => void;
  onSelectPlushie?: (taskId: string | undefined) => void;
}

export class HoopScene {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private hoop: Y2KBasketballHoop;
  private callbacks: HoopSceneCallbacks;

  private jellies: ActiveJelly[] = [];
  private particles: BurstParticle[] = [];
  private raycaster = new THREE.Raycaster();
  private pointerNdc = new THREE.Vector2();
  private mouseParallax = new THREE.Vector2();

  // Theme visuals
  private theme: ThemeMode;
  private aeroEnvHandle: { envMap: THREE.Texture; bgTexture: THREE.CanvasTexture; dispose: () => void } | null = null;
  private hemiLight!: THREE.HemisphereLight;
  private keyLight!: THREE.DirectionalLight;
  private rimLeftLight!: THREE.DirectionalLight;
  private rimRightLight!: THREE.DirectionalLight;
  private shadowFloorMat!: THREE.ShadowMaterial;

  // Trajectory preview dots (dual-layer high-contrast core + outline)
  private arcDots: THREE.Mesh[] = [];
  private arcOutlines: THREE.Mesh[] = [];
  private arcReticle!: THREE.Mesh;
  private arcReticleOutline!: THREE.Mesh;
  private arcGroup = new THREE.Group();

  // Subtle wind streak wisps spawned when gusts carry landed jellies away
  private windWisps: WindWisp[] = [];
  private windWispGeo = new THREE.BoxGeometry(1.0, 0.022, 0.022);

  // Reusable temp vectors for capsule collision (zero GC)
  private segAB = new THREE.Vector3();
  private segAP = new THREE.Vector3();
  private segClosest = new THREE.Vector3();

  // Drag aiming state
  private draggingJelly: ActiveJelly | null = null;
  private dragStartScreen = new THREE.Vector2();
  private dragStartPos = new THREE.Vector3();
  private launchVelocity = new THREE.Vector3();
  private hoveredJellyId: string | null = null;
  private selectedTaskId: string | null = null;

  // Camera framing
  private panelOpen = true;
  private panelOffsetTarget = 1.45;
  private panelOffsetCurrent = 1.45;
  private camShake = 0;

  // Loop
  private rafId = 0;
  private lastTime = 0;
  private elapsed = 0;
  private disposed = false;

  private rimCollisionPts: THREE.Vector3[] = [];
  private particleGeos: THREE.BufferGeometry[] = [];

  constructor(container: HTMLElement, callbacks: HoopSceneCallbacks, initialTheme: ThemeMode = 'light') {
    this.container = container;
    this.callbacks = callbacks;
    this.theme = initialTheme;

    this.scene = new THREE.Scene();

    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;
    this.camera = new THREE.PerspectiveCamera(44, w / h, 0.1, 70);
    // Framed gracefully for the taller Vista Aero hoop (HOOP_POS.y = 4.12)!
    this.camera.position.set(0, 3.35, 10.6);
    this.camera.lookAt(0, 2.75, -1.9);

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.12;
    container.appendChild(this.renderer.domElement);

    this.setupLights();
    this.setupFloor();

    this.hoop = new Y2KBasketballHoop(initialTheme);
    this.scene.add(this.hoop.group);

    this.buildRimCollisionPoints();
    this.buildTrajectoryArc();
    this.particleGeos = [
      new THREE.OctahedronGeometry(0.11, 0),
      new THREE.SphereGeometry(0.09, 10, 8),
      new THREE.TetrahedronGeometry(0.12, 0),
    ];

    this.applyTheme(initialTheme);

    this.bindEvents();
    this.updateCameraOffset();
    this.lastTime = performance.now();
    this.animate(this.lastTime);
  }

  private setupLights(): void {
    this.hemiLight = new THREE.HemisphereLight(0xd9f5ff, 0x0c4a66, 1.35);
    this.scene.add(this.hemiLight);

    this.keyLight = new THREE.DirectionalLight(0xffffff, 1.55);
    this.keyLight.position.set(5, 11, 7.5);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(1024, 1024);
    this.keyLight.shadow.camera.near = 2;
    this.keyLight.shadow.camera.far = 30;
    const d = 8.5;
    this.keyLight.shadow.camera.left = -d;
    this.keyLight.shadow.camera.right = d;
    this.keyLight.shadow.camera.top = d;
    this.keyLight.shadow.camera.bottom = -d;
    this.keyLight.shadow.bias = -0.0005;
    this.scene.add(this.keyLight);

    this.rimLeftLight = new THREE.DirectionalLight(0x5ae2f7, 0.95);
    this.rimLeftLight.position.set(-7.5, 5, -1.5);
    this.scene.add(this.rimLeftLight);

    this.rimRightLight = new THREE.DirectionalLight(0x3ce0cb, 0.82);
    this.rimRightLight.position.set(6.5, 4.5, 2.5);
    this.scene.add(this.rimRightLight);
  }

  private setupFloor(): void {
    // Invisible shadow-only catcher so objects float cleanly in pure empty space
    this.shadowFloorMat = new THREE.ShadowMaterial({ opacity: 0.12, color: 0x05283d });
    const shadowFloor = new THREE.Mesh(new THREE.PlaneGeometry(42, 42), this.shadowFloorMat);
    shadowFloor.rotation.x = -Math.PI / 2;
    shadowFloor.receiveShadow = true;
    this.scene.add(shadowFloor);
  }

  public setTheme(theme: ThemeMode): void {
    if (this.theme === theme) return;
    this.applyTheme(theme);
  }

  private applyTheme(theme: ThemeMode): void {
    this.theme = theme;

    if (this.aeroEnvHandle) {
      this.aeroEnvHandle.dispose();
    }
    this.aeroEnvHandle = createAeroEnvTexture(this.renderer, theme);
    this.scene.environment = this.aeroEnvHandle.envMap;
    this.scene.background = this.aeroEnvHandle.bgTexture;

    this.hoop.setTheme(theme);

    if (theme === 'light') {
      this.hemiLight.color.setHex(0xffffff);
      this.hemiLight.groundColor.setHex(0xb4d6e3);
      this.hemiLight.intensity = 1.48;
      this.keyLight.color.setHex(0xffffff);
      this.keyLight.intensity = 1.38;
      this.rimLeftLight.color.setHex(0x88dced);
      this.rimRightLight.color.setHex(0x76e0d6);
      this.shadowFloorMat.opacity = 0.12;
      this.renderer.toneMappingExposure = 1.04;
    } else if (theme === 'sunset') {
      this.hemiLight.color.setHex(0xffe6d0);
      this.hemiLight.groundColor.setHex(0xa8647d);
      this.hemiLight.intensity = 1.38;
      this.keyLight.color.setHex(0xfff4e6);
      this.keyLight.intensity = 1.42;
      this.rimLeftLight.color.setHex(0xffb596);
      this.rimRightLight.color.setHex(0xe890b8);
      this.shadowFloorMat.opacity = 0.14;
      this.renderer.toneMappingExposure = 1.06;
    } else if (theme === 'forest') {
      this.hemiLight.color.setHex(0xf2fbf5);
      this.hemiLight.groundColor.setHex(0x6ea384);
      this.hemiLight.intensity = 1.44;
      this.keyLight.color.setHex(0xfafff5);
      this.keyLight.intensity = 1.36;
      this.rimLeftLight.color.setHex(0x7be0b0);
      this.rimRightLight.color.setHex(0x68c4a0);
      this.shadowFloorMat.opacity = 0.13;
      this.renderer.toneMappingExposure = 1.05;
    } else {
      this.hemiLight.color.setHex(0x2a78b5);
      this.hemiLight.groundColor.setHex(0x04182c);
      this.hemiLight.intensity = 0.98;
      this.keyLight.color.setHex(0xd6f0ff);
      this.keyLight.intensity = 1.34;
      this.rimLeftLight.color.setHex(0x34b8f0);
      this.rimRightLight.color.setHex(0x26d4be);
      this.shadowFloorMat.opacity = 0.16;
      this.renderer.toneMappingExposure = 1.14;
    }

    this.updateArcTheme(theme);
  }

  private updateArcTheme(theme: ThemeMode): void {
    const count = this.arcDots.length;
    for (let i = 0; i < count; i++) {
      const t = i / Math.max(1, count - 1);
      const coreMat = this.arcDots[i].material as THREE.MeshBasicMaterial;
      const outMat = this.arcOutlines[i].material as THREE.MeshBasicMaterial;
      if (theme === 'light' || theme === 'forest') {
        coreMat.color.setHSL(0.05 - t * 0.08, 1.0, 0.5);
        coreMat.opacity = 1.0 - t * 0.15;
        outMat.color.setHex(theme === 'forest' ? 0x0b2e1e : 0x06192b);
        outMat.opacity = 0.94 - t * 0.2;
      } else if (theme === 'sunset') {
        coreMat.color.setHSL(0.12 - t * 0.04, 1.0, 0.56);
        coreMat.opacity = 1.0 - t * 0.12;
        outMat.color.setHex(0x3a1126);
        outMat.opacity = 0.94 - t * 0.2;
      } else {
        coreMat.color.setHSL(0.13 - t * 0.08, 1.0, 0.56);
        coreMat.opacity = 1.0 - t * 0.1;
        outMat.color.setHex(0xffffff);
        outMat.opacity = 0.9 - t * 0.22;
      }
    }
    if (this.arcReticle && this.arcReticleOutline) {
      const rMat = this.arcReticle.material as THREE.MeshBasicMaterial;
      const roMat = this.arcReticleOutline.material as THREE.MeshBasicMaterial;
      if (theme === 'light') {
        rMat.color.setHex(0xff3d00);
        roMat.color.setHex(0x06192b);
      } else if (theme === 'forest') {
        rMat.color.setHex(0xff4d1a);
        roMat.color.setHex(0x0b2e1e);
      } else if (theme === 'sunset') {
        rMat.color.setHex(0xffe066);
        roMat.color.setHex(0x3a1126);
      } else {
        rMat.color.setHex(0xffe135);
        roMat.color.setHex(0xffffff);
      }
    }
  }

  private buildRimCollisionPoints(): void {
    const count = 20;
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2;
      this.rimCollisionPts.push(
        new THREE.Vector3(
          HOOP_POS.x + Math.cos(a) * RIM_RADIUS,
          HOOP_POS.y,
          HOOP_POS.z + Math.sin(a) * RIM_RADIUS
        )
      );
    }
  }

  private buildTrajectoryArc(): void {
    // Sleek compact dual-layer trajectory dots (high contrast, never bulky!)
    const dotGeo = new THREE.SphereGeometry(0.048, 12, 10);
    const outGeo = new THREE.SphereGeometry(0.068, 12, 10);

    for (let i = 0; i < 16; i++) {
      const t = i / 15;
      const coreMat = new THREE.MeshBasicMaterial({
        color: 0xff4800,
        transparent: true,
        opacity: 0.98 - t * 0.18,
        depthWrite: false,
      });
      const outMat = new THREE.MeshBasicMaterial({
        color: 0x06192b,
        transparent: true,
        opacity: 0.9 - t * 0.2,
        side: THREE.BackSide,
        depthWrite: false,
      });

      const dot = new THREE.Mesh(dotGeo, coreMat);
      const outline = new THREE.Mesh(outGeo, outMat);
      const scale = 0.96 - t * 0.34;
      dot.scale.setScalar(scale);
      outline.scale.setScalar(scale);
      dot.renderOrder = 26;
      outline.renderOrder = 25;

      this.arcDots.push(dot);
      this.arcOutlines.push(outline);
      this.arcGroup.add(outline, dot);
    }

    // Compact target reticle ring at the end of the preview trajectory
    this.arcReticle = new THREE.Mesh(
      new THREE.TorusGeometry(0.145, 0.021, 10, 24),
      new THREE.MeshBasicMaterial({ color: 0xff3d00, transparent: true, opacity: 0.95, depthWrite: false })
    );
    this.arcReticleOutline = new THREE.Mesh(
      new THREE.TorusGeometry(0.145, 0.036, 10, 24),
      new THREE.MeshBasicMaterial({ color: 0x06192b, transparent: true, opacity: 0.85, side: THREE.BackSide, depthWrite: false })
    );
    this.arcReticle.renderOrder = 26;
    this.arcReticleOutline.renderOrder = 25;
    this.arcGroup.add(this.arcReticleOutline, this.arcReticle);

    this.arcGroup.visible = false;
    this.scene.add(this.arcGroup);
  }

  private updateCameraOffset(): void {
    const isMobile = window.innerWidth < 900;
    if (this.panelOpen && !isMobile) {
      this.panelOffsetTarget = 1.55;
    } else {
      this.panelOffsetTarget = 0;
    }
  }

  public setPanelOpen(open: boolean): void {
    this.panelOpen = open;
    this.updateCameraOffset();
  }

  public setSelectedTaskId(taskId: string | null): void {
    this.selectedTaskId = taskId;
  }

  public syncDockPlushies(items: LaunchableJelly[]): void {
    const limited = items.slice(0, MAX_VISIBLE_DOCK);
    const keepIds = new Set(limited.map((i) => i.id));
    const itemMap = new Map(limited.map((i) => [i.id, i]));

    for (let i = this.jellies.length - 1; i >= 0; i--) {
      const p = this.jellies[i];
      if (p.state === 'dock') {
        const nextItem = itemMap.get(p.id);
        const visualChanged =
          nextItem &&
          (nextItem.shape !== p.shape ||
            nextItem.color !== p.color ||
            normalizeMaterialId(nextItem.material) !== normalizeMaterialId(p.material));
        if (!keepIds.has(p.id) || visualChanged) {
          this.removeJellyAt(i);
        }
      }
    }

    const existingIds = new Set(this.jellies.map((p) => p.id));
    limited.forEach((item) => {
      if (!existingIds.has(item.id)) {
        this.createDockJelly(item);
      }
    });

    const docked = this.jellies.filter((p) => p.state === 'dock');
    const total = docked.length;
    docked.forEach((p, idx) => {
      const t = total === 1 ? 0 : (idx / (total - 1)) * 2 - 1;
      const spreadX = Math.min(3.0, 0.88 * Math.max(1, total - 1) * 0.62);
      const row = total > 5 && idx % 2 === 1 ? 1 : 0;
      const x = t * spreadX;
      const z = 3.25 + row * 0.94 + Math.abs(t) * 0.25;
      const y = 0.78 + (row === 0 ? 0.14 : 0.04);
      p.dockPos.set(x, y, z);
    });
  }

  private createDockJelly(item: LaunchableJelly): ActiveJelly {
    const visual = createJellyObject(item.shape, item.color, item.material, item.isReward);
    const startPos = new THREE.Vector3((Math.random() - 0.5) * 1.4, -0.5, 3.8);
    visual.root.position.copy(startPos);
    visual.shadowMesh.position.set(startPos.x, 0.012, startPos.z);

    this.scene.add(visual.root);
    this.scene.add(visual.shadowMesh);

    const active: ActiveJelly = {
      id: item.id,
      shape: item.shape,
      color: item.color,
      material: normalizeMaterialId(item.material),
      isReward: item.isReward,
      taskId: item.taskId,
      visual,
      state: 'dock',
      pos: startPos,
      vel: new THREE.Vector3(),
      angVel: new THREE.Vector3(),
      dockPos: startPos.clone().setY(0.8),
      bobSeed: Math.random() * Math.PI * 2,
      squash: 0,
      squashVel: 0,
      wobbleBoost: 0.4,
      rimHit: false,
      backboardHit: false,
      poleHitCooldown: 0,
      scored: false,
      groundBounced: false,
      groundTime: 0,
      windTime: 0,
      windSpeed: 0,
      windDir: new THREE.Vector3(-1, 0.24, -0.22).normalize(),
      windSeed: Math.random() * Math.PI * 2,
      prevY: startPos.y,
      lifeAfterSettle: 0,
      hoverScale: 1,
    };
    this.jellies.push(active);
    return active;
  }

  private removeJellyAt(index: number): void {
    const p = this.jellies[index];
    this.scene.remove(p.visual.root);
    this.scene.remove(p.visual.shadowMesh);
    p.visual.dispose();
    this.jellies.splice(index, 1);
  }

  private computeBallisticVelocity(
    from: THREE.Vector3,
    target: THREE.Vector3,
    flightTime: number
  ): THREE.Vector3 {
    const vx = (target.x - from.x) / flightTime;
    const vz = (target.z - from.z) / flightTime;
    const vy = (target.y - from.y - 0.5 * GRAVITY * flightTime * flightTime) / flightTime;
    return new THREE.Vector3(vx, vy, vz);
  }

  public launchTaskPlushie(
    taskId: string,
    shape: ShapeKind,
    color: JellyColorId,
    material?: JellyMaterialId
  ): void {
    let target = this.jellies.find((p) => p.taskId === taskId && p.state === 'dock');
    if (!target) {
      target = this.createDockJelly({
        id: `quick_${taskId}_${Date.now()}`,
        shape,
        color,
        material,
        taskId,
      });
      target.pos.set((Math.random() - 0.5) * 1.4, 0.9, 3.45);
    }
    this.fireJellyAuto(target);
  }

  public spawnAndLaunchBonus(
    shape: ShapeKind,
    color: JellyColorId,
    material?: JellyMaterialId
  ): void {
    const p = this.createDockJelly({
      id: `bonus_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      shape,
      color,
      material,
      isBonus: true,
    });
    p.pos.set((Math.random() - 0.5) * 2.2, 0.95, 3.5);
    this.fireJellyAuto(p);
  }

  public launchRewardJelly(): void {
    let target = this.jellies.find((p) => p.isReward && p.state === 'dock');
    if (!target) {
      target = this.createDockJelly({
        id: `reward_${Date.now()}`,
        shape: 'circle',
        color: 'lemon',
        material: 'metallic',
        isReward: true,
      });
      target.pos.set(0, 1.0, 3.5);
    }
    this.fireJellyAuto(target);
  }

  private fireJellyAuto(p: ActiveJelly): void {
    const bankFlavor = Math.random() < 0.18;
    const aimTarget = HOOP_POS.clone();
    aimTarget.x += (Math.random() - 0.5) * 0.14;
    aimTarget.z += bankFlavor ? -0.32 : (Math.random() - 0.5) * 0.08;
    aimTarget.y += bankFlavor ? 0.35 : 0.08;

    // Slightly loftier arc time to look super heroic going up into the taller hoop!
    const flightTime = bankFlavor ? 1.04 : 1.02 + Math.random() * 0.08;
    p.vel.copy(this.computeBallisticVelocity(p.pos, aimTarget, flightTime));
    p.angVel.set(-5.0 + Math.random() * -2.2, (Math.random() - 0.5) * 3.5, (Math.random() - 0.5) * 3.5);
    p.state = 'flying';
    p.prevY = p.pos.y;
    p.squash = -0.28;
    p.wobbleBoost = 0.85;
    p.rimHit = false;
    p.backboardHit = false;
    p.poleHitCooldown = 0;
    p.scored = false;
    p.groundBounced = false;
    p.groundTime = 0;
    p.windTime = 0;
    p.windSpeed = 0;
    sound.playThrow(0.85);
  }

  public launchNextAvailable(): boolean {
    const next = this.jellies.find((p) => p.state === 'dock');
    if (!next) return false;
    this.fireJellyAuto(next);
    return true;
  }

  private spawnScoreBurst(origin: THREE.Vector3, colorId: JellyColorId): void {
    const pal = JELLY_PALETTE[normalizeColorId(colorId)];
    const colors = [
      new THREE.Color(pal.baseHex),
      new THREE.Color(pal.shiftHex),
      new THREE.Color(pal.tipHex),
      new THREE.Color(0x00d9ff),
      new THREE.Color(0x24e0cc),
      new THREE.Color(0xffffff),
    ];

    for (let i = 0; i < 28; i++) {
      const geo = this.particleGeos[i % this.particleGeos.length];
      const mat = new THREE.MeshPhysicalMaterial({
        color: colors[i % colors.length],
        emissive: colors[i % colors.length],
        emissiveIntensity: 0.5,
        roughness: 0.06,
        metalness: 0.16,
        clearcoat: 1.0,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.copy(origin);
      mesh.scale.setScalar(0.65 + Math.random() * 0.85);
      this.scene.add(mesh);

      const angle = Math.random() * Math.PI * 2;
      const speed = 2.2 + Math.random() * 4.6;
      this.particles.push({
        mesh,
        vel: new THREE.Vector3(Math.cos(angle) * speed, 2.8 + Math.random() * 4.8, Math.sin(angle) * speed),
        angVel: new THREE.Vector3(
          (Math.random() - 0.5) * 14,
          (Math.random() - 0.5) * 14,
          (Math.random() - 0.5) * 14
        ),
        life: 0,
        maxLife: 0.88 + Math.random() * 0.55,
      });
    }
  }

  private bindEvents(): void {
    const dom = this.renderer.domElement;
    dom.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('resize', this.onResize);
  }

  private updatePointerNdc(e: PointerEvent): void {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointerNdc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
    this.mouseParallax.set(this.pointerNdc.x, this.pointerNdc.y);
  }

  private pickDockJelly(): ActiveJelly | null {
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const docked = this.jellies.filter((p) => p.state === 'dock');
    const ray = this.raycaster.ray;

    let best: ActiveJelly | null = null;
    let bestDist = Infinity;

    for (const p of docked) {
      const hitDist = ray.distanceToPoint(p.pos);
      if (hitDist < JELLY_RADIUS * 1.48) {
        const camDist = p.pos.distanceTo(this.camera.position);
        if (camDist < bestDist) {
          bestDist = camDist;
          best = p;
        }
      }
    }
    return best;
  }

  private onPointerDown = (e: PointerEvent): void => {
    sound.unlock();
    this.updatePointerNdc(e);
    const hit = this.pickDockJelly();
    if (!hit) return;

    this.draggingJelly = hit;
    hit.state = 'dragging';
    hit.squash = 0.28;
    hit.wobbleBoost = 0.9;
    this.dragStartScreen.set(e.clientX, e.clientY);
    this.dragStartPos.copy(hit.pos);
    this.launchVelocity.copy(this.computeBallisticVelocity(hit.pos, HOOP_POS, 1.05));
    this.updateArcPreview(hit.pos, this.launchVelocity);
    this.arcGroup.visible = true;
    this.renderer.domElement.style.cursor = 'grabbing';
    sound.playGrab();

    if (this.callbacks.onSelectPlushie) {
      this.callbacks.onSelectPlushie(hit.taskId);
    }
  };

  private onPointerMove = (e: PointerEvent): void => {
    this.updatePointerNdc(e);

    if (this.draggingJelly) {
      const dx = e.clientX - this.dragStartScreen.x;
      const dy = e.clientY - this.dragStartScreen.y;

      const pullPower = THREE.MathUtils.clamp(dy / 145, -0.35, 1.3);
      const aimX = THREE.MathUtils.clamp(-dx / 85, -3.2, 3.2);

      const p = this.draggingJelly;
      p.pos.set(
        this.dragStartPos.x - aimX * 0.14,
        Math.max(0.5, this.dragStartPos.y - Math.max(0, pullPower) * 0.36),
        this.dragStartPos.z + Math.max(0, pullPower) * 0.65
      );

      const target = new THREE.Vector3(
        HOOP_POS.x + aimX * 0.95,
        HOOP_POS.y + (pullPower - 0.35) * 1.15,
        HOOP_POS.z + (pullPower - 0.45) * 1.35
      );
      if (Math.abs(aimX) < 0.45 && pullPower > 0.22 && pullPower < 0.88) {
        target.lerp(HOOP_POS, 0.38);
      }

      const flightTime = THREE.MathUtils.clamp(0.98 + Math.max(0, pullPower) * 0.14, 0.9, 1.24);
      this.launchVelocity.copy(this.computeBallisticVelocity(p.pos, target, flightTime));
      this.updateArcPreview(p.pos, this.launchVelocity);
      return;
    }

    const hovered = this.pickDockJelly();
    this.hoveredJellyId = hovered ? hovered.id : null;
    this.renderer.domElement.style.cursor = hovered ? 'grab' : 'default';
  };

  private onPointerUp = (): void => {
    if (!this.draggingJelly) return;
    const p = this.draggingJelly;
    this.draggingJelly = null;
    this.arcGroup.visible = false;
    this.renderer.domElement.style.cursor = 'default';

    p.vel.copy(this.launchVelocity);
    p.angVel.set(-5.8, (Math.random() - 0.5) * 4, (Math.random() - 0.5) * 4);
    p.state = 'flying';
    p.prevY = p.pos.y;
    p.squash = -0.3;
    p.wobbleBoost = 0.95;
    p.rimHit = false;
    p.backboardHit = false;
    p.poleHitCooldown = 0;
    p.scored = false;
    p.groundBounced = false;
    p.groundTime = 0;
    p.windTime = 0;
    p.windSpeed = 0;

    const power = THREE.MathUtils.clamp(p.vel.length() / 13, 0.4, 1.0);
    sound.playThrow(power);
  };

  private updateArcPreview(origin: THREE.Vector3, vel: THREE.Vector3): void {
    const dtStep = 0.072;
    for (let i = 0; i < this.arcDots.length; i++) {
      const t = (i + 1) * dtStep;
      const x = origin.x + vel.x * t;
      const y = origin.y + vel.y * t + 0.5 * GRAVITY * t * t;
      const z = origin.z + vel.z * t;
      this.arcDots[i].position.set(x, y, z);
      this.arcOutlines[i].position.set(x, y, z);
    }
    const last = this.arcDots[this.arcDots.length - 1];
    if (last && this.arcReticle && this.arcReticleOutline) {
      this.arcReticle.position.copy(last.position);
      this.arcReticleOutline.position.copy(last.position);
      this.arcReticle.lookAt(this.camera.position);
      this.arcReticleOutline.lookAt(this.camera.position);
    }
  }

  private onResize = (): void => {
    if (this.disposed) return;
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.updateCameraOffset();
  };

  private resolveBackboardAndPoleCollisions(p: ActiveJelly, radius: number): void {
    // 1) Backboard slab collision (both front and back faces!)
    const bbHalfW = BACKBOARD_WIDTH / 2;
    const bbHalfH = BACKBOARD_HEIGHT / 2;
    const bbHalfT = 0.052;
    if (
      p.pos.x > HOOP_POS.x - bbHalfW - radius * 0.55 &&
      p.pos.x < HOOP_POS.x + bbHalfW + radius * 0.55 &&
      p.pos.y > BACKBOARD_CENTER_Y - bbHalfH - radius * 0.45 &&
      p.pos.y < BACKBOARD_CENTER_Y + bbHalfH + radius * 0.45
    ) {
      if (p.pos.z >= BACKBOARD_Z && p.pos.z - radius < BACKBOARD_Z + bbHalfT && p.vel.z < 0) {
        p.pos.z = BACKBOARD_Z + bbHalfT + radius;
        const speed = Math.abs(p.vel.z);
        p.vel.z = speed * 0.58;
        p.vel.x *= 0.86;
        p.vel.y *= 0.88;
        p.squash = -0.3;
        p.wobbleBoost = 1.0;
        p.backboardHit = true;
        sound.playBackboardHit(speed / 9);
      } else if (p.pos.z < BACKBOARD_Z && p.pos.z + radius > BACKBOARD_Z - bbHalfT && p.vel.z > 0) {
        p.pos.z = BACKBOARD_Z - bbHalfT - radius;
        const speed = Math.abs(p.vel.z);
        p.vel.z = -speed * 0.56;
        p.vel.x *= 0.86;
        p.vel.y *= 0.88;
        p.squash = -0.26;
        p.wobbleBoost = 0.9;
        sound.playBackboardHit(speed / 10);
      }
    }

    // 2) Curved mast pole + support brace capsule-segment collisions
    for (let k = 0; k < this.hoop.poleSegments.length; k++) {
      const seg = this.hoop.poleSegments[k];
      this.segAB.subVectors(seg.b, seg.a);
      this.segAP.subVectors(p.pos, seg.a);
      const abLenSq = this.segAB.lengthSq();
      const t = abLenSq > 0.00001 ? THREE.MathUtils.clamp(this.segAP.dot(this.segAB) / abLenSq, 0, 1) : 0;
      this.segClosest.copy(seg.a).addScaledVector(this.segAB, t);

      const dx = p.pos.x - this.segClosest.x;
      const dy = p.pos.y - this.segClosest.y;
      const dz = p.pos.z - this.segClosest.z;
      const minDist = radius + seg.radius;
      const dSq = dx * dx + dy * dy + dz * dz;

      if (dSq < minDist * minDist && dSq > 0.000001) {
        const dist = Math.sqrt(dSq);
        const nx = dx / dist;
        const ny = dy / dist;
        const nz = dz / dist;
        const push = minDist - dist;
        p.pos.x += nx * push;
        p.pos.y += ny * push;
        p.pos.z += nz * push;

        const vn = p.vel.x * nx + p.vel.y * ny + p.vel.z * nz;
        if (vn < 0) {
          const restitution = 0.56;
          p.vel.x -= (1 + restitution) * vn * nx;
          p.vel.y -= (1 + restitution) * vn * ny;
          p.vel.z -= (1 + restitution) * vn * nz;
          p.angVel.x += (Math.random() - 0.5) * 4.5;
          p.angVel.y += (Math.random() - 0.5) * 4.5;
          p.squash = -Math.min(0.32, Math.abs(vn) * 0.045);
          p.wobbleBoost = 0.95;
          if (p.poleHitCooldown <= 0) {
            p.poleHitCooldown = 0.14;
            sound.playRimHit(Math.min(1, Math.abs(vn) / 8));
          }
        }
      }
    }

    // 3) Circular metallic base flange cylinder collision
    const base = this.hoop.baseCollider;
    const bdx = p.pos.x - base.x;
    const bdz = p.pos.z - base.z;
    const bDistSq = bdx * bdx + bdz * bdz;
    const maxR = base.radius + radius * 0.85;
    if (bDistSq < maxR * maxR && p.pos.y - radius < base.topY) {
      if (p.pos.y >= base.topY + radius * 0.15) {
        // Bounce cleanly off top face of base flange
        p.pos.y = base.topY + radius;
        if (p.vel.y < 0) {
          if (Math.abs(p.vel.y) > 0.9) {
            sound.playRimHit(Math.min(0.85, Math.abs(p.vel.y) / 10));
            p.squash = -Math.min(0.3, Math.abs(p.vel.y) * 0.038);
            p.wobbleBoost = 0.8;
          }
          p.vel.y = Math.abs(p.vel.y) * 0.5;
          p.vel.x *= 0.84;
          p.vel.z *= 0.84;
        }
      } else if (bDistSq > 0.00001) {
        // Bounce cleanly off cylindrical side of base flange
        const bDist = Math.sqrt(bDistSq);
        const nx = bdx / bDist;
        const nz = bdz / bDist;
        p.pos.x = base.x + nx * maxR;
        p.pos.z = base.z + nz * maxR;
        const vn = p.vel.x * nx + p.vel.z * nz;
        if (vn < 0) {
          const restitution = 0.56;
          p.vel.x -= (1 + restitution) * vn * nx;
          p.vel.z -= (1 + restitution) * vn * nz;
          p.wobbleBoost = 0.7;
          if (p.poleHitCooldown <= 0) {
            p.poleHitCooldown = 0.14;
            sound.playRimHit(Math.min(0.85, Math.abs(vn) / 9));
          }
        }
      }
    }
  }

  private stepPhysics(dt: number): void {
    const subSteps = 3;
    const h = dt / subSteps;

    for (let s = 0; s < subSteps; s++) {
      for (let i = 0; i < this.jellies.length; i++) {
        const p = this.jellies[i];
        if (p.poleHitCooldown > 0) p.poleHitCooldown = Math.max(0, p.poleHitCooldown - h);
        if (p.state !== 'flying' && p.state !== 'settling') continue;

        p.prevY = p.pos.y;
        p.vel.y += GRAVITY * h;
        p.pos.addScaledVector(p.vel, h);

        p.visual.bodyGroup.rotation.x += p.angVel.x * h;
        p.visual.bodyGroup.rotation.y += p.angVel.y * h;
        p.visual.bodyGroup.rotation.z += p.angVel.z * h;

        // Backboard (both sides), curved pole, support brace, and circular base collisions
        this.resolveBackboardAndPoleCollisions(p, JELLY_RADIUS * 0.92);

        // Rim collisions
        const minDist = JELLY_RADIUS * 0.92 + RIM_TUBE;
        const minDistSq = minDist * minDist;
        for (let r = 0; r < this.rimCollisionPts.length; r++) {
          const rp = this.rimCollisionPts[r];
          const dx = p.pos.x - rp.x;
          const dy = p.pos.y - rp.y;
          const dz = p.pos.z - rp.z;
          const dSq = dx * dx + dy * dy + dz * dz;
          if (dSq < minDistSq && dSq > 0.00001) {
            const dist = Math.sqrt(dSq);
            const nx = dx / dist;
            const ny = dy / dist;
            const nz = dz / dist;
            p.pos.x += nx * (minDist - dist);
            p.pos.y += ny * (minDist - dist);
            p.pos.z += nz * (minDist - dist);

            const vn = p.vel.x * nx + p.vel.y * ny + p.vel.z * nz;
            if (vn < 0) {
              const restitution = 0.62;
              p.vel.x -= (1 + restitution) * vn * nx;
              p.vel.y -= (1 + restitution) * vn * ny;
              p.vel.z -= (1 + restitution) * vn * nz;
              p.angVel.x += (Math.random() - 0.5) * 4;
              p.angVel.z += (Math.random() - 0.5) * 4;
              p.squash = -0.28;
              p.wobbleBoost = 1.0;
              if (!p.rimHit) {
                p.rimHit = true;
                sound.playRimHit(Math.abs(vn) / 8);
              }
            }
          }
        }

        // Net cord interaction
        if (
          p.pos.y < HOOP_POS.y + 0.35 &&
          p.pos.y > HOOP_POS.y - 1.6 &&
          Math.abs(p.pos.x - HOOP_POS.x) < RIM_RADIUS + 0.65 &&
          Math.abs(p.pos.z - HOOP_POS.z) < RIM_RADIUS + 0.65
        ) {
          this.hoop.interactWithBody(p.pos, p.vel, JELLY_RADIUS * 0.92);
          p.vel.x *= 0.986;
          p.vel.z *= 0.986;
        }

        // Score detection
        if (!p.scored && p.prevY >= HOOP_POS.y - 0.05 && p.pos.y < HOOP_POS.y - 0.05 && p.vel.y < 0) {
          const rx = p.pos.x - HOOP_POS.x;
          const rz = p.pos.z - HOOP_POS.z;
          const radialDist = Math.sqrt(rx * rx + rz * rz);
          if (radialDist < RIM_RADIUS * 0.88) {
            p.scored = true;
            const isSwish = !p.rimHit && !p.backboardHit;
            this.hoop.triggerRimPulse();
            this.camShake = isSwish ? 0.14 : 0.09;
            sound.playSwish(isSwish);
            this.spawnScoreBurst(
              new THREE.Vector3(HOOP_POS.x, HOOP_POS.y - 0.25, HOOP_POS.z),
              p.isReward ? 'lemon' : p.color
            );

            this.callbacks.onScore({
              shape: p.shape,
              color: p.color,
              material: p.material,
              taskId: p.taskId,
              isSwish,
              isBankShot: p.backboardHit,
              isReward: p.isReward,
              worldPosition: { x: p.pos.x, y: p.pos.y, z: p.pos.z },
            });
          }
        }

        // Extra bouncy gelatin floor bounce!
        if (p.pos.y < JELLY_RADIUS) {
          p.pos.y = JELLY_RADIUS;
          if (Math.abs(p.vel.y) > 1.0) {
            sound.playBounce(Math.abs(p.vel.y) / 9);
            p.squash = -Math.min(0.36, Math.abs(p.vel.y) * 0.04);
            p.wobbleBoost = Math.min(1.0, Math.abs(p.vel.y) * 0.12);
          }
          p.groundBounced = true;
          p.vel.y = Math.abs(p.vel.y) * (p.scored ? 0.46 : 0.52);
          p.vel.x *= 0.78;
          p.vel.z *= 0.78;
          p.angVel.multiplyScalar(0.76);

          if (p.state === 'flying' && Math.abs(p.vel.y) < 1.35) {
            p.state = 'settling';
          }
        }
      }
    }
  }

  private spawnWindWisps(origin: THREE.Vector3, dir: THREE.Vector3): void {
    const color = this.theme === 'light' ? 0x62b9d1 : 0x7be8ff;
    for (let i = 0; i < 4; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: this.theme === 'light' ? 0.46 : 0.36,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(this.windWispGeo, mat);
      const baseScaleX = 0.7 + Math.random() * 0.9;
      mesh.scale.set(baseScaleX, 1, 1);
      mesh.position.set(
        origin.x + 0.5 + (Math.random() - 0.5) * 0.9,
        Math.max(0.25, origin.y + (Math.random() - 0.5) * 0.7),
        origin.z + (Math.random() - 0.5) * 0.7
      );
      // Orient ribbon streak along wind direction
      mesh.quaternion.setFromUnitVectors(new THREE.Vector3(1, 0, 0), dir);
      this.scene.add(mesh);

      this.windWisps.push({
        mesh,
        vel: dir.clone().multiplyScalar(5.5 + Math.random() * 4.5),
        life: 0,
        maxLife: 0.55 + Math.random() * 0.35,
        baseScaleX,
      });
    }
  }

  private enterWindBlowAway(p: ActiveJelly): void {
    p.state = 'wind';
    p.windTime = 0;
    p.windSpeed = Math.max(1.2, Math.abs(p.vel.x) * 0.5);
    // Gentle upward-left-back gust (vary slightly per jelly so it feels alive & organic)
    const liftY = 0.16 + Math.random() * 0.22;
    const depthZ = -0.18 + (Math.random() - 0.5) * 0.26;
    p.windDir.set(-1.0, liftY, depthZ).normalize();
    p.angVel.set(
      (Math.random() - 0.5) * 3.5,
      (Math.random() - 0.5) * 4.0,
      3.5 + Math.random() * 2.5
    );
    p.wobbleBoost = Math.max(p.wobbleBoost, 0.45);
    this.spawnWindWisps(p.pos, p.windDir);
  }

  private animate = (now: number): void => {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this.animate);

    const dt = Math.min((now - this.lastTime) / 1000, 0.05);
    this.lastTime = now;
    this.elapsed += dt;

    this.stepPhysics(dt);
    this.hoop.update(dt);

    for (let i = this.jellies.length - 1; i >= 0; i--) {
      const p = this.jellies[i];
      p.wobbleBoost = Math.max(0, p.wobbleBoost - dt * 1.45);
      p.visual.updateJiggle(this.elapsed, p.wobbleBoost);

      if (p.state === 'wind') {
        p.windTime += dt;
        // Smooth gust acceleration lifting and sweeping the jelly sideways away
        p.windSpeed = Math.min(12.2, p.windSpeed + 7.2 * dt);
        p.vel.copy(p.windDir).multiplyScalar(p.windSpeed);
        p.pos.addScaledVector(p.vel, dt);
        // Playful airy flutter on Y
        p.pos.y += Math.sin(p.windTime * 6.5 + p.windSeed) * 0.42 * dt;
        p.pos.y = Math.max(JELLY_RADIUS * 0.85, p.pos.y);

        // Keep pole/base collisions accurate even if blown past the hoop stand!
        this.resolveBackboardAndPoleCollisions(p, JELLY_RADIUS * 0.9);

        p.visual.bodyGroup.rotation.x += p.angVel.x * dt;
        p.visual.bodyGroup.rotation.y += p.angVel.y * dt;
        p.visual.bodyGroup.rotation.z += p.angVel.z * dt;
        p.wobbleBoost = Math.max(p.wobbleBoost, 0.2);

        // Occasional extra wind wisp mid-flight
        if (p.windTime > 0.32 && p.windTime - dt <= 0.32) {
          this.spawnWindWisps(p.pos, p.windDir);
        }

        const fadeOut =
          p.windTime > 1.25
            ? THREE.MathUtils.clamp(1 - (p.windTime - 1.25) / 0.85, 0, 1)
            : 1.0;

        // Slight aerodynamic stretch along horizontal wind gust
        p.visual.root.position.copy(p.pos);
        p.visual.root.scale.set(1.08 * fadeOut, 0.94 * fadeOut, 0.98 * fadeOut);

        const heightFactor = THREE.MathUtils.clamp(1 - p.pos.y * 0.14, 0.1, 1.0) * fadeOut;
        p.visual.shadowMesh.position.set(p.pos.x, 0.012, p.pos.z);
        (p.visual.shadowMesh.material as THREE.MeshBasicMaterial).opacity = heightFactor * 0.55;

        if (p.windTime >= 2.1 || p.pos.x < -14.5 || p.pos.length() > 22) {
          if (!p.scored && p.taskId) {
            // Uncompleted task jelly gently floats back up onto the dock ready for another throw
            p.state = 'dock';
            p.pos.copy(p.dockPos).setY(-0.5);
            p.vel.set(0, 0, 0);
            p.angVel.set(0, 0, 0);
            p.lifeAfterSettle = 0;
            p.groundBounced = false;
            p.groundTime = 0;
            p.windTime = 0;
            p.windSpeed = 0;
            p.rimHit = false;
            p.backboardHit = false;
          } else {
            this.removeJellyAt(i);
          }
        }
        continue;
      }

      if (p.groundBounced && (p.state === 'flying' || p.state === 'settling')) {
        p.groundTime += dt;
        const wait = p.scored ? 0.4 : 0.62;
        if (p.groundTime > wait || (p.state === 'settling' && p.groundTime > 0.25)) {
          this.enterWindBlowAway(p);
          continue;
        }
      }

      if (p.state === 'dock') {
        const hoverY = Math.sin(this.elapsed * 2.4 + p.bobSeed) * 0.08;
        p.pos.x += (p.dockPos.x - p.pos.x) * Math.min(1, dt * 8);
        p.pos.y += (p.dockPos.y + hoverY - p.pos.y) * Math.min(1, dt * 8);
        p.pos.z += (p.dockPos.z - p.pos.z) * Math.min(1, dt * 8);

        p.visual.bodyGroup.rotation.x += (0 - p.visual.bodyGroup.rotation.x) * dt * 6;
        p.visual.bodyGroup.rotation.y +=
          (Math.sin(this.elapsed * 1.1 + p.bobSeed) * 0.18 - p.visual.bodyGroup.rotation.y) * dt * 6;
        p.visual.bodyGroup.rotation.z +=
          (Math.cos(this.elapsed * 1.4 + p.bobSeed) * 0.06 - p.visual.bodyGroup.rotation.z) * dt * 6;

        const isHighlighted =
          this.hoveredJellyId === p.id ||
          (this.selectedTaskId !== null && p.taskId === this.selectedTaskId);
        const targetScale = isHighlighted ? 1.18 : 1.0;
        p.hoverScale += (targetScale - p.hoverScale) * Math.min(1, dt * 11);
        p.visual.uniforms.uHighlight.value +=
          ((isHighlighted ? 1.0 : 0.0) - p.visual.uniforms.uHighlight.value) * Math.min(1, dt * 10);
      } else if (p.state === 'dragging') {
        p.hoverScale += (1.13 - p.hoverScale) * Math.min(1, dt * 12);
        p.visual.uniforms.uHighlight.value = 0.9;
        p.visual.bodyGroup.rotation.x += (-0.18 - p.visual.bodyGroup.rotation.x) * dt * 10;
      } else {
        p.hoverScale += (1.0 - p.hoverScale) * Math.min(1, dt * 10);
        p.visual.uniforms.uHighlight.value *= 0.9;
      }

      // Livelier springy gelatin squash & stretch!
      const k = 155;
      const damp = 8.2;
      p.squashVel += (-k * p.squash - damp * p.squashVel) * dt;
      p.squash += p.squashVel * dt;

      const sy = Math.max(0.64, (1 + p.squash) * p.hoverScale);
      const sxz = Math.max(0.64, (1 - p.squash * 0.56) * p.hoverScale);
      p.visual.root.scale.set(sxz, sy, sxz);
      p.visual.root.position.copy(p.pos);

      const heightFactor = THREE.MathUtils.clamp(1 - p.pos.y * 0.14, 0.3, 1.0);
      p.visual.shadowMesh.position.set(p.pos.x, 0.012, p.pos.z);
      p.visual.shadowMesh.scale.setScalar(heightFactor * 1.18);
      (p.visual.shadowMesh.material as THREE.MeshBasicMaterial).opacity = heightFactor * 0.78;

      if (p.state === 'settling') {
        p.lifeAfterSettle += dt;
        if (p.lifeAfterSettle > 0.25) {
          this.enterWindBlowAway(p);
          continue;
        }
      } else if (p.pos.y < -4 || p.pos.length() > 30) {
        if (!p.scored && p.taskId) {
          p.state = 'dock';
          p.pos.copy(p.dockPos).setY(-0.4);
          p.vel.set(0, 0, 0);
          p.groundBounced = false;
          p.groundTime = 0;
        } else {
          this.removeJellyAt(i);
        }
      }
    }

    // Update subtle wind ribbon wisps
    for (let i = this.windWisps.length - 1; i >= 0; i--) {
      const w = this.windWisps[i];
      w.life += dt;
      if (w.life >= w.maxLife) {
        this.scene.remove(w.mesh);
        (w.mesh.material as THREE.Material).dispose();
        this.windWisps.splice(i, 1);
        continue;
      }
      w.mesh.position.addScaledVector(w.vel, dt);
      const t = w.life / w.maxLife;
      const env = Math.sin(t * Math.PI);
      w.mesh.scale.x = w.baseScaleX * (0.6 + env * 1.15);
      (w.mesh.material as THREE.MeshBasicMaterial).opacity = env * (this.theme === 'light' ? 0.42 : 0.34);
    }

    for (let i = this.particles.length - 1; i >= 0; i--) {
      const pt = this.particles[i];
      pt.life += dt;
      if (pt.life >= pt.maxLife) {
        this.scene.remove(pt.mesh);
        (pt.mesh.material as THREE.Material).dispose();
        this.particles.splice(i, 1);
        continue;
      }
      pt.vel.y += -11.5 * dt;
      pt.mesh.position.addScaledVector(pt.vel, dt);
      pt.mesh.rotation.x += pt.angVel.x * dt;
      pt.mesh.rotation.y += pt.angVel.y * dt;
      pt.mesh.rotation.z += pt.angVel.z * dt;
      const remain = 1 - pt.life / pt.maxLife;
      pt.mesh.scale.setScalar(remain * 1.05);
    }

    this.panelOffsetCurrent += (this.panelOffsetTarget - this.panelOffsetCurrent) * Math.min(1, dt * 6.5);
    this.camShake *= Math.pow(0.01, dt);
    const sx = (Math.random() - 0.5) * this.camShake;
    const sy = (Math.random() - 0.5) * this.camShake;

    this.camera.position.x = this.panelOffsetCurrent + this.mouseParallax.x * 0.4 + sx;
    this.camera.position.y = 3.35 + this.mouseParallax.y * 0.22 + sy;
    this.camera.position.z = 10.6;
    this.camera.lookAt(this.panelOffsetCurrent * 0.72, 2.75, -1.9);

    this.renderer.render(this.scene, this.camera);
  };

  public dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    const dom = this.renderer.domElement;
    dom.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('resize', this.onResize);

    this.jellies.forEach((p) => p.visual.dispose());
    this.particles.forEach((pt) => {
      this.scene.remove(pt.mesh);
      (pt.mesh.material as THREE.Material).dispose();
    });
    this.particles = [];
    this.arcDots.forEach((d) => (d.material as THREE.Material).dispose());
    this.arcOutlines.forEach((d) => (d.material as THREE.Material).dispose());
    if (this.arcDots.length > 0) this.arcDots[0].geometry.dispose();
    if (this.arcOutlines.length > 0) this.arcOutlines[0].geometry.dispose();
    if (this.arcReticle) {
      this.arcReticle.geometry.dispose();
      (this.arcReticle.material as THREE.Material).dispose();
    }
    if (this.arcReticleOutline) {
      this.arcReticleOutline.geometry.dispose();
      (this.arcReticleOutline.material as THREE.Material).dispose();
    }
    this.windWisps.forEach((w) => {
      this.scene.remove(w.mesh);
      (w.mesh.material as THREE.Material).dispose();
    });
    this.windWisps = [];
    this.windWispGeo.dispose();
    if (this.aeroEnvHandle) this.aeroEnvHandle.dispose();
    this.hoop.dispose();
    this.particleGeos.forEach((g) => g.dispose());
    this.renderer.dispose();
    if (dom.parentNode === this.container) {
      this.container.removeChild(dom);
    }
  }
}
