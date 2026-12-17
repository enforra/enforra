/* global document */
import * as T from "./three.module.min.js";

// Local illustration coordinates. They are never sent to the robot.
export const stops = {
  charging_station: [-5, 3.5],
  loading_zone: [-5, -1.8],
  restricted_zone: [0, -1.8],
  maintenance_bay: [5, -1.8]
};
const clamp = (x) => Math.min(1, Math.max(0, x));
function smooth(x) {
  x = clamp(x);
  return x * x * (3 - 2 * x);
}
export function pose(start, end, t) {
  const [x, z] = stops[start],
    [u, v] = stops[end];
  if (start === end) return [x, z, 0];
  if (x === u) return [x, z + (v - z) * smooth(t), 0];
  // Back out of a bay before turning into the shared aisle.
  const dir = Math.sign(u - x);
  const a = z > 1 ? 0 : 0.23,
    b = a + 0.12;
  if (t < a) return [x, z + (2 - z) * smooth(t / a), 0];
  if (t < b) return [x, Math.max(z, 2), ((-dir * Math.PI) / 2) * smooth((t - a) / 0.12)];
  if (t < 0.67)
    return [x + (u - x) * smooth((t - b) / (0.67 - b)), Math.max(z, 2), (-dir * Math.PI) / 2];
  if (t < 0.79)
    return [u, Math.max(z, 2), ((-dir * Math.PI) / 2) * (1 - smooth((t - 0.67) / 0.12))];
  return [u, Math.max(z, 2) + (v - Math.max(z, 2)) * smooth((t - 0.79) / 0.21), 0];
}
export function warehouse(canvas) {
  const renderer = new T.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFSoftShadowMap;
  const scene = new T.Scene(),
    camera = new T.PerspectiveCamera(38, 1, 0.1, 100);
  scene.background = new T.Color(0xc5d4db);
  scene.fog = new T.FogExp2(0xdde6ed, 0.012);
  const sun = new T.DirectionalLight(0xfff1dc, 2.15);
  sun.position.set(-7, 14, 4);
  sun.castShadow = true;
  Object.assign(sun.shadow.camera, {
    left: -15,
    right: 15,
    top: 13,
    bottom: -13,
    near: 1,
    far: 43
  });
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.normalBias = 0.012;
  sun.shadow.bias = -0.0002;
  scene.add(sun, new T.HemisphereLight(0xe6f4ff, 0xc8bbc0, 1.72));
  const steel = 0x253743,
    black = 0x101e28,
    light = 0xf1f5f6,
    amber = 0xffae19;
  const cube = new T.BoxGeometry(),
    mats = new Map();
  function material(color) {
    if (typeof color === "object") return color;
    if (!mats.has(color)) mats.set(color, new T.MeshStandardMaterial({ color, roughness: 0.74 }));
    return mats.get(color);
  }
  function mesh(parent, geometry, color, x, y, z) {
    const item = new T.Mesh(geometry, material(color));
    item.position.set(x, y, z);
    item.castShadow = item.receiveShadow = true;
    parent.add(item);
    return item;
  }
  function box(x, y, z, w, h, d, c, parent = scene) {
    const m = mesh(parent, cube, c, x, y, z);
    m.scale.set(w, h, d);
    return m;
  }
  function texture(w, h, paint) {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    paint(c.getContext("2d"), w, h);
    const map = new T.CanvasTexture(c);
    map.colorSpace = T.SRGBColorSpace;
    map.anisotropy = 8;
    return map;
  }
  function sign(text, x, y, z, w, h, bg, fg = "#ffffff", parent = scene) {
    const map = texture(1024, 192, (g, W, H) => {
      g.fillStyle = bg;
      g.fillRect(0, 0, W, H);
      g.fillStyle = fg;
      g.font = "bold 116px Arial";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(text, W / 2, H / 2 + 6, W - 65);
    });
    const plane = mesh(
      parent,
      new T.PlaneGeometry(w, h),
      new T.MeshBasicMaterial({ map }),
      x,
      y,
      z
    );
    plane.castShadow = false;
    return plane;
  }
  let seed = 15;
  function random() {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  }
  const floor = texture(1024, 1024, (g, W, H) => {
    g.fillStyle = "#96a3a9";
    g.fillRect(0, 0, W, H);
    for (let i = 0; i < 130000; i++) {
      g.fillStyle = random() > 0.5 ? "#ffffff12" : "#12283814";
      g.fillRect(random() * W, random() * H, 2, 2);
    }
    g.strokeStyle = "#657782";
    g.lineWidth = 5;
    g.strokeRect(0, 0, W, H);
    for (let i = 0; i < 35; i++) {
      g.fillStyle = "#4653590d";
      g.fillRect(random() * W, random() * H, 4, random() * 350);
    }
  });
  floor.wrapS = floor.wrapT = T.RepeatWrapping;
  floor.repeat.set(10, 8);
  box(0, -0.11, 0, 40, 0.22, 32, new T.MeshStandardMaterial({ map: floor }));
  box(0, 4, -5.8, 36, 8, 0.3, 0x91a6b1);
  for (let x = -16; x <= 16; x += 0.32) box(x, 4, -5.57, 0.045, 8, 0.06, 0x7b909e);
  for (const x of [-12, -7.5, -2.5, 2.5, 7.5, 12]) {
    box(x, 4, -5.24, 0.3, 8, 0.36, steel);
    box(x, 0.6, -5, 0.42, 1.2, 0.5, amber);
  }
  box(0, 5.57, -5.05, 34, 0.21, 0.4, steel);
  for (const h of [5.94, 6.22]) box(0, h, -5.1, 32, 0.095, 0.12, 0xb74e26);
  const glow = (c) => new T.MeshBasicMaterial({ color: c });
  for (const [x, name, color, css] of [
    [-5, "LOADING", 0x099a85, "#06695e"],
    [0, "RESTRICTED", 0xe63f38, "#b6272c"],
    [5, "MAINTENANCE", 0xf8ab2e, "#995400"]
  ]) {
    box(x, 2, -5, 4.32, 4.15, 0.25, steel);
    box(x, 2, -4.84, 3.93, 3.9, 0.14, 0x607787);
    for (let j = 0; j < 23; j++) box(x, 0.11 + j * 0.17, -4.76, 3.92, 0.022, 0.045, 0x405364);
    box(x, 4.46, -4.86, 4.35, 0.88, 0.3, black);
    sign(name, x, 4.46, -4.7, 4.17, 0.74, css);
    box(x, 5.3, -4.9, 3.2, 0.085, 0.2, glow(0xffffff));
    box(
      x,
      0.011,
      -2.32,
      4.26,
      0.018,
      4.5,
      new T.MeshStandardMaterial({ color, transparent: true, opacity: 0.32 })
    );
    for (const dx of [-2.11, 2.11]) {
      box(x + dx, 0.031, -2.32, 0.085, 0.03, 4.55, color);
      for (const z of [-4.3, -0.43]) {
        box(x + dx, 0.06, z, 0.34, 0.12, 0.34, steel);
        box(x + dx, 0.51, z, 0.175, 0.93, 0.175, amber);
        for (const h of [0.47, 0.79]) box(x + dx, h, z, 0.18, 0.12, 0.18, black);
      }
    }
    box(x, 0.032, -0.065, 4.32, 0.032, 0.12, color);
    for (let i = -8; i <= 8; i++)
      box(x + i * 0.24, 0.032, -0.35, 0.107, 0.015, 0.36, color).rotation.y = 0.49;
  }
  for (const z of [4.85, 5.1]) box(0, 0.015, z, 30, 0.016, 0.075, amber);
  for (let i = -16; i < 16; i += 1.12) box(i, 0.014, 2, 0.62, 0.014, 0.07, light);
  function parcel(x, y, z, w, h, d, parent = scene) {
    const paper = [0xb98756, 0xdfac73, 0xc59261, 0xd5a16e][Math.floor(random() * 4)];
    box(x, y + h / 2, z, w, h, d, paper, parent);
    box(x, y + h / 2, z, w * 0.13, h + 0.008, d + 0.009, 0xf1c995, parent);
    box(x + w * 0.26, y + 0.58 * h, z + d * 0.5, 0.24 * w, 0.29 * h, 0.012, light, parent);
    for (let i = 0; i < 7; i++)
      box(
        x + w * (0.18 + i * 0.022),
        y + 0.59 * h,
        z + d * 0.5 + 0.009,
        0.009 * w,
        0.16 * h,
        0.005,
        black,
        parent
      );
  }
  for (const side of [-1, 1]) {
    for (const x of [8.25, 10.1]) {
      for (const z of [-4.5, -1.3, 1.9, 5.1, 8.3]) {
        box(side * x, 2.72, z, 0.115, 5.44, 0.115, 0x1e4a69);
        box(side * x, 0.39, z, 0.18, 0.78, 0.18, amber);
      }
      for (let row = 0; row < 4; row++)
        box(side * x, 0.27 + row * 1.53, 1.9, 0.14, 0.145, 13, 0xed6624);
    }
    for (let row = 0; row < 4; row++)
      for (let j = 0; j < 4; j++) {
        const z = -2.9 + 3.2 * j,
          h = 0.35 + row * 1.53;
        box(side * 9.18, h, z, 1.88, 0.13, 3.1, 0x795637);
        for (let i = 0; i < 3; i++)
          parcel(side * 9.18, h + 0.07, z + (i - 1) * 0.97, 1.67, 0.72 + random() * 0.51, 0.9);
      }
  }
  const bot = new T.Group();
  scene.add(bot);
  const body = (x, y, z, w, h, d, c) => box(x, y, z, w, h, d, c, bot);
  body(0, 0.22, 0, 1.56, 0.31, 1.68, black);
  body(0, 0.44, 0, 1.72, 0.27, 1.79, 0xff981c);
  body(0, 0.625, 0, 1.64, 0.105, 1.72, steel);
  body(0, 0.734, 0, 1.42, 0.12, 1.52, 0x151f27);
  for (const s of [-1, 1]) {
    for (const k of [-1, 1]) {
      mesh(
        bot,
        new T.CylinderGeometry(0.19, 0.19, 0.15, 24),
        0x111921,
        s * 0.785,
        0.194,
        k * 0.55
      ).rotation.z = Math.PI / 2;
      mesh(
        bot,
        new T.CylinderGeometry(0.104, 0.104, 0.16, 24),
        0x657783,
        s * 0.79,
        0.194,
        k * 0.55
      ).rotation.z = Math.PI / 2;
      body(s * 0.73, 0.45, k * 0.8, 0.27, 0.24, 0.2, black);
      body(s * 0.72, 0.49, k * 0.905, 0.22, 0.054, 0.02, glow(0x4affee));
    }
    body(s * 0.87, 0.47, 0, 0.02, 0.063, 0.86, black);
    body(s * 0.89, 0.47, 0, 0.02, 0.034, 0.68, glow(0x55ffec));
  }
  body(0, 0.46, 0.902, 0.52, 0.18, 0.03, black);
  sign("AMR  07", 0, 0.46, 0.923, 0.51, 0.15, "#101d24", "#ffffff", bot);
  parcel(0, 0.8, -0.04, 1.27, 0.81, 1.18, bot);
  body(-0.41, 1.24, 0.557, 0.225, 0.19, 0.02, light);
  for (let i = 0; i < 2; i++) body(-0.45 + i * 0.08, 1.24, 0.572, 0.02, 0.11, 0.01, black);
  const shade = texture(256, 256, (g) => {
    const grad = g.createRadialGradient(128, 128, 20, 128, 128, 128);
    grad.addColorStop(0, "#071319ca");
    grad.addColorStop(0.6, "#0713196a");
    grad.addColorStop(1, "#07131900");
    g.fillStyle = grad;
    g.fillRect(0, 0, 256, 256);
  });
  const shadow = mesh(
    bot,
    new T.PlaneGeometry(3.1, 3.1),
    new T.MeshBasicMaterial({ map: shade, transparent: true, depthWrite: false }),
    0,
    0.056,
    0
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.castShadow = false;
  let route;
  let lastPath;
  return function draw(start, end, t, view = "wide", drift = 0, telemetry = null) {
    if (telemetry) {
      // Convert the planar physics frame to Three.js. The display never advances the pose.
      bot.scale.setScalar(0.55);
      const key = telemetry.path.length ? JSON.stringify(telemetry.path) : "";
      if (lastPath !== key) {
        lastPath = key;
        if (route) {
          scene.remove(route);
          route.geometry.dispose();
          route.material.dispose();
          route = null;
        }
        if (telemetry.path.length > 1) {
          const points = telemetry.path.map(([a, b]) => new T.Vector3(a, 0.075, -b));
          route = new T.Mesh(
            new T.TubeGeometry(new T.CatmullRomCurve3(points), points.length, 0.043, 6, false),
            glow(0x26fff3)
          );
          scene.add(route);
        }
      }
    }
    const [x, z, angle] = telemetry
      ? [telemetry.pose[0], -telemetry.pose[1], telemetry.pose[2] - Math.PI / 2]
      : pose(start, end, t);
    bot.position.set(x, 0, z);
    bot.rotation.y = angle;
    camera.aspect = canvas.width / canvas.height;
    const rigs = {
      wide: [0, 11, 16.4, 0, 1.08, -0.75, 39],
      compareRight: [2.5, 9.6, 11.7, 2.5, 1, -1.1, 43],
      compare: [-2.5, 9.6, 11.7, -2.5, 1, -1.1, 43],
      close: [x + 3.2 + drift, 2.95, z + 4.7, x, 0.92, z, 36],
      loading: [-2.2, 5.5, 8.9, -4.6, 1.25, -1, 41],
      service: [2, 5.5, 8.9, 4.6, 1.25, -1, 41],
      direct: [x - 3.7 - drift, 2.72, z + 5, x, 0.9, z, 34]
    };
    const [cx, cy, cz, tx, ty, tz, fov] = rigs[view];
    camera.position.set(cx, cy, cz);
    camera.fov = fov;
    camera.lookAt(tx, ty, tz);
    camera.updateProjectionMatrix();
    const size = renderer.getSize(new T.Vector2());
    if (size.x !== canvas.width || size.y !== canvas.height)
      renderer.setSize(canvas.width, canvas.height, false);
    renderer.render(scene, camera);
  };
}
