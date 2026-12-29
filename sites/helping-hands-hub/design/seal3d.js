// The seal in three dimensions: the same lines as seal.js, drawn by the graphics chip, so that they can be tilted, drawn
// one by one, and come apart when the signature stops matching. No library. Nothing runs while nothing changes. Where
// WebGL is missing, liveSeal gives null and the page keeps the flat seal.

import { sealShape } from "./seal.js";

const LINES = 34;
const POINTS = 361;
/** The canvas is this much larger than the seal, so that loose lines have room. */
export const ROOM = 1.7;

const VERTEX = `
attribute vec2 p;
uniform vec4 shape; uniform vec2 more; uniform vec2 tilt; uniform vec2 nudge; uniform float loose; uniform float room;
varying float along; varying float line; varying float near;
const float TAU = 6.28318530718;
float rnd(float n) { return fract(sin(n * 91.3458) * 47453.5453); }
void main() {
  float k = p.x; float a = p.y * TAU; float phase = k * TAU;
  float petals = shape.x; float ripple = shape.y; float depth = shape.z; float fine = shape.w;
  float wave = sin(petals * a + more.y + phase * more.x) * cos(phase * 0.35);
  float r = (0.208 + k * 0.76) / (1.0 + depth + fine) * (1.0 + depth * wave + fine * sin(ripple * a - phase));
  vec3 v = vec3(r * cos(a), -r * sin(a), 0.34 * (1.0 - k * k) + depth * 0.55 * wave);
  float id = floor(k * 34.0 + 0.5);
  float dir = rnd(id) * TAU; float turn = (rnd(id + 7.0) - 0.5) * 3.4 * loose;
  vec3 axis = vec3(cos(dir), sin(dir), 0.0);
  v = v * cos(turn) + cross(axis, v) * sin(turn) + axis * dot(axis, v) * (1.0 - cos(turn));
  float away = rnd(id + 13.0) * TAU;
  v += vec3(cos(away), sin(away), rnd(id + 21.0) - 0.5) * 0.42 * loose * rnd(id + 3.0);
  float cx = cos(tilt.x); float sx = sin(tilt.x); float cy = cos(tilt.y); float sy = sin(tilt.y);
  v = vec3(v.x * cy + v.z * sy, v.y, -v.x * sy + v.z * cy);
  v = vec3(v.x, v.y * cx - v.z * sx, v.y * sx + v.z * cx);
  float w = 1.0 - v.z / 3.6;
  gl_Position = vec4(v.xy / room + nudge * w, 0.0, w);
  along = p.y; line = k; near = v.z;
}`;

const FRAGMENT = `
precision mediump float;
uniform vec3 ink; uniform float drawn;
varying float along; varying float line; varying float near;
void main() {
  if (along > drawn * 1.6 - line * 0.6) discard;
  float a = clamp(0.62 + near * 0.55, 0.22, 0.95);
  gl_FragColor = vec4(ink * a, a);
}`;

/** @param {WebGLRenderingContext} gl @returns {WebGLProgram | null} */
function build(gl) {
  const program = gl.createProgram();
  for (const [type, source] of /** @type {const} */ ([[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]])) {
    const shader = gl.createShader(type);
    if (shader === null) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  return gl.getProgramParameter(program, gl.LINK_STATUS) ? program : null;
}

/** @typedef {{ tilt: (x: number, y: number) => void, apart: (yes: boolean) => void, draw: () => void, stop: () => void }} LiveSeal */

/**
 * Put a live seal over a flat one.
 *
 * @param {HTMLElement} host - The element that holds the flat seal. It must be positioned.
 * @param {string} signature - The signature to draw.
 * @returns {LiveSeal | null} Its controls, or null where WebGL cannot run.
 */
export function liveSeal(host, signature) {
  const canvas = document.createElement("canvas");
  canvas.className = "seal-live";
  canvas.setAttribute("aria-hidden", "true");
  const gl = canvas.getContext("webgl", { antialias: true, alpha: true, powerPreference: "low-power" });
  const program = gl && build(gl);
  if (!gl || !program) return null;
  const calm = matchMedia("(prefers-reduced-motion: reduce)");

  const points = new Float32Array(LINES * POINTS * 2);
  for (let k = 0; k < LINES; k += 1) {
    for (let i = 0; i < POINTS; i += 1) points.set([k / LINES, i / (POINTS - 1)], (k * POINTS + i) * 2);
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, points, gl.STATIC_DRAW);
  const p = gl.getAttribLocation(program, "p");
  gl.enableVertexAttribArray(p);
  gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0);
  gl.useProgram(program);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  const at = (/** @type {string} */ name) => gl.getUniformLocation(program, name);
  const s = sealShape(signature);
  gl.uniform4f(at("shape"), s.petals, s.ripple, s.depth, s.fine);
  gl.uniform2f(at("more"), s.turn, s.start);
  gl.uniform1f(at("room"), ROOM);
  const [r, g, b] = (getComputedStyle(host).color.match(/[\d.]+/g) ?? ["58", "76", "148"]).map(Number);
  gl.uniform3f(at("ink"), r / 255, g / 255, b / 255);
  const [uTilt, uNudge, uLoose, uDrawn] = ["tilt", "nudge", "loose", "drawn"].map(at);

  const now = { x: 0, y: 0, loose: 0, speed: 0, drawn: 1 };
  const goal = { x: 0, y: 0, loose: 0 };
  let frame = 0;
  let last = 0;
  let size = 0;

  function paint() {
    gl?.clear(gl.COLOR_BUFFER_BIT);
    gl?.uniform2f(uTilt, now.x, now.y);
    gl?.uniform1f(uLoose, now.loose);
    gl?.uniform1f(uDrawn, now.drawn);
    // A line is one device pixel wide. On a dense screen a second pass, half a pixel away, gives it body.
    const passes = devicePixelRatio >= 1.5 ? [-0.5, 0.5] : [0];
    for (const n of passes) {
      gl?.uniform2f(uNudge, n / size, n / size);
      for (let k = 0; k < LINES; k += 1) gl?.drawArrays(gl.LINE_STRIP, k * POINTS, POINTS);
    }
  }

  /** @param {number} time */
  function step(time) {
    const dt = Math.min((time - (last || time)) / 1000, 0.04) || 0.016;
    last = time;
    now.x += (goal.x - now.x) * Math.min(dt * 9, 1);
    now.y += (goal.y - now.y) * Math.min(dt * 9, 1);
    now.speed += ((goal.loose - now.loose) * 46 - now.speed * 9.5) * dt;
    now.loose += now.speed * dt;
    now.drawn = Math.min(now.drawn + dt / 1.5, 1);
    const still = Math.abs(goal.x - now.x) + Math.abs(goal.y - now.y) + Math.abs(goal.loose - now.loose) + Math.abs(now.speed) < 0.004 && now.drawn === 1;
    if (still) Object.assign(now, goal, { speed: 0 });
    paint();
    frame = still ? 0 : requestAnimationFrame(step);
    if (still) last = 0;
  }

  function wake() {
    if (size === 0) return;
    if (calm.matches) {
      Object.assign(now, goal, { speed: 0, drawn: 1 });
      paint();
    } else if (frame === 0) {
      frame = requestAnimationFrame(step);
    }
  }

  const sizes = new ResizeObserver(() => {
    const next = Math.round(canvas.clientWidth * Math.min(devicePixelRatio, 2.5));
    if (next === size || next === 0) return;
    size = next;
    canvas.width = next;
    canvas.height = next;
    gl.viewport(0, 0, next, next);
    paint();
    host.classList.add("is-live");
  });
  canvas.addEventListener("webglcontextlost", () => {
    cancelAnimationFrame(frame);
    host.classList.remove("is-live");
    canvas.remove();
    size = 0;
  });
  host.append(canvas);
  sizes.observe(canvas);

  return {
    tilt(x, y) {
      goal.x = x;
      goal.y = y;
      wake();
    },
    apart(yes) {
      goal.loose = yes ? 1 : 0;
      wake();
    },
    draw() {
      now.drawn = 0;
      wake();
    },
    stop() {
      sizes.disconnect();
      cancelAnimationFrame(frame);
      size = 0;
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
